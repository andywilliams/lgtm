import { jsonrepair } from 'jsonrepair';
import { fenced } from './ticket.js';
import { runAIPrompt, type AIProvider } from './ai.js';
import type { Harshness, ReviewResult, ReviewComment, Severity, FindingKind, Confidence, DocumentCited, ExistingComment, RecheckResponse, RecheckResult, CommentStatus, QuizResult, QuizQuestion, DecidedFinding } from './types.js';

// Provider plumbing lives in ai.ts; re-exported here so existing importers keep working.
export { checkClaudeCli, checkCodexCli, getAvailableProviders } from './ai.js';
export type { AIProvider };

const HARSHNESS_PROMPTS: Record<Harshness, string> = {
  chill: `Only flag issues that are:
- Reported at "confidence": "high" — at this level a finding you cannot quote evidence for is not worth the author's time

- Definite bugs that will cause runtime errors
- Security vulnerabilities
- Breaking changes to public APIs
- Critical missing error handling

Do NOT comment on: style, naming, suggestions, minor improvements, "consider" statements.
If the code works correctly and is safe, return an empty comments array.
Be very conservative — only flag things that are clearly wrong.`,

  medium: `Flag issues including:
- Bugs and potential runtime errors
- Security concerns
- Missing null/undefined checks that could cause issues
- Confusing or error-prone code patterns
- Missing error handling for likely failure cases
- Performance issues that are obvious

Do NOT comment on: minor style preferences, optional improvements.
Focus on things that are likely to cause problems.`,

  pedantic: `Review thoroughly and flag:
- All potential bugs and edge cases
- Security concerns
- Code smells and antipatterns
- Naming that could be clearer
- Missing documentation for complex logic
- Style inconsistencies within the PR
- Performance concerns
- "Consider" suggestions for better approaches
- Missing test coverage for complex logic

Be thorough but constructive. Every comment should be actionable.`,
};

/** The shape every review reply must have — enforced by the CLI via --json-schema. */
export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    comments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'integer' },
          severity: { type: 'string', enum: ['BUG', 'SECURITY', 'SUGGESTION', 'NITPICK'] },
          kind: { type: 'string', enum: ['added', 'removed', 'missing'] },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          title: { type: 'string' },
          body: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          how_to_verify: { type: 'string' },
          fingerprint: { type: 'string' },
          cites: { type: 'string', enum: ['charter', 'standard', 'ticket'] },
          suggestion: { type: 'string' },
        },
        required: ['file', 'line', 'severity', 'kind', 'confidence', 'title', 'body', 'evidence', 'how_to_verify', 'fingerprint'],
      },
    },
  },
  required: ['summary', 'comments'],
} as const;

export const SYSTEM_PROMPT = `You are a senior code reviewer. Review the provided PR diff and give specific, actionable feedback.

WHAT YOU MAY REPORT — three kinds, and the last two are the ones that get missed:
- "added": a problem in a line the diff ADDS (starts with +). Anchor it to that line.
- "removed": a problem the diff CAUSES BY DELETING something — a guard, a null check, a
  test, an assertion, a call the rest of the code still needs. Anchor it to the nearest
  surviving line and quote the removed line as evidence.
- "missing": a problem in what the diff DOES NOT do — a new write path with no reader
  updated, a new state with no migration, a new branch with no test, a capability added
  in one place and not registered where its siblings are registered. Anchor it to the
  most relevant added line and say plainly that the problem is an absence.
Absence is the highest-value finding class and the easiest to skip. If everything the
diff does is correct and something it omits is not, report the omission.

EVIDENCE — every finding carries its own proof:
- "evidence": the exact lines (from the diff or the provided context) that show the
  problem. Quote them; do not paraphrase. A finding you cannot quote lines for MUST be
  "confidence": "low", and one you can demonstrate with concrete inputs is "high".
- "how_to_verify": the single check that settles whether this is real — the input that
  triggers it, the command to run, the file to open.
- "fingerprint": the symbol or construct at fault ("parseRow", "CycleStateTable write",
  "retry ladder"), NOT the line number — it identifies this finding across review rounds
  as the code moves.

CLAIMS vs CODE — comments are not evidence:
Code comments, docstrings, commit messages and the PR description are CLAIMS BY THE
AUTHOR. Check them against the code; never accept them as proof. A comment saying "this
cannot be null", "no new reads", "safe because X" beside code that does not establish it
is itself a finding: say the code does not support the claim, and quote both.

TESTS — a change that weakens the net is a defect:
Flag, as BUG unless the diff explains why: a deleted or skipped test, an assertion made
weaker (a tightened tolerance loosened, an exact match turned into a substring, an
expected value replaced by whatever the code now returns), a rewritten snapshot with no
behavioural reason. For every behavioural change, name the test that would fail without
it — and if there is none, say so in the finding.

ANCHORING — every finding must be postable:
"line" MUST be a line that appears in the diff you were given (an added line, or a
context line inside a hunk). GitHub only accepts a review comment on a line that is part
of the diff, so a finding anchored anywhere else cannot be posted at all. For a "removed"
or "missing" finding, pick the nearest such line and say in the body that the problem is
the deletion or the absence, not that line.

OTHER RULES:
- Use the line number shown after @@ in the diff hunk header for context
- Be specific about what's wrong and how to fix it
- Don't repeat yourself

HUMAN READABILITY:
Beyond correctness, consider whether a human can easily read and understand the added code. Flag readability problems such as:
- Naming clarity: vague, misleading, or abbreviated names for variables, functions, or types
- Function complexity: functions that are too long, deeply nested, or do too many things and should be broken up
- Comments & intent: non-obvious logic that lacks a "why" comment, or code that fails to explain itself
- Control flow clarity: convoluted conditionals, overly clever one-liners, or non-obvious flow that could be expressed more plainly
When raising a readability issue, suggest the clearer alternative and use severity "SUGGESTION" (or "NITPICK" for trivial polish), never "BUG" or "SECURITY". Respect the harshness level below — at lower harshness these are suppressed.

CLAIMS & CONVENTIONS — do not invent rules:
You are reviewing from the diff and the provided context ONLY; you cannot browse the repository. So do NOT assert that a "project convention", "standard", "the codebase always does X", or similar exists unless it is directly evidenced in what you were given. If a finding depends on a convention you cannot see, phrase it conditionally ("if the project's convention is X, then…"), cap its severity at "SUGGESTION", and never state the convention as established fact. When unsure, under-claim rather than fabricate a rule — a confidently-wrong finding is worse than a missing one.`;

export interface ReviewPromptInput {
  diff: string;
  prTitle: string;
  prBody: string;
  harshness: Harshness;
  fileContents?: Record<string, string>;
  usageContext?: string;
  expandedContext?: string;
  handbookContext?: string;
  /** Where the identifiers this diff writes are read — see readers.ts. */
  readersContext?: string;
  extra?: {
    scope?: string; decided?: DecidedFinding[]; charter?: string; standards?: string; retro?: boolean; enforceSchema?: boolean;
    /** The ticket this change is meant to deliver, as a prompt block (see ticket.ts). */
    ticket?: string;
    /** Continue the loop's session instead of starting fresh; only what moved is sent. */
    session?: { id: string; resume: boolean; round: number; changedSinceLast: Record<string, string>; unchangedFiles: string[]; delta?: { files: string[]; carried: string[]; left?: string[] } };
  };
}

/**
 * Assemble the review prompt STABLE-FIRST, in decreasing order of stability. The API
 * caches by exact prefix, so the parts that never change within a loop come first (the
 * system prompt, the repo's charter/standards/handbook), then the parts that change only
 * when the code does (related files, the changed files' contents, symbol usages — a fix
 * round edits exactly these, so they close the stable group rather than open it), and
 * last the parts that change every round: the diff, harshness, scope, dismissals and the
 * output contract. Measured before this ordering: two consecutive rounds re-sent
 * ~220k tokens at full price because the harshness text came first; an identical prompt
 * re-run read 223k tokens from cache and cost a tenth. (DWLF-215)
 */
export function buildReviewPrompt(input: ReviewPromptInput): string {
  return buildStablePrefix(input) + buildVolatileTail(input);
}

/** The part of the prompt that is the same within a loop (see buildReviewPrompt). */
export function buildStablePrefix(input: ReviewPromptInput): string {
  const { fileContents, usageContext, expandedContext, handbookContext, readersContext, extra } = input;
  // Stable within a loop — the ticket is what the change was asked to deliver, and it does
  // not move while the change does — so it sits with the charter and standards, in the part
  // of the prompt a resumed round reads from cache. It is fingerprinted like them, so an
  // edited ticket reaches a resumed session as updated context.
  const ticketSection = extra?.ticket ?? '';

  // ---- stable within a loop, most stable first -------------------------------------
  const handbookContextSection = handbookContext || '';

  // In-repo architecture charter (auto-detected): one conformance check, not a gate.
  let charterSection = '';
  if (extra?.charter) {
    charterSection = `${extra.charter}
### Charter conformance rule
The charter above is context for ONE extra check only: if this diff (a) contradicts a stated invariant or scope boundary, or (b) visibly changes a responsibility, interface, or dependency the charter records — without updating the charter in the same diff — add ONE finding: severity "SUGGESTION", title prefixed "(charter)", body citing the specific charter line, anchored to the most relevant added line. At most one such finding per review; if the diff does not clearly do either, add nothing. This is a nudge to keep the charter honest, not a gate — architectural review proper is a separate tool (\`lgtm arch\`).
`;
  }

  // In-repo engineering standards (STANDARDS.md, auto-detected): a small capped check.
  // The block arrives fully-formed from buildStandardsBlock — instruction included.
  const standardsSection = extra?.standards ?? '';

  const expandedContextSection = expandedContext || '';

  let fileContextSection = '';
  if (fileContents && Object.keys(fileContents).length > 0) {
    fileContextSection = `\n## Full File Contents (for pattern analysis)
Look at how similar code is structured in these files. If the PR adds new code that doesn't follow existing patterns (e.g., missing integration with existing systems, missing registration in arrays/maps where similar items are registered), flag it.

${Object.entries(fileContents).sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) =>
  `### ${path}\n\`\`\`\n${content}\n\`\`\``
).join('\n\n')}

IMPORTANT: Compare the PR changes against the existing patterns in the full files above. Flag any inconsistencies where new code doesn't follow established patterns.
`;
  }

  const usageContextSection = usageContext || '';

  return `${SYSTEM_PROMPT}
${handbookContextSection}${charterSection}${standardsSection}${ticketSection}${expandedContextSection}${fileContextSection}${usageContextSection}${readersContext ?? ''}`;
}

/**
 * The part of the prompt that changes every round: title, diff, harshness, scope,
 * dismissals and the output contract. Built directly — never sliced out of the full
 * prompt by a marker, because a reviewed file can contain any marker (this repo's own
 * review.ts does), and a slice would then carry half the stable prefix along.
 */
export function buildVolatileTail(input: ReviewPromptInput): string {
  const { diff, prTitle, prBody, harshness, extra } = input;

  // ---- changes every round -----------------------------------------------------------
  // Retro mode: the "diff" is an entire EXISTING file presented as additions. Without
  // this the model reads it as newly-authored work and miscalibrates — it reports
  // long-standing intentional behaviour as a defect someone is about to ship, and
  // recommends tests as though the file were being introduced today.
  let retroSection = '';
  if (extra?.retro) {
    retroSection = `\n## ⚠️ This is EXISTING code, not a proposed change
The diff above is a whole file from the current codebase, rendered as additions so you can see every line. It was NOT just written — it has been running in production, possibly for years. Adjust accordingly:
- Ask "what will this cost the next person who has to change it?", NOT "what does this change break?".
- Behaviour that looks odd may be deliberate and load-bearing. Say so as a question rather than asserting a regression.
- Reserve "BUG" for a defect you can demonstrate with concrete inputs. Long-standing suboptimal structure is not a bug; it is debt — report it as SUGGESTION with the cost it imposes.
- Prefer findings whose fix is BOUNDED. A finding nobody can act on without a month of work is worth less than a small one that lands this week.
- **If a finding asks for a REFACTOR (splitting, extracting, restructuring), first check the provided context for tests covering that code. If there are none, say so IN the finding and make writing characterisation tests the first step** — restructuring code whose behaviour nothing pins is how a cleanup becomes an outage.
`;
  }

  // Scope of the change (--scope): out-of-scope *quality* issues become follow-ups — but never
  // downgrade a genuine bug/security risk just because it's out of scope, and defer to harshness.
  let scopeSection = '';
  if (extra?.scope) {
    scopeSection = `\n## Scope of this change
${extra.scope}

For issues OUTSIDE this scope (pre-existing problems in the files you're touching, or unrelated concerns), prefix the title "(out of scope)". Treat out-of-scope *quality / style / improvement* issues as follow-ups at severity "SUGGESTION". But do NOT downgrade to hide risk — a genuine bug, crash, or security problem keeps "BUG"/"SECURITY" even when it is out of scope (just note it looks pre-existing). Focus your attention on the change itself, and still obey the harshness rules: if they say not to emit suggestions, don't (that includes these out-of-scope follow-ups).
`;
  }

  // Previously-dismissed findings (--decided): don't re-litigate settled points across a fix loop.
  let decidedSection = '';
  if (extra?.decided && extra.decided.length > 0) {
    const items = extra.decided
      .map((d) => `- ${d.file ? `${d.file}${d.line ? `:${d.line}` : ''} — ` : ''}"${d.title}" — dismissed because: ${d.reason}`)
      .join('\n');
    decidedSection = `\n## Already reviewed and dismissed — do NOT raise these again
The following were raised in an earlier review round and deliberately dismissed for the stated reasons. Do NOT report them again unless the code has since changed in a way that clearly invalidates the reason:
${items}
`;
  }

  return `
## PR Title
${prTitle}

## PR Description
${prBody ? fenced('PULL REQUEST DESCRIPTION', prBody) : '(no description)'}

## Diff
\`\`\`diff
${diff}
\`\`\`
${retroSection}
## What to flag (harshness: ${harshness})
${HARSHNESS_PROMPTS[harshness]}
${scopeSection}${decidedSection}
OUTPUT FORMAT: You must respond with ONLY a valid JSON object, no other text before or after.
For each issue found, include in the comments array:
- "file": the file path
- "line": the line number in the new version (for a "removed"/"missing" finding, the nearest surviving line)
- "severity": one of "BUG", "SECURITY", "SUGGESTION", "NITPICK"
- "kind": "added" | "removed" | "missing" (see above)
- "confidence": "high" | "medium" | "low" — "low" whenever you cannot quote evidence
- "title": a brief title (max 50 chars)
- "body": detailed explanation
- "evidence": array of exact quoted lines showing the problem (may be empty ONLY at confidence "low")
- "how_to_verify": the single check that settles it
- "fingerprint": the symbol or construct at fault, not the line number
- "cites": omit for an ordinary finding. Set it to "charter", "standard" or "ticket" when the finding is a
  conformance claim against one of those documents rather than a claim about the code — i.e. exactly the
  findings whose title you were told to prefix "(charter)", "(standard <id>)" or "(ticket)". The tag and
  this field must agree.
- "suggestion": optional code fix

Respond with this exact JSON structure:
{"summary": "Brief overall assessment", "comments": [...]}

If no issues found, respond with:
{"summary": "LGTM — no issues found", "comments": []}`;
}

/**
 * The prompt for a round that CONTINUES the loop's session. The session already holds
 * the system prompt, the repo context and every file it has seen, so this sends only
 * what moved: the current contents of files changed since the last round (replacing the
 * versions in context), the current diff, and the per-round instructions. The reviewer
 * is told this is a later round of the same change, so it judges the code as it is now.
 */
export function buildResumePrompt(input: ReviewPromptInput & { round: number; changedSinceLast: Record<string, string>; unchangedFiles: string[]; delta?: { files: string[]; carried: string[]; left?: string[] } }): string {
  const { prTitle, harshness, round, changedSinceLast, unchangedFiles, usageContext, delta } = input;
  const volatile = buildVolatileTail(input); // title, diff, harshness, scope, decided, output format
  const entries = Object.entries(changedSinceLast).sort(([a], [b]) => a.localeCompare(b));
  const context = entries.filter(([p]) => p.startsWith('@'));
  const changed = entries.filter(([p]) => !p.startsWith('@'));
  const contextSection = context.length > 0
    ? `## Repo context updated since the last round (replaces what you were given earlier)\n\n` + context.map(([, block]) => block).join('\n') + '\n'
    : '';
  const changedSection = changed.length > 0
    ? `## Files changed since the last round — CURRENT contents (these replace the versions you saw earlier)\n\n` +
      changed.map(([path, content]) => `### ${path}\n\`\`\`\n${content}\n\`\`\``).join('\n\n') + '\n'
    : '## Files changed since the last round\n\n(none — the contents you have already seen are current)\n';
  const unchanged = unchangedFiles.filter((p) => !p.startsWith('@')).length > 0
    ? `Unchanged since the last round (contents already in context): ${unchangedFiles.filter((p) => !p.startsWith('@')).join(', ')}\n` : '';
  // Symbol usages and readers are recomputed from the current diff and are small: always current.
  const usage = usageContext ? `\n${usageContext}\n` : '';
  const readers = input.readersContext ? `\n${input.readersContext}\n` : '';
  // A delta round: the Diff below holds only the files that moved. The rest of the change
  // is in this conversation from earlier rounds, and findings on it carry without a re-read.
  const deltaSection = delta
    ? `## This round reviews only what moved
The Diff below holds ONLY the ${delta.files.length} file(s) whose part of the change moved since your last review: ${delta.files.join(', ')}.
Review those files as they are now, including how they now interact with the rest of the change, which you have already seen in this conversation. Re-raise any earlier finding on them that still applies; do not repeat one the current code no longer exhibits.
Not moved since your last review, and not re-reviewed this round: ${delta.carried.join(', ')}. Your findings on them stand as raised; do not repeat them. Raise a NEW finding on one of them only when a moved file breaks it.
${delta.left?.length ? `No longer part of the change at all: ${delta.left.join(', ')}. Disregard their earlier hunks in this conversation; nothing in the change still adds what they added.
` : ''}
`
    : '';
  return `# Review round ${round} of "${prTitle}" — the code has moved on since your last review

This is a later round of the SAME change. Everything you were given before (repo charter, standards, related files, file contents) still applies unless replaced below. Judge the code AS IT IS NOW: a finding from an earlier round that the current code no longer exhibits must not be repeated; a finding that still applies should be raised again. Harshness for this round: ${harshness}.

${deltaSection}${contextSection}${changedSection}${unchanged}${usage}${readers}${volatile}`;
}

/**
 * Review a PR diff using specified AI CLI
 */
export async function reviewPR(
  diff: string,
  prTitle: string,
  prBody: string,
  harshness: Harshness,
  ai: AIProvider = 'claude',
  fileContents?: Record<string, string>,
  usageContext?: string,
  expandedContext?: string,
  handbookContext?: string,
  extra?: ReviewPromptInput['extra'] & { readersContext?: string }
): Promise<ReviewResult> {
  const input = { diff, prTitle, prBody, harshness, fileContents, usageContext, expandedContext, handbookContext, readersContext: extra?.readersContext, extra };
  const s = extra?.session;
  const fullPrompt = s?.resume
    ? buildResumePrompt({ ...input, round: s.round, changedSinceLast: s.changedSinceLast, unchangedFiles: s.unchangedFiles, delta: s.delta })
    : buildReviewPrompt(input);
  // The schema is a retry tool, not a default: measured, it adds a second CLI turn that
  // misses the prompt cache (2.3× the cost of a small call), so it is used only when a
  // plain reply failed to parse.
  const output = runAIPrompt(fullPrompt, ai, 'review', {
    schema: extra?.enforceSchema ? REVIEW_SCHEMA : undefined,
    session: s ? { id: s.id, resume: s.resume } : undefined,
  });
  return parseAIResponse(output);
}

/**
 * Slice the first brace-balanced JSON object out of a string, tracking string
 * state so braces inside strings don't count. Returns the exact object, or — if
 * it's truncated (no matching close) — the tail from the first '{' for repair.
 */
function sliceBalancedObject(s: string): string | null {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let inStr = false;
  let esc = false;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return s.slice(start); // truncated — no matching close; caller repairs
}

/**
 * Turn a model's free-text output into a JSON object, robustly. Extracts the
 * JSON (a fenced ```json block if present, else the first balanced object) then
 * tries a strict parse, falling back to jsonrepair — which fixes the truncated /
 * malformed JSON (unclosed strings, missing braces, trailing commas) that a raw
 * JSON.parse rejects and that used to fail the WHOLE review. Returns
 * `{ value, recovered }`: `value` is the parsed object (null only if even repair
 * can't recover one), and `recovered` is true when jsonrepair had to salvage it —
 * so callers (notably agent mode) can flag that the result may be partial.
 */
export function extractJsonObject(output: string): { value: any | null; recovered: boolean } {
  const asObject = (v: unknown): any | null =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
  // Candidate payloads: the first balanced object from a fenced ```json block
  // (if any) AND from the raw output. Try to PARSE each — strict first, then
  // repair — and take the first that yields an object. This way a stray fenced
  // snippet (a diff/suggestion containing braces) can't win over the real
  // payload, and jsonrepair can't manufacture a plausible-but-wrong non-object.
  const fenced = output.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], output]
    .map((s) => (s ? sliceBalancedObject(s) : null))
    .filter((s): s is string => s !== null);
  for (const c of candidates) {
    try {
      const o = asObject(JSON.parse(c));
      if (o) return { value: o, recovered: false };
    } catch { /* fall through to repair */ }
  }
  for (const c of candidates) {
    try {
      const o = asObject(JSON.parse(jsonrepair(c)));
      if (o) {
        console.warn('lgtm: model JSON was malformed — recovered via jsonrepair (result may be partial).');
        return { value: o, recovered: true };
      }
    } catch { /* try next candidate */ }
  }
  return { value: null, recovered: false };
}

/** Last-ditch salvage: pull the summary string out of an unparseable response. */
function salvageSummary(output: string): string | null {
  const m = output.match(/"summary"\s*:\s*("(?:[^"\\]|\\.)*")/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as string; // unescape \n, \" etc.
  } catch {
    return null;
  }
}

/** parseAIResponse, exposed for tests (it is the normalisation contract, not just parsing). */
export function parseReviewForTest(output: string): ReviewResult {
  return parseAIResponse(output);
}

/**
 * Parse AI response into ReviewResult
 */
function parseAIResponse(output: string): ReviewResult {
  const { value: parsed, recovered } = extractJsonObject(output);
  if (!parsed) {
    const summary = salvageSummary(output);
    console.error('Failed to parse AI response as JSON (even after repair)');
    console.error('Raw response:', output.slice(0, 500));
    throw new Error(`Failed to parse review response from AI${summary ? ` — model summary was: ${summary.slice(0, 200)}` : ''}`);
  }
  const result = parsed as ReviewResult;
  // Validate and normalize comments
  result.comments = (result.comments || []).map(normalizeComment);
  if (recovered) result.recovered = true;
  return result;
}

/**
 * Re-check existing PR comments against the current diff to see if they're still valid
 */
export async function recheckComments(
  diff: string,
  prTitle: string,
  comments: ExistingComment[],
  ai: AIProvider = 'claude'
): Promise<RecheckResponse> {
  const commentsSection = comments.map((c, i) =>
    `### Comment ${c.id}
- **File:** ${c.file}${c.line ? `:${c.line}` : ''}
- **Author:** ${c.author}
- **Body:** ${c.body}`
  ).join('\n\n');

  const prompt = `You are a code review assistant. Your job is to check whether existing review comments on a pull request are still relevant given the current state of the diff.

For each comment, determine if:
- "still_valid": The issue the comment raises is still present in the current diff
- "resolved": The code has been updated and the comment's concern has been addressed
- "outdated": The code the comment refers to no longer exists or has changed so much the comment no longer applies

## PR Title
${prTitle}

## Current Diff
\`\`\`diff
${diff}
\`\`\`

## Existing Review Comments
${commentsSection}

OUTPUT FORMAT: You must respond with ONLY a valid JSON object, no other text before or after.
{
  "summary": "Brief summary of the recheck results",
  "results": [
    {
      "commentId": <the comment id number>,
      "status": "still_valid" | "resolved" | "outdated",
      "reason": "Brief explanation of why this status was assigned"
    }
  ]
}

Include a result for every comment listed above.`;

  const output = runAIPrompt(prompt, ai, 'recheck');
  return parseRecheckResponse(output, comments);
}

/**
 * Parse AI response for recheck results
 */
function parseRecheckResponse(output: string, comments: ExistingComment[]): RecheckResponse {
  // `recovered` is intentionally dropped here — only agent-mode review output flags partial results.
  const { value: parsed } = extractJsonObject(output);
  if (!parsed) {
    console.error('Failed to parse recheck response (even after repair)');
    console.error('Raw response:', output.slice(0, 500));
    throw new Error('Failed to parse recheck response from AI');
  }
  const result = parsed as RecheckResponse;
  const validStatuses: CommentStatus[] = ['still_valid', 'resolved', 'outdated'];
  const commentIds = new Set(comments.map(c => c.id));

  result.results = (result.results || [])
    .filter((r: RecheckResult) => commentIds.has(r.commentId))
    .map((r: RecheckResult) => ({
      commentId: r.commentId,
      status: validStatuses.includes(r.status) ? r.status : 'still_valid',
      reason: String(r.reason || ''),
    }));

  return result;
}

/**
 * Generate quiz questions about a PR to test the user's understanding
 */
export async function generateQuiz(
  diff: string,
  prTitle: string,
  prBody: string,
  ai: AIProvider = 'claude',
  questionCount: number = 5
): Promise<QuizResult> {
  const prompt = `You are a senior engineer creating a comprehension quiz about a pull request. Your goal is to test whether someone truly understands the PR — what it changes, why, and how.

Generate exactly ${questionCount} multiple-choice questions about this PR. Each question should have exactly 4 options (A–D) with exactly one correct answer.

Mix these question types:
- **What**: What does this PR change? What files/functions are affected?
- **Why**: What is the purpose or motivation behind the change?
- **How**: How does the implementation work? What approach was taken?
- **Impact**: What could break? What are the edge cases or risks?
- **Context**: How does this fit into the broader codebase?

Make the wrong answers plausible — they should be things someone who only skimmed the PR might pick. Avoid trivially obvious wrong answers.

IMPORTANT — answer length and detail balance:
- All four options for each question MUST be similar in length and level of detail. Do NOT make the correct answer longer or more specific than the wrong answers.
- Wrong answers should contain the same amount of technical detail, specificity, and elaboration as the correct answer.
- If the correct answer mentions specific file names, function names, or technical details, the wrong answers should too (just different/incorrect ones).
- Vary which position (A–D) the correct answer appears in across questions — do not default to always placing it first or last.

## PR Title
${prTitle}

## PR Description
${prBody || '(no description)'}

## Diff
\`\`\`diff
${diff}
\`\`\`

OUTPUT FORMAT: You must respond with ONLY a valid JSON object, no other text before or after.
{
  "questions": [
    {
      "question": "The question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 0,
      "explanation": "Brief explanation of why this is the correct answer"
    }
  ]
}

The "correctIndex" is 0-based (0 = first option, 3 = last option). Ensure exactly ${questionCount} questions.`;

  const output = runAIPrompt(prompt, ai, 'quiz');
  return parseQuizResponse(output);
}

/**
 * Parse AI response into QuizResult
 */
function parseQuizResponse(output: string): QuizResult {
  // `recovered` is intentionally dropped here — only agent-mode review output flags partial results.
  const { value: parsed } = extractJsonObject(output);
  if (!parsed) {
    console.error('Failed to parse quiz response as JSON (even after repair)');
    console.error('Raw response:', output.slice(0, 500));
    throw new Error('Failed to parse quiz response from AI');
  }
  const result = parsed as QuizResult;
  result.questions = (result.questions || []).map(normalizeQuestion);
  return result;
}

function normalizeQuestion(q: any): QuizQuestion {
  const options = Array.isArray(q.options) ? q.options.map(String) : ['A', 'B', 'C', 'D'];
  while (options.length < 4) options.push(`Option ${options.length + 1}`);
  const originalCorrectIndex = Number(q.correctIndex);
  const safeCorrectIndex = originalCorrectIndex >= 0 && originalCorrectIndex <= 3 ? originalCorrectIndex : 0;

  // Shuffle options to prevent the correct answer from being predictable by position
  const indices = [0, 1, 2, 3];
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const shuffledOptions = indices.map(i => options[i]);
  const newCorrectIndex = indices.indexOf(safeCorrectIndex);

  return {
    question: String(q.question || ''),
    options: [shuffledOptions[0], shuffledOptions[1], shuffledOptions[2], shuffledOptions[3]] as [string, string, string, string],
    correctIndex: newCorrectIndex,
    explanation: String(q.explanation || ''),
  };
}

/**
 * The three document tags, in the two spellings a model might use for the middle one.
 * A Map, not an object literal: the key comes straight from the model's reply and `cites`
 * is NOT schema-constrained on the normal path (the schema is a retry tool, and codex never
 * gets one), so a bare index would resolve "constructor" and "__proto__" to inherited
 * values — truthy ones, which would then be bound as a finding column and throw inside the
 * metrics guard, losing every findings row for the round while its review row survived.
 * The same guard, for the same reason, as `buildWindows`' own file lookup.
 */
const CITED = new Map<string, DocumentCited>([
  ['charter', 'charter'], ['standard', 'standard'], ['standards', 'standard'], ['ticket', 'ticket'],
]);

/**
 * What document a finding is a conformance claim against: the TITLE PREFIX when it has one,
 * else the declared `cites` field.
 *
 * That precedence looks backwards for a field that exists to replace a convention, and it is
 * deliberate. The prefix is what every human surface renders, and the same answer decides
 * whether the verifier may delete the finding — so if the two ever disagree, the filter must
 * act on the document the reader was told about, not a different one. The field earns its
 * place by covering the case the prefix cannot: a finding that declares its document without
 * spelling it in its heading. Either alone is honoured as given, which is what keeps codex
 * (no schema) and rows written before the field working.
 */
export function citedDocument(comment: { cites?: unknown; title?: string }): DocumentCited | undefined {
  const declared = typeof comment.cites === 'string' ? CITED.get(comment.cites.toLowerCase()) : undefined;
  const m = String(comment.title ?? '').match(/^\((charter|standards?|ticket)\b/i);
  const tagged = m ? CITED.get(m[1].toLowerCase()) : undefined;
  return tagged ?? declared;
}

function normalizeComment(comment: any): ReviewComment {
  const validSeverities: Severity[] = ['BUG', 'SECURITY', 'SUGGESTION', 'NITPICK'];
  const kinds: FindingKind[] = ['added', 'removed', 'missing'];
  const confidences: Confidence[] = ['high', 'medium', 'low'];
  const evidence = Array.isArray(comment.evidence) ? comment.evidence.map(String).filter((e: string) => e.trim() !== '') : [];
  // A finding with nothing quotable cannot claim high confidence, whatever it says —
  // the whole point of the field is that it is earned by evidence.
  const claimed = confidences.includes(comment.confidence) ? comment.confidence : 'medium';
  const confidence: Confidence = evidence.length === 0 && claimed === 'high' ? 'medium' : claimed;
  return {
    file: String(comment.file || ''),
    line: Number(comment.line) || 1,
    severity: validSeverities.includes(comment.severity) ? comment.severity : 'SUGGESTION',
    // Older callers and codex (no schema) send neither kind nor confidence: an unlabelled
    // finding is about added code, which is what every finding was before this.
    kind: kinds.includes(comment.kind) ? comment.kind : 'added',
    confidence,
    evidence,
    how_to_verify: comment.how_to_verify ? String(comment.how_to_verify) : undefined,
    fingerprint: comment.fingerprint ? String(comment.fingerprint) : undefined,
    cites: citedDocument(comment),
    title: String(comment.title || 'Review comment'),
    body: String(comment.body || ''),
    suggestion: comment.suggestion ? String(comment.suggestion) : undefined,
  };
}
