import { execFileSync } from 'child_process';

/**
 * What part of a change a review actually reads — decided once, in one place, and said out loud.
 *
 * Until DWLF-1046 every consumer (review, recheck, quiz, arch) head-sliced the diff at 50,000
 * characters with only a `... (diff truncated)` marker the model might mention and the operator
 * never saw. A review of the first 50k of a 663k diff (block-site #133) looked exactly like a
 * review of the whole thing, and a loop round on a cut diff could mark earlier findings `fixed`
 * simply because their files were past the cut. So the rules here are:
 *
 * - Paths are dropped WHOLE, never cut mid-file: `--exclude` globs, and anything the BASE's
 *   `.gitattributes` marks `linguist-generated` or `-diff` (`binary` implies `-diff`). The base,
 *   not the change: a PR must not be able to mark its own files unreviewable.
 * - What is left either fits the budget or the run REFUSES, naming the size, the biggest files
 *   and the levers — the same refuse-don't-slice choice standardsReview.ts already makes.
 * - Every run carries a coverage record: what was read, what was skipped and why.
 */

/**
 * The most bytes lgtm will take from `gh` or `git` for one diff. One value for both, so PR mode
 * and --local fail at the same size of change (git.ts and github.ts import it).
 */
export const MAX_FETCH_BYTES = 50 * 1024 * 1024;

/**
 * Default diff budget in characters (~40k tokens). The old silent cut was 50k; measured on the
 * review log, about a fifth of loops since Oct-2026 had diffs past that, so a LOUD 50k would have
 * failed them all. 150k reads all but the largest whole; past it the operator chooses.
 */
export const DEFAULT_MAX_DIFF_CHARS = 150_000;

export interface FileDiff {
  path: string;
  text: string;
}

/** Why a file was left out: the caller's `--exclude`, or the repo's own attributes. */
export type SkipKind = 'exclude' | 'linguist-generated' | '-diff';

export interface SkippedPath {
  path: string;
  kind: SkipKind;
  /** The `--exclude` glob that matched; null for an attribute skip. */
  glob: string | null;
  chars: number;
}

/** Why .gitattributes was not consulted — typed, because a caller treats a guard and a failure differently. */
export type AttributesNotRead = 'other-repo' | 'no-base' | 'git-too-old' | 'check-attr-failed';

export interface DiffCoverage {
  /** Files whose diff the reviewer was given — all of each, never part. */
  filesReviewed: number;
  filesInDiff: number;
  skipped: SkippedPath[];
  diffChars: number;
  budgetChars: number;
  /**
   * Whether `.gitattributes` was consulted and from which tree (the base), and if not, why —
   * "no attribute skips" means something only when `read` is true.
   */
  attributes: { read: boolean; source: string | null; notReadBecause: AttributesNotRead | null };
  /**
   * A delta round (DWLF-1047): the files reviewed this round and the files CARRIED, still in
   * the diff but not re-read, their open findings left open. filesReviewed then counts only
   * `files`, so filesInDiff = filesReviewed + skipped + carried. null/absent = a full round.
   */
  delta?: { files: string[]; carried: string[]; left: string[] } | null;
}

export interface ScopedDiff {
  diff: string;
  files: string[];
  coverage: DiffCoverage;
}

/** Thrown when the diff, after exclusions, is over budget. `code` is for callers that must not parse English. */
export class DiffTooLargeError extends Error {
  readonly code = 'diff_too_large';
  constructor(message: string, readonly coverage: DiffCoverage) {
    super(message);
    this.name = 'DiffTooLargeError';
  }
}

/**
 * The machine-readable half of a failure — only for lgtm's OWN refusal. Node and library
 * errors carry `code` too (ENOENT, SQLITE_BUSY); copying any `code` would mix their
 * vocabulary into a field callers are told to switch on.
 */
export function diffFailure(error: unknown): { errorCode?: string; coverage?: DiffCoverage } {
  return error instanceof DiffTooLargeError ? { errorCode: error.code, coverage: error.coverage } : {};
}

/** git's C-style quoting of unusual paths (`"a/caf\303\251"`): strip the quotes and decode the escapes. */
function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  const body = p.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { bytes.push(...Buffer.from(ch, 'utf-8')); continue; }
    const next = body[++i];
    if (/[0-7]/.test(next)) { bytes.push(parseInt(body.slice(i, i + 3), 8)); i += 2; continue; }
    const esc: Record<string, string> = { n: '\n', t: '\t', '"': '"', '\\': '\\' };
    bytes.push(...Buffer.from(esc[next] ?? next, 'utf-8'));
  }
  return Buffer.from(bytes).toString('utf-8');
}

const stripSide = (p: string): string => unquote(p).replace(/^[ab]\//, '');

/**
 * The path a file section is about: the new side, else the old side for a deletion, else the
 * header. Only the extended header is read — it ends at the first hunk — because a removed
 * line `-- a SQL comment` renders as `--- a SQL comment` and must never be taken for a path.
 */
function sectionPath(lines: string[]): string {
  let fromHeader = '';
  for (const line of lines) {
    if (line.startsWith('@@') || line.startsWith('Binary files ')) break;
    if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null')) return stripSide(line.slice(4).replace(/\t.*$/, ''));
    if (line.startsWith('rename to ')) return unquote(line.slice('rename to '.length));
    if (line.startsWith('--- ') && !line.startsWith('--- /dev/null')) fromHeader = stripSide(line.slice(4).replace(/\t.*$/, ''));
  }
  if (fromHeader) return fromHeader;
  // Binary or mode-only sections have no ---/+++ lines; an unrenamed header is `a/P b/P`.
  const header = lines[0].slice('diff --git '.length);
  const quoted = header.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/);
  if (quoted) return stripSide(quoted[2]);
  const half = (header.length - 1) / 2;
  if (Number.isInteger(half) && header.slice(2, half) === header.slice(half + 3)) return header.slice(half + 3);
  return stripSide(header.split(' b/').pop() ?? header);
}

/** Split a unified diff into one section per file. Text before the first `diff --git` is dropped. */
export function splitDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  const lines = diff.split('\n');
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    const section = lines.slice(start, end);
    out.push({ path: sectionPath(section), text: section.join('\n') });
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('diff --git ')) { flush(i); start = i; }
  }
  flush(lines.length);
  return out;
}

/**
 * A glob as a regex over a repo-relative path. `**` crosses directories, `*` and `?` do not,
 * `[...]` is a class. Like .gitignore, a pattern with no `/` matches the file's name at any
 * depth (`*.snap`), a leading `/` anchors to the repo root, and a trailing `/` matches
 * everything beneath the directory.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/^\.\//, '');
  const anchored = g.startsWith('/');
  if (anchored) g = g.slice(1);
  if (g.endsWith('/')) g += '**';
  const anyDepth = !anchored && !g.replace(/\/\*\*$/, '').includes('/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const close = g.indexOf(']', i + 1);
      if (close < 0) re += '\\[';
      else { re += `[${g.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = close; }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${anyDepth ? '(?:.*/)?' : ''}${re}$`);
}

/** The first glob that matches `path`, or null. */
export function matchingExclude(path: string, globs: string[]): string | null {
  for (const g of globs) if (globToRegExp(g).test(path)) return g;
  return null;
}

/**
 * Ask git which paths the attributes in tree `source` (the base) say not to review:
 * `linguist-generated` (set or `=true`) or `-diff` (also set by the `binary` macro). Uses
 * `git check-attr --source`, so nested .gitattributes, macros and precedence are git's, and
 * the change under review cannot exempt its own files. Returns null when it could not ask —
 * the caller reports that rather than implying "none marked".
 */
export function attributeSkips(paths: string[], repoRoot: string, source: string): Map<string, Exclude<SkipKind, 'exclude'>> | null {
  return readAttributes(paths, repoRoot, source).skips;
}

/** attributeSkips, plus why it could not ask: `--source` arrived in git 2.40, and Apple's git has long been 2.39. */
export function readAttributes(paths: string[], repoRoot: string, source: string): { skips: Map<string, Exclude<SkipKind, 'exclude'>> | null; failure: AttributesNotRead | null } {
  if (paths.length === 0) return { skips: new Map(), failure: null };
  let out: string;
  try {
    out = execFileSync('git', ['check-attr', '-z', '--stdin', `--source=${source}`, 'linguist-generated', 'diff'], {
      cwd: repoRoot, input: paths.join('\0'), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: MAX_FETCH_BYTES,
    });
  } catch (e: any) {
    const stderr = String(e?.stderr ?? '');
    return { skips: null, failure: /unknown option|usage: git check-attr/i.test(stderr) ? 'git-too-old' : 'check-attr-failed' };
  }
  const skips = new Map<string, Exclude<SkipKind, 'exclude'>>();
  const f = out.split('\0');
  for (let i = 0; i + 2 < f.length; i += 3) {
    const [path, attr, value] = [f[i], f[i + 1], f[i + 2]];
    if (attr === 'linguist-generated' && (value === 'set' || value === 'true')) skips.set(path, 'linguist-generated');
    else if (attr === 'diff' && value === 'unset' && !skips.has(path)) skips.set(path, '-diff');
  }
  return { skips, failure: null };
}

/** `--max-diff-chars`, else `LGTM_MAX_DIFF_CHARS`, else the default. A bad value is an error, never a silent default. */
export function resolveMaxDiffChars(flag: string | undefined, envValue: string | undefined = process.env.LGTM_MAX_DIFF_CHARS): number {
  const raw = flag ?? envValue;
  if (raw === undefined || raw === '') return DEFAULT_MAX_DIFF_CHARS;
  const trimmed = String(raw).trim().replace(/_/g, '');
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
    throw new Error(`${flag !== undefined ? '--max-diff-chars' : 'LGTM_MAX_DIFF_CHARS'} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return Number(trimmed);
}

const k = (n: number) => `${Math.round(n / 1000).toLocaleString('en-GB')}k`;

/**
 * Drop excluded and attribute-marked files whole, then hold what is left to the budget.
 * Throws DiffTooLargeError rather than cut — a partial review must never look like a whole one.
 */
export function scopeDiff(
  diff: string,
  opts: {
    excludes: string[];
    attributes: Map<string, Exclude<SkipKind, 'exclude'>> | null;
    attributesSource?: string | null;
    attributesNotRead?: AttributesNotRead | null;
    maxChars: number;
  },
): ScopedDiff {
  const sections = splitDiff(diff);
  const kept: FileDiff[] = [];
  const skipped: SkippedPath[] = [];
  for (const s of sections) {
    const glob = matchingExclude(s.path, opts.excludes);
    const attr = opts.attributes?.get(s.path);
    if (glob) skipped.push({ path: s.path, kind: 'exclude', glob, chars: s.text.length });
    else if (attr) skipped.push({ path: s.path, kind: attr, glob: null, chars: s.text.length });
    else kept.push(s);
  }
  // A diff git did not split (no `diff --git` header at all) is passed through as one unit.
  const text = sections.length === 0 ? diff : kept.map((s) => s.text).join('\n');
  const coverage: DiffCoverage = {
    filesReviewed: kept.length,
    filesInDiff: sections.length,
    skipped,
    diffChars: text.length,
    budgetChars: opts.maxChars,
    attributes: opts.attributes !== null
      ? { read: true, source: opts.attributesSource ?? null, notReadBecause: null }
      : { read: false, source: null, notReadBecause: opts.attributesNotRead ?? 'check-attr-failed' },
    // Only review's delta rounds set this; null everywhere else so a consumer can test it.
    delta: null,
  };
  if (text.length > opts.maxChars) {
    const biggest = [...kept].sort((a, b) => b.text.length - a.text.length).slice(0, 5)
      .map((s) => `  ${k(s.text.length).padStart(6)}  ${s.path}`).join('\n');
    const dropped = skipped.length ? ` (after skipping ${skipped.length} file(s), ${k(skipped.reduce((n, s) => n + s.chars, 0))} chars)` : '';
    throw new DiffTooLargeError(
      `Diff too large to review whole: ${text.length.toLocaleString('en-GB')} chars across ${kept.length} file(s)${dropped}; the budget is ${opts.maxChars.toLocaleString('en-GB')}.\n` +
      `Largest files:\n${biggest}\n` +
      `Nothing was reviewed — lgtm no longer reviews the first part of a diff and calls it the whole.\n` +
      `Fix: --exclude '<glob>' for generated/fixture paths (or mark them linguist-generated in .gitattributes), ` +
      `split the change, or raise the budget with --max-diff-chars <n> / LGTM_MAX_DIFF_CHARS.`,
      coverage,
    );
  }
  return { diff: text, files: kept.map((s) => s.path), coverage };
}

const NOT_READ_TEXT: Record<AttributesNotRead, string> = {
  'other-repo': '--repo names a repository this checkout is not',
  'no-base': "the base branch is not in this checkout (fetch it to let the base's .gitattributes skip generated files)",
  'git-too-old': 'this git has no `check-attr --source` (needs git 2.40+; `git --version`), so generated files are not skipped — use --exclude',
  'check-attr-failed': 'git check-attr could not be run',
};

const skipText = (s: SkippedPath) => (s.kind === 'exclude' ? `--exclude ${s.glob}` : s.kind);

/** Human lines for the review header. */
export function formatCoverage(c: DiffCoverage): string[] {
  const lines = [`Coverage: ${c.filesReviewed}/${c.filesInDiff} file(s) reviewed whole, ${c.diffChars.toLocaleString('en-GB')} chars (budget ${c.budgetChars.toLocaleString('en-GB')})`];
  for (const s of c.skipped) lines.push(`  ⊘ skipped ${s.path} (${skipText(s)}, ${k(s.chars)} chars)`);
  if (!c.attributes.read && c.attributes.notReadBecause) lines.push(`  .gitattributes not consulted: ${NOT_READ_TEXT[c.attributes.notReadBecause]}`);
  return lines;
}

/** The paths a run did NOT read. Anything judged by its absence from the review must ask this first. */
export function notShown(c: DiffCoverage): Set<string> {
  return new Set(c.skipped.map((s) => s.path));
}

/**
 * Split items (review comments, earlier findings) into those the run can judge and those on
 * files it never read. "Not in the diff" is exactly what reads as resolved or fixed, so the
 * held-back half must be left alone — never resolved, never disposed.
 */
export function partitionByCoverage<T>(items: T[], c: DiffCoverage, pathOf: (item: T) => string): { judged: T[]; heldBack: T[] } {
  const skipped = notShown(c);
  const judged: T[] = [];
  const heldBack: T[] = [];
  for (const item of items) (skipped.has(pathOf(item)) ? heldBack : judged).push(item);
  return { judged, heldBack };
}
