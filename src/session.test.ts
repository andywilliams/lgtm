import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSession, modelRoleOf, SYSTEM_PROMPT_KEY, SESSION_CONTEXT_BUDGET } from './session.js';
import type { RoundModelChoice } from './ai.js';
import type { LoopSession } from './db.js';

const full: RoundModelChoice = { model: undefined, source: 'policy', reason: 'round 1 < 4: full model' };
const late: RoundModelChoice = { model: 'claude-sonnet-5', source: 'policy', reason: 'late chill round' };
const explicitSonnet: RoundModelChoice = { model: 'claude-sonnet-5', source: 'explicit', reason: '--model' };
const contents = { 'a.ts': 'A', 'b.ts': 'B' };
const FULL = 'claude-fable-5-1[1m]';
const fullRole = `full:claude-fable-5-1`;
const prior = (over: Partial<LoopSession> = {}): LoopSession => ({ id: 'sess-1', model: 'claude-fable-5-1', role: fullRole, fileShas: {}, lastPromptTokens: 250_000, ...over });
const plan = (input: Parameters<typeof planSession>[0]) => planSession({ fullModel: FULL, ...input });

test('modelRoleOf names the model in every role, suffix-free', () => {
  assert.equal(modelRoleOf(full, FULL), 'full:claude-fable-5-1');
  assert.equal(modelRoleOf(full, 'claude-opus-5[1m]'), 'full:claude-opus-5', 'a changed default is a different role');
  // `null`, not `undefined`: an explicit `undefined` argument fires the default parameter and
  // resolves whatever model THIS machine has configured — which is how this line was green
  // for everyone until a default was saved on one machine (DWLF-243). `null` is the declared
  // way to say "no model configured", independent of where the test runs.
  assert.equal(modelRoleOf(full, null), 'full:cli-default');
  assert.equal(modelRoleOf(late, FULL), 'late:claude-sonnet-5');
  assert.equal(modelRoleOf({ model: 'claude-fable-5-1[1m]', source: 'explicit', reason: '--model' }, FULL), 'explicit:claude-fable-5-1');
});

test('a session opened on another default model is not continued — the cache is model-scoped', () => {
  const p = plan({ prior: prior(), contents, ai: 'claude', choice: full, fullModel: 'claude-opus-5[1m]', newId: () => 'new-7' });
  assert.equal(p.session?.resume, false);
  assert.match(p.note ?? '', /it ran as full:claude-fable-5-1, this round needs full:claude-opus-5/);
});

test('no session when sessions are off or the provider is codex', () => {
  assert.equal(plan({ prior: null, contents, ai: 'codex', choice: full }).session, null);
  const saved = process.env.LGTM_SESSIONS;
  process.env.LGTM_SESSIONS = 'off';
  try { assert.equal(plan({ prior: null, contents, ai: 'claude', choice: full }).session, null); }
  finally { if (saved === undefined) delete process.env.LGTM_SESSIONS; else process.env.LGTM_SESSIONS = saved; }
});

test('first round opens a session with the full prompt', () => {
  const p = plan({ prior: null, contents, ai: 'claude', choice: full, newId: () => 'new-1' });
  assert.deepEqual(p.session, { id: 'new-1', resume: false, changedSinceLast: {}, unchangedFiles: [] });
  assert.equal(p.choice, full);
  assert.deepEqual(Object.keys(p.fileShas).sort(), ['a.ts', 'b.ts']);
});

test('same role continues the session and sends only what moved', () => {
  const first = plan({ prior: null, contents, ai: 'claude', choice: full });
  const p = plan({ prior: prior({ fileShas: { 'a.ts': first.fileShas['a.ts'] } }), contents: { 'a.ts': 'A', 'b.ts': 'B2' }, ai: 'claude', choice: full });
  assert.ok(p.session?.resume);
  assert.deepEqual(p.session?.changedSinceLast, { 'b.ts': 'B2' });
  assert.deepEqual(p.session?.unchangedFiles, ['a.ts']);
  assert.match(p.choice.reason, /continuing the loop's session/);
});

test('a full-model session is continued when the policy would merely go cheaper', () => {
  const p = plan({ prior: prior(), contents, ai: 'claude', choice: late });
  assert.ok(p.session?.resume);
  assert.equal(p.choice.model, undefined, 'stays on the full model');
  assert.match(p.choice.reason, /prompt cache beats claude-sonnet-5/);
});

test('a cheaper-model session is NOT continued when the policy needs the full model', () => {
  const p = plan({ prior: prior({ role: 'late:claude-sonnet-5', model: 'claude-sonnet-5' }), contents, ai: 'claude', choice: full, newId: () => 'new-2' });
  assert.equal(p.session?.resume, false);
  assert.equal(p.session?.id, 'new-2');
  assert.match(p.note ?? '', /not continuing sess-1/);
});

test('an explicit --model is honoured exactly: continued only on a session of the same explicit role', () => {
  assert.ok(plan({ prior: prior({ role: 'explicit:claude-sonnet-5' }), contents, ai: 'claude', choice: explicitSonnet }).session?.resume);
  assert.equal(plan({ prior: prior(), contents, ai: 'claude', choice: explicitSonnet }).session?.resume, false, 'a full session is not continued for an explicit cheaper model');
  const kept = plan({ prior: prior({ role: 'explicit:claude-sonnet-5' }), contents, ai: 'claude', choice: explicitSonnet }).choice;
  assert.equal(kept.source, 'explicit', 'the explicit source survives the continuation');
});

test('--fresh always opens a new session', () => {
  const p = plan({ prior: prior(), contents, ai: 'claude', choice: full, fresh: true, newId: () => 'new-3' });
  assert.equal(p.session?.resume, false);
  assert.equal(p.note, undefined);
});

test('an unknown session role is never continued', () => {
  const p = plan({ prior: prior({ role: null }), contents, ai: 'claude', choice: full, newId: () => 'new-4' });
  assert.equal(p.session?.resume, false);
});

test('a changed reviewer system prompt restarts the session; a changed charter is sent as updated context', () => {
  const withRules = { ...contents, [SYSTEM_PROMPT_KEY]: 'rules v1', '@charter': 'charter v1' };
  const first = plan({ prior: null, contents: withRules, ai: 'claude', choice: full });
  const seen = prior({ fileShas: first.fileShas });
  const sameRules = plan({ prior: seen, contents: { ...withRules, '@charter': 'charter v2' }, ai: 'claude', choice: full });
  assert.ok(sameRules.session?.resume);
  assert.deepEqual(Object.keys(sameRules.session!.changedSinceLast), ['@charter']);
  const newRules = plan({ prior: seen, contents: { ...withRules, [SYSTEM_PROMPT_KEY]: 'rules v2' }, ai: 'claude', choice: full, newId: () => 'new-5' });
  assert.equal(newRules.session?.resume, false);
  assert.match(newRules.note ?? '', /system prompt changed/);
});

test('a session that would pass the context budget is not continued — a fresh one beats a compacted one', () => {
  const big = { 'a.ts': 'x'.repeat(400_000) }; // ~100k tokens of changed content
  const p = plan({ prior: prior({ lastPromptTokens: SESSION_CONTEXT_BUDGET - 50_000 }), contents: big, ai: 'claude', choice: full, newId: () => 'new-6' });
  assert.equal(p.session?.resume, false);
  assert.match(p.note ?? '', /past the 700k budget/);
  const ok = plan({ prior: prior({ lastPromptTokens: 200_000 }), contents: big, ai: 'claude', choice: full });
  assert.ok(ok.session?.resume, 'well under budget ⇒ continue');
  const unknown = plan({ prior: prior({ lastPromptTokens: null }), contents: big, ai: 'claude', choice: full });
  assert.ok(unknown.session?.resume, 'no usage recorded ⇒ budget cannot be judged, continue');
});

test('planSession can be told there is no configured model, by parameter (DWLF-243)', () => {
  // The role is not returned, so it is observed through what depends on it: a session opened
  // on a machine with no model (role full:cli-default) is CONTINUED when this round is told,
  // by parameter, that there is still none — and not continued when told there is one now.
  const noModelPrior = prior({ role: 'full:cli-default' });
  const same = planSession({ prior: noModelPrior, contents, ai: 'claude', choice: full, fullModel: null });
  assert.equal(same.session?.resume, true, 'told "none" by parameter, the cli-default session is continued');
  const changed = planSession({ prior: noModelPrior, contents, ai: 'claude', choice: full, fullModel: FULL, newId: () => 'new-9' });
  assert.equal(changed.session?.resume, false);
  assert.match(changed.note ?? '', /full:cli-default, this round needs full:claude-fable-5-1/);
});

import { planDelta, diffSectionShas, deltaRoundsEnabled, roundFingerprints, roundRecord, DIFF_KEY_PREFIX } from './session.js';
import { splitDiff } from './diffScope.js';

const sec = (path: string, body: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
const sections = (...pairs: [string, string][]) => splitDiff(pairs.map(([p, b]) => sec(p, b)).join(''));
const brief = { harshness: 'medium', scope: 'the thing' };
const prev = (s: ReturnType<typeof sections>, b = brief) => roundFingerprints(s, b);

test('planDelta sends only the sections that moved, carries the rest, and names files that left', () => {
  const before = prev(sections(['a.ts', '+a1'], ['b.ts', '+b1'], ['c.ts', '+c1'], ['gone.ts', '+g']));
  const now = sections(['a.ts', '+a2'], ['b.ts', '+b1'], ['c.ts', '+c1'], ['d.ts', '+d1']);
  const d = planDelta({ sections: now, priorShas: before, brief, enabled: true });
  assert.deepEqual(d?.files, ['a.ts', 'd.ts'], 'a moved section and a new file');
  assert.deepEqual(d?.carried, ['b.ts', 'c.ts']);
  assert.deepEqual(d?.left, ['gone.ts']);
  const excluded = planDelta({ sections: now, priorShas: before, brief, enabled: true, skipped: ['gone.ts'] });
  assert.deepEqual(excluded?.left, [], 'a file only --exclude\'d this round is still in the change');
  assert.ok(d!.diff.includes('+a2') && d!.diff.includes('+d1'));
  assert.ok(!d!.diff.includes('+b1') && !d!.diff.includes('+c1'));
  assert.deepEqual(splitDiff(d!.diff).map((f) => f.path), ['a.ts', 'd.ts'], 'the delta is itself a well-formed diff');
});

test('planDelta falls back to a full round whenever a delta would mislead or save nothing', () => {
  const s = sections(['a.ts', '+a1'], ['b.ts', '+b1']);
  const shas = prev(s);
  const moved = sections(['a.ts', '+a2'], ['b.ts', '+b1']);
  assert.ok(planDelta({ sections: moved, priorShas: shas, brief, enabled: true }), 'control: one of two moved ⇒ delta');
  assert.equal(planDelta({ sections: moved, priorShas: shas, brief, enabled: false }), null, 'switched off');
  assert.equal(planDelta({ sections: moved, priorShas: { 'a.ts': 'x' }, brief, enabled: true }), null, 'no reviewed round recorded fingerprints');
  assert.equal(planDelta({ sections: moved, priorShas: null, brief, enabled: true }), null, 'no session');
  assert.equal(planDelta({ sections: s, priorShas: shas, brief, enabled: true }), null, 'nothing moved: a re-run reviews everything');
  assert.equal(planDelta({ sections: sections(['a.ts', '+a2'], ['b.ts', '+b2']), priorShas: shas, brief, enabled: true }), null, 'everything moved');
});

test('a stricter brief or a new scope reviews everything; the auto-chill lowering harshness does not', () => {
  const s = sections(['a.ts', '+a1'], ['b.ts', '+b1']);
  const moved = sections(['a.ts', '+a2'], ['b.ts', '+b1']);
  const shas = prev(s);
  assert.equal(planDelta({ sections: moved, priorShas: shas, brief: { ...brief, harshness: 'pedantic' }, enabled: true }), null, 'stricter');
  assert.equal(planDelta({ sections: moved, priorShas: shas, brief: { ...brief, scope: 'something else' }, enabled: true }), null, 'rescoped');
  assert.ok(planDelta({ sections: moved, priorShas: shas, brief: { ...brief, harshness: 'chill' }, enabled: true }), 'gentler is fine');
  const noBrief = Object.fromEntries(Object.entries(shas).filter(([k]) => k.startsWith(DIFF_KEY_PREFIX)));
  assert.equal(planDelta({ sections: moved, priorShas: noBrief, brief, enabled: true }), null, 'a row without a brief cannot vouch for one');
});

test('roundRecord: a carried file is NOT_SHOWN and the row says it was a delta round; a full round says neither', () => {
  const s = sections(['a.ts', '+a1'], ['b.ts', '+b1'], ['c.ts', '+c1']);
  const d = planDelta({ sections: sections(['a.ts', '+a2'], ['b.ts', '+b1'], ['c.ts', '+c1']), priorShas: prev(s), brief, enabled: true })!;
  const coverage = { filesReviewed: 3, diffChars: 999, filesInDiff: 4 };
  const fp = { '@diff:a.ts': 'x' };
  const r = roundRecord({ coverage, skipped: new Set(['gen.ts']), delta: d, contentShas: { 'a.ts': 'c' }, fingerprints: fp });
  assert.deepEqual(r.notShown, ['gen.ts', 'b.ts', 'c.ts']);
  assert.deepEqual(r.deltaFiles, ['a.ts']);
  assert.deepEqual(r.fileShas, { 'a.ts': 'c', '@diff:a.ts': 'x' }, 'fingerprints recorded with the content shas');
  assert.equal(r.coverage.filesReviewed, 1);
  assert.equal(r.coverage.diffChars, d.diff.length, 'one scope per record');
  assert.deepEqual(r.coverage.delta, { files: ['a.ts'], carried: ['b.ts', 'c.ts'], left: [] });
  const full = roundRecord({ coverage, skipped: [], delta: null, contentShas: {}, fingerprints: fp });
  assert.deepEqual(full.notShown, []);
  assert.equal(full.deltaFiles, undefined);
  assert.equal(full.coverage.delta, null);
  assert.equal(full.coverage.filesReviewed, 3);
});

test('diff fingerprints in a session do not count as files changed since last round', () => {
  const p = plan({ prior: prior({ fileShas: { [DIFF_KEY_PREFIX + 'a.ts']: 'x', '@brief:harshness': 'medium' } }), contents, ai: 'claude', choice: full });
  assert.equal(p.session?.resume, true);
  assert.ok(!Object.keys(p.session!.changedSinceLast).some((k) => k.startsWith('@diff:') || k.startsWith('@brief:')));
  assert.ok(!p.session!.unchangedFiles.some((k) => k.startsWith('@diff:') || k.startsWith('@brief:')));
});

test('--full-diff beats the environment; LGTM_DELTA_ROUNDS=off switches delta rounds off', () => {
  assert.equal(deltaRoundsEnabled(undefined, ''), true);
  assert.equal(deltaRoundsEnabled(undefined, 'OFF'), false);
  assert.equal(deltaRoundsEnabled(true, ''), false);
});

test('a section that only changed position in the diff has not moved', () => {
  const before = diffSectionShas(sections(['a.ts', '+a'], ['z.ts', '+z']));
  const now = diffSectionShas(sections(['z.ts', '+z'], ['m.ts', '+m'], ['a.ts', '+a']));
  assert.equal(now[DIFF_KEY_PREFIX + 'a.ts'], before[DIFF_KEY_PREFIX + 'a.ts']);
  assert.equal(now[DIFF_KEY_PREFIX + 'z.ts'], before[DIFF_KEY_PREFIX + 'z.ts']);
});
