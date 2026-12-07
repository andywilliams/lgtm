import { createHash, randomUUID } from 'node:crypto';
import { resolveModel, type AIProvider, type RoundModelChoice } from './ai.js';
import type { LoopSession } from './db.js';

/**
 * What a round ASKED the CLI for, as a comparable string: 'full:<id>' (the operator's
 * default model, named), 'late:<id>' (the round policy's cheaper model) or
 * 'explicit:<id>' (--model). Compared instead of the CLI-reported id, because settings
 * may name the default as an alias ('opus', 'opusplan') and the envelope reports the
 * real id. The full model is NAMED rather than left implicit so that changing the
 * operator's default mid-loop restarts the session: the prompt cache is model-scoped,
 * and a resumed session on another model would replay its whole context uncached.
 */
/**
 * `fullModel` has three states, and two of them look alike: `undefined` means "use the
 * operator's configured model" (the default fires — in JavaScript an explicit `undefined`
 * argument triggers a default parameter just as an absent one does); `null` means
 * "explicitly none", the state of a machine with no model configured, which a caller can
 * otherwise only reach by having such a machine. Tests need the second; DWLF-243 was the
 * test that thought it was passing it and was passing the first.
 */
export function modelRoleOf(choice: RoundModelChoice, fullModel: string | null | undefined = resolveModel()): string {
  const bare = (id: string) => id.replace(/\[.*\]$/, '');
  if (choice.source === 'explicit' && choice.model) return `explicit:${bare(choice.model)}`;
  if (choice.model) return `late:${bare(choice.model)}`;
  return `full:${fullModel ? bare(fullModel) : 'cli-default'}`;
}

/** Pseudo-path under which the reviewer's own system prompt is fingerprinted; a change restarts the session. */
export const SYSTEM_PROMPT_KEY = '@system-prompt';

/**
 * Tokens of context a session may hold before the next round starts a fresh one, against
 * the CLI's 1M window. Measured in the same unit the log records: the prompt text lgtm
 * SENT (chars/4) plus the replies — NOT the envelope's billed prompt_tokens, which sums
 * the CLI's internal turns and read 1.2M for a 250k prompt. The CLI compacts a
 * conversation that nears the window (measured: an 883k-token session plus a 150k
 * message came back as 228k with the whole cache lost) and a compacted session reviews
 * from a summary instead of the files, so a fresh full prompt is cheaper and better.
 */
export const SESSION_CONTEXT_BUDGET = 700_000;
const CHARS_PER_TOKEN = 4;

export interface SessionPlan {
  /** sha1 of every file's contents as sent this round (changed files and related files). */
  fileShas: Record<string, string>;
  /** The session to run in, or null when sessions are off / the provider is not claude. */
  session: { id: string; resume: boolean; changedSinceLast: Record<string, string>; unchangedFiles: string[] } | null;
  /** The round's model choice after the session decision (a continued session may keep its model). */
  choice: RoundModelChoice;
  note?: string;
}

/**
 * Decide whether this round continues the loop's session or opens one. Continue when a
 * session exists, --fresh was not given, and the session's model ROLE fits the round:
 * the same role, or the session is on the full model and the round would merely go
 * cheaper — a cached full-model turn beats an uncached cheaper one. A session on the
 * cheaper model does not carry a round the policy says needs the full one (an open
 * BUG/SECURITY, a non-chill round), and an explicit --model is honoured exactly.
 * Otherwise a new session with the full prompt. Files the session has seen are compared
 * by sha1 so a resumed round sends only what moved — related files included.
 */
export function planSession(input: {
  prior: LoopSession | null;
  contents: Record<string, string>;
  ai: AIProvider;
  fresh?: boolean;
  choice: RoundModelChoice;
  newId?: () => string;
  /** The operator's default model; defaults to the resolved one. `null` = explicitly none (see modelRoleOf). */
  fullModel?: string | null;
}): SessionPlan {
  const { prior, contents, ai, fresh, choice, newId = randomUUID } = input;
  const fileShas: Record<string, string> = {};
  for (const [path, content] of Object.entries(contents)) fileShas[path] = createHash('sha1').update(content).digest('hex');
  const sessionsOff = (process.env.LGTM_SESSIONS ?? '').toLowerCase() === 'off';
  if (sessionsOff || ai !== 'claude') return { fileShas, session: null, choice };

  const fullModel = 'fullModel' in input ? input.fullModel : undefined;
  const wanted = modelRoleOf(choice, fullModel);
  // The role this round would have used had the policy not gone cheaper.
  const fullRole = modelRoleOf({ model: undefined, source: 'policy', reason: '' }, fullModel);
  const sessionRole = prior?.role ?? null;
  const sameRole = sessionRole === wanted;
  // A full-model session carries a round that would merely have gone cheaper — but only
  // while it is the SAME full model; a changed default is a different cache.
  const fullBeatsCheaper = sessionRole === fullRole && wanted.startsWith('late:');
  // The reviewer's own rules changed (lgtm upgraded mid-loop): the session's earlier
  // instructions would contradict this round's — start over.
  const rulesChanged = Boolean(prior && SYSTEM_PROMPT_KEY in fileShas && prior.fileShas[SYSTEM_PROMPT_KEY] !== undefined && prior.fileShas[SYSTEM_PROMPT_KEY] !== fileShas[SYSTEM_PROMPT_KEY]);
  // What this round would add to the session: the files that moved (the diff and the
  // per-round tail are small next to them). Over budget ⇒ a fresh session, not a compaction.
  let changedChars = 0;
  if (prior) for (const [path, content] of Object.entries(contents)) if (prior.fileShas[path] !== fileShas[path]) changedChars += content.length;
  const wouldHold = (prior?.lastPromptTokens ?? 0) + Math.ceil(changedChars / CHARS_PER_TOKEN);
  const overBudget = Boolean(prior && prior.lastPromptTokens !== null && wouldHold > SESSION_CONTEXT_BUDGET);
  if (prior && !fresh && !rulesChanged && !overBudget && (sameRole || fullBeatsCheaper)) {
    const changedSinceLast: Record<string, string> = {};
    const unchangedFiles: string[] = [];
    for (const [path, content] of Object.entries(contents)) {
      if (prior.fileShas[path] === fileShas[path]) unchangedFiles.push(path); else changedSinceLast[path] = content;
    }
    const kept: RoundModelChoice = fullBeatsCheaper
      ? { model: undefined, source: 'policy', reason: `continuing the loop's session on the full model (prompt cache beats ${choice.model}; ${Object.keys(changedSinceLast).length} file(s) changed since last round)` }
      : { ...choice, reason: `continuing the loop's session (${choice.reason}; ${Object.keys(changedSinceLast).length} file(s) changed since last round)` };
    return { fileShas, session: { id: prior.id, resume: true, changedSinceLast, unchangedFiles: unchangedFiles.sort() }, choice: kept };
  }
  const why = rulesChanged ? "the reviewer's system prompt changed since it opened"
    : overBudget ? `it holds ~${Math.round((prior!.lastPromptTokens ?? 0) / 1000)}k tokens and this round would add ~${Math.round(changedChars / CHARS_PER_TOKEN / 1000)}k, past the ${SESSION_CONTEXT_BUDGET / 1000}k budget where the CLI would compact it`
    : `it ran as ${sessionRole ?? 'unknown'}, this round needs ${wanted}`;
  const note = prior && !fresh ? `⟳  session: not continuing ${prior.id.slice(0, 8)} (${why}) — opening a new one` : undefined;
  return { fileShas, session: { id: newId(), resume: false, changedSinceLast: {}, unchangedFiles: [] }, choice, note };
}

/**
 * Delta re-rounds (DWLF-1047). A continued session already holds the full diff it was
 * shown on earlier rounds, so a later round sends only the diff sections of files whose
 * section moved since the last round that REVIEWED, and is told to review just those. A
 * file left out is "carried": its open findings stay open through the same not-shown rule
 * that keeps findings on --exclude'd files open (DisposeOptions.notShown), so absence is
 * never read as "fixed", and the STOP rule still refuses while a BUG stands on one.
 *
 * Each row records the round's fingerprints: every diff section under `@diff:<path>`, and
 * the brief it was reviewed under (`@brief:harshness`, `@brief:scope`). Which row's
 * fingerprints COUNT is the log's call (loopContext): the latest row that reviewed, under
 * the current round key, so a failed or salvaged round's files are offered again.
 */
export const DIFF_KEY_PREFIX = '@diff:';
export const BRIEF_KEY_PREFIX = '@brief:';

/** A per-round fingerprint (diff section or brief), as opposed to a file's contents. */
export function isRoundFingerprint(key: string): boolean {
  return key.startsWith(DIFF_KEY_PREFIX) || key.startsWith(BRIEF_KEY_PREFIX);
}

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');

export function diffSectionShas(sections: { path: string; text: string }[]): Record<string, string> {
  const shas: Record<string, string> = {};
  // Trailing newlines trimmed: splitDiff leaves the last section's final newline on it and
  // the others' off, so the same section would hash differently by position alone.
  for (const s of sections) shas[DIFF_KEY_PREFIX + s.path] = sha1(s.text.replace(/\n+$/, ''));
  return shas;
}

export interface ReviewBrief { harshness: string; scope?: string | null }

export function briefShas(brief: ReviewBrief): Record<string, string> {
  return { [BRIEF_KEY_PREFIX + 'harshness']: brief.harshness, [BRIEF_KEY_PREFIX + 'scope']: sha1(brief.scope ?? '') };
}

/** Every fingerprint a round's row records. */
export function roundFingerprints(sections: { path: string; text: string }[], brief: ReviewBrief): Record<string, string> {
  return { ...diffSectionShas(sections), ...briefShas(brief) };
}

const HARSHNESS_RANK: Record<string, number> = { chill: 0, medium: 1, pedantic: 2 };

export interface DeltaPlan {
  /** The diff to send: only the sections that moved, joined exactly as splitDiff cut them. */
  diff: string;
  /** Files whose section moved (or is new) since the last reviewed round. */
  files: string[];
  /** Files still in the diff whose section did not move: their findings carry, unread. */
  carried: string[];
  /** Files in the last reviewed round's diff that are no longer part of the change. */
  left: string[];
}

/**
 * The delta for a round, or null for a full round. Full when: delta rounds are off
 * (`LGTM_DELTA_ROUNDS=off` or --full-diff), no reviewed round under this key recorded
 * fingerprints, the brief got stricter or changed scope (the carried files never had that
 * pass — the auto-chill lowering harshness is fine), nothing moved (a re-run at another
 * harshness or scope gets the whole diff, as before), or everything moved.
 */
export function planDelta(input: {
  sections: { path: string; text: string }[];
  priorShas: Record<string, string> | null | undefined;
  brief: ReviewBrief;
  enabled: boolean;
  /** Files still in the change but skipped this round (--exclude, .gitattributes): not "left". */
  skipped?: Iterable<string>;
}): DeltaPlan | null {
  const { sections, priorShas, brief, enabled } = input;
  if (!enabled || !priorShas) return null;
  const priorPaths = Object.keys(priorShas).filter((k) => k.startsWith(DIFF_KEY_PREFIX)).map((k) => k.slice(DIFF_KEY_PREFIX.length));
  if (priorPaths.length === 0) return null;
  const was = (k: string) => priorShas[BRIEF_KEY_PREFIX + k];
  const now = briefShas(brief);
  if (was('harshness') === undefined || was('scope') !== now[BRIEF_KEY_PREFIX + 'scope']) return null;
  if ((HARSHNESS_RANK[brief.harshness] ?? 1) > (HARSHNESS_RANK[was('harshness')] ?? 1)) return null;
  const shas = diffSectionShas(sections);
  const moved = sections.filter((s) => priorShas[DIFF_KEY_PREFIX + s.path] !== shas[DIFF_KEY_PREFIX + s.path]);
  if (moved.length === 0 || moved.length === sections.length) return null;
  const movedPaths = new Set(moved.map((s) => s.path));
  const present = new Set([...sections.map((s) => s.path), ...(input.skipped ?? [])]);
  return {
    diff: moved.map((s) => s.text).join('\n'),
    files: moved.map((s) => s.path),
    carried: sections.filter((s) => !movedPaths.has(s.path)).map((s) => s.path),
    left: priorPaths.filter((p) => !present.has(p)).sort(),
  };
}

/** Delta rounds are on unless switched off; --full-diff beats the environment. */
export function deltaRoundsEnabled(fullDiffFlag: boolean | undefined, envValue = process.env.LGTM_DELTA_ROUNDS): boolean {
  if (fullDiffFlag) return false;
  return (envValue ?? '').toLowerCase() !== 'off';
}

/**
 * What a round's row and JSON say it read, from what the diff scope skipped and the delta
 * (if the attempt that answered ran as one). Pure, so the safety property — a carried
 * file is NOT_SHOWN, never silently judged by its absence — is pinned by a test.
 */
export function roundRecord<C extends { filesReviewed: number; diffChars: number }>(input: {
  coverage: C;
  skipped: Iterable<string>;
  delta: DeltaPlan | null;
  contentShas: Record<string, string>;
  fingerprints: Record<string, string>;
}): { notShown: string[]; deltaFiles: string[] | undefined; fileShas: Record<string, string>; coverage: C & { delta: { files: string[]; carried: string[]; left: string[] } | null } } {
  const { coverage, skipped, delta, contentShas, fingerprints } = input;
  return {
    notShown: [...skipped, ...(delta?.carried ?? [])],
    deltaFiles: delta?.files,
    fileShas: { ...contentShas, ...fingerprints },
    coverage: delta
      ? { ...coverage, filesReviewed: delta.files.length, diffChars: delta.diff.length, delta: { files: delta.files, carried: delta.carried, left: delta.left } }
      : { ...coverage, delta: null },
  };
}
