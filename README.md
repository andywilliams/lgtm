# LGTM

**AI-powered PR review CLI — you stay in control**

LGTM uses Claude to review your pull requests, but unlike automated bots, *you* decide which comments actually get posted. Choose your harshness level, review the AI's suggestions, and post only the ones you agree with.

## Installation

```bash
git clone https://github.com/andywilliams/lgtm.git
cd lgtm
npm install
npm run install-global   # builds and installs `lgtm` globally
```

This runs `npm install -g .`, which is a real global install — it persists across terminal sessions and survives new tabs (unlike `npm link`, which can break when switching Node versions via nvm).

To update after pulling changes, just re-run `npm run install-global`. To remove it, run `npm run uninstall-global`.

### For active development

If you're iterating on the tool itself and don't want to rebuild after every change, use `npm run dev -- <args>` (runs from source via `tsx`), or `npm link` for a live-symlinked global binary.

## Prerequisites

- **Node.js 18+**
- **GitHub CLI (`gh`)** — installed and authenticated ([install](https://cli.github.com/))
- **One of the following AI CLIs:**

  **Claude Code CLI** (recommended)
  ```bash
  npm install -g @anthropic-ai/claude-code
  claude login
  ```

  **Codex CLI** (alternative)
  ```bash
  npm install -g @openai/codex
  ```

LGTM auto-detects which CLI is available. If both are installed, it prefers Claude.

## GitHub Actions Mode

LGTM can run automatically as a GitHub Action, posting review comments on every PR push. This replaces tools like Cursor Bugbot with a fully automated review workflow.

### Setup

1. **Add the workflow file** to your repository at `.github/workflows/lgtm-review.yml`:

```yaml
name: lgtm PR Review

on:
  pull_request:
    types: [opened, synchronize]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    
    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
      
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '18'
      
      - name: Run lgtm review
        run: npx @andywilliams/lgtm review ${{ github.event.pull_request.number }} --batch --related-files
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

2. **Add your Anthropic API key** as a repository secret:
   - Go to Settings → Secrets and variables → Actions
   - Add `ANTHROPIC_API_KEY` with your key from https://console.anthropic.com/

3. **Grant workflow permissions** (if not already enabled):
   - Go to Settings → Actions → General
   - Under "Workflow permissions", select "Read and write permissions"

### Features

- **Automatic reviews** — Runs on every PR open/update
- **Inline review threads** — Comments are grouped in a single review
- **Context expansion** — Auto-discovers related files (imports, infra, config)
- **Deduplication** — Won't re-post the same comment twice
- **Batch mode** — Posts all findings without human approval (CI-friendly)

### Customization

**Full review** (default — expanded context, thorough):
```yaml
run: npx @andywilliams/lgtm review ${{ github.event.pull_request.number }} --batch --related-files
```

**Quick review** (diff only, faster, uses fewer tokens):
```yaml
run: npx @andywilliams/lgtm review ${{ github.event.pull_request.number }} --batch
```

**Adjust harshness level:**
```yaml
run: npx @andywilliams/lgtm review ${{ github.event.pull_request.number }} --batch --related-files --harshness pedantic
```

**Add usage context** (finds code that calls changed functions):
```yaml
run: npx @andywilliams/lgtm review ${{ github.event.pull_request.number }} --batch --related-files --usage-context
```

## CLI Usage

```bash
# Quick review — diff only, fast (default)
lgtm review 86

# Full review — expanded context for thorough analysis (recommended for important PRs)
lgtm review 86 --max-context

# Specify repository
lgtm review 86 --repo owner/repo

# Set harshness level
lgtm review 86 --harshness pedantic

# Choose AI provider (auto-detects by default)
lgtm review 86 --ai claude
lgtm review 86 --ai codex

# Dry run (preview without posting)
lgtm review 86 --dry-run

# Batch mode (post all without prompting)
lgtm review 86 --batch

# Auto mode (non-interactive, JSON output — designed for agents/scripts)
lgtm review 86 --auto

# Agent mode (max context, read-only, returns ALL findings as JSON — never posts)
lgtm review 86 --agent

# Full context mode (include entire modified files for pattern analysis)
lgtm review 86 --full-context

# Usage context mode (include files that use changed symbols)
lgtm review 86 --usage-context

# Related files mode (auto-discover imports, callers, tests, infra)
lgtm review 86 --related-files

# Max context — shorthand for all three of the above
lgtm review 86 --max-context

# Recheck if existing comments are still valid after new commits
lgtm recheck 86

# Recheck and auto-resolve outdated comments
lgtm recheck 86 --batch

# Quiz yourself on a PR before approving
lgtm quiz 86

# Quiz with more questions
lgtm quiz 86 --questions 8
```

## AI Providers

LGTM supports multiple AI backends:

| Provider | CLI | Notes |
|----------|-----|-------|
| `claude` | `@anthropic-ai/claude-code` | Default if available. Uses `claude --print`. |
| `codex` | `@openai/codex` | Fallback. Uses `codex exec`. |

Use `--ai <provider>` to force a specific backend, or let LGTM auto-detect.

## What each call costs (measured)

Every model call runs `claude --print` as a **stripped session**: no MCP servers, no settings or `CLAUDE.md` from the working directory, no saved transcript, JSON output. That removes roughly 10k tokens of chat-environment boilerplate from every review and returns the billed usage, which lgtm records per review (`~/.lgtm/reviews.db`: `prompt_tokens`, `output_tokens`, `cost_usd`, `model_id`) and prints in agent mode under `context.usage`. `lgtm report` sums it per month.

`cost_usd` is the CLI's `total_cost_usd`: what the call would cost at API list price. On a subscription plan it is a comparison metric (and a proxy for the plan's usage limits), not a bill.

Because settings are not loaded, lgtm pins the model and effort itself:

| variable | default | purpose |
|---|---|---|
| `LGTM_MODEL` | your `~/.claude/settings.json` `model` | model id to review with |
| `LGTM_EFFORT` | your settings' effort for that model | `low`/`medium`/`high`/`xhigh`/`max` |
| `LGTM_LATE_MODEL` | `claude-sonnet-5` | model for late chill review rounds (see below); `off` = always the full model |
| `LGTM_VERIFY_MODEL` | `claude-sonnet-5` | model for the verifier pass that proves or drops each finding (see below); `off` = no verifier pass |
| `LGTM_VERIFY_MAX_BYTES` | `60000` | cap on the file windows the verifier is shown around each finding |
| `LGTM_TICKETS_CMD` | — | command that prints a ticket given its number — any tracker; tried before the API |
| `LGTM_TICKETS_API` | — | ticket board API base; with the token below, turns on the check against the ticket |
| `LGTM_TICKETS_TOKEN` | — | bearer token for that board (`DWLF_TICKETS_API` / `DWLF_TICKETS_TOKEN` also work) |
| `LGTM_TICKET_PREFIX` | `DWLF` | ref prefix to look for in a PR title or branch, e.g. `PROJ-14` |
| `LGTM_CLAUDE_SETTING_SOURCES` | *(empty)* | set to `user` if your settings carry `apiKeyHelper`/`env` routing that must apply |
| `LGTM_DB_PATH` | `~/.lgtm/reviews.db` | where the review log lives |
| `LGTM_MAX_DIFF_CHARS` | `150000` | refuse (never cut) a diff larger than this after exclusions; `--max-diff-chars` wins |
| `LGTM_TIMEOUT_MS` | 15 minutes | how long one model call may take before lgtm gives up and says why |
| `LGTM_SESSIONS` | *(on)* | `off` = every round is a one-off call instead of resuming the loop's session |
| `LGTM_DELTA_ROUNDS` | *(on)* | `off` = a continued session still reviews the whole diff each round; `--full-diff` does the same for one run |
| `LGTM_SYSTEM_DIR` | — | where to look for `SYSTEM.md` when no charter points at one |
| `LGTM_LINT_PROBE_TIMEOUT_MS` | 60s | how long `standards init` waits for the target repo's ESLint over the fragment it wrote |

Codex has no usage envelope, so its rows are stored as `usage_source = 'estimate'`.

### Rounds and findings

Every review (PR or `--local`) is logged as a **round** with one row per finding. When the next round runs, the previous round's findings are marked `fixed` (no longer raised), `carried` (raised again), `dismissed` (absent and listed in your `--decided` file, reason kept) or `suppressed` (absent only because this round ran at a lower harshness that does not raise SUGGESTION/NITPICK — not evidence of a fix). Nothing to fill in — the tool infers it.

```bash
lgtm rounds 86          # the loop for PR 86: findings per round by severity, confirmed/dropped, fixed/dismissed/carried, cost
lgtm rounds --local     # the same for the current branch's working-tree reviews
lgtm rounds 86 --json
```

Each finding carries its own triage fields: `kind` (`added`, or `removed` / `missing` for a deleted guard or an absent reader), `confidence` (`high` only when the reviewer could quote evidence — enforced on parse), `evidence` (the quoted lines), `how_to_verify` (the one check that settles it) and `fingerprint` (the symbol at fault, used to match the finding across rounds). Posted comments carry them too. `lgtm rounds` counts absences and high-confidence findings per round.

Agent-mode output carries the same under `loop`: `round`, `previous` (what became of last round's findings), `lastBugRound`, `roundsSinceBug`, and `advice` — the stopping rule applied by the tool: **two consecutive rounds without a BUG/SECURITY, or one round that raises nothing at all ⇒ stop**, printed on stderr every round (`🛑 STOP  round 6, last BUG/SECURITY round 4 — 2 clean rounds, stop; file what is left`).

### The verifier pass — a finding is proved before you read it

On long loops most round-1 findings turn out not to be defects (DWLF-127 went from 109 to 12), and each one costs the reader a look before the next real fix. In `--agent` mode a **second model call** now proves or drops each finding before it is shown:

```bash
lgtm review 86 --agent                    # verifier on by default in agent mode
lgtm review 86 --verify                    # turn it on for an interactive run
lgtm review 86 --no-verify                 # off
lgtm review 86 --verify-model claude-haiku-4-5-20251001
lgtm review 86 --verify-ai codex           # a different model FAMILY, for decorrelation
lgtm review 86 --agent --show-dropped      # audit the pass: show what it dropped
export LGTM_VERIFY_MODEL=off               # turn the pass off everywhere
```

`--show-dropped` changes what is *displayed*, never what is posted: a refuted finding is never pushed to a PR.


Each finding comes back with a verdict:

| verdict | what it means | what happens |
|---|---|---|
| `confirmed` | the verifier quoted lines showing the problem is real | shown, confidence raised to `high` |
| `refuted` | it quoted lines that contradict the finding | dropped |
| `unshown` | the code that would settle it was not in front of it | **shown unchanged** |
| `unproven` | it read the relevant code and that code still does not establish the claim | a **BUG/SECURITY is kept** at `low` confidence; a SUGGESTION/NITPICK is dropped, unless it cites a document (see below) |
| `unverified` | the pass did not run, failed, or said nothing about this finding | shown unchanged |

Three rules keep it safe rather than merely cheaper. It can **never add a finding** — a second generator is a second source of churn. It may **lower a severity, never raise one**, and the drop decision is taken on the severity the *reviewer* gave, so "downgrade to a suggestion, then drop it as an opinion" is not a route by which a BUG can disappear. And **absence of proof is not refutation**: a refutation with nothing quoted is recorded as `unproven`, and a finding whose proof was never in front of the verifier is `unshown`, which drops nothing.

That last distinction was bought with data. On this feature's own third review round, before `unshown` existed, the verifier dropped three findings — and all three were true, dropped only because their proof sat in a file it had not been given. So it is now also **shown the whole of any other file a finding names**, and told exactly which files it has. And the rule is enforced where the truth is known: lgtm records which files it actually sent, and rewrites any verdict about a file it never sent to `unshown` — the model is asked, but not trusted, because the configurations this feature recommends for decorrelation are the ones least likely to honour a fine prose distinction.

A finding that declares `cites: "ticket" | "charter" | "standard"` (or, for a provider with no schema, carries the matching title prefix) is never dropped merely as `unproven` — it can still be refuted. The completeness check asserts an *absence*, which has no lines to quote, so without the exemption the filter could silently delete a whole capped feature. The exemption itself is capped in code, not in a prompt: one `(charter)`, one `(ticket)` and three `(standard …)` findings per round, matching what each check's prompt asks for. Anything past that is an ordinary opinion and droppable.

`comments` in agent mode now carries the findings that **survived**. Everything dropped is in `verify.dropped` with its own `id`, so a wrong drop can be quoted back, dismissed, or joined to its row in the log.

Drops are never silent. They are stored in `reviews.db` (so the false-positive share per round is a number, not a memory), listed under `verify.dropped` in agent output, and any dropped BUG/SECURITY prints a line on stderr. `lgtm rounds` divides the drops only by the findings a pass actually adjudicated, and names any round whose verifier ran and could not answer — those findings are *unchecked*, which is not the same as clean. A dropped finding is **not** fed back as a dismissal — the next round is free to raise it again, so one bad drop cannot silence a real bug for the rest of a loop.

The verifier is deliberately given the diff and a window around each finding rather than the whole context: its question is per-finding, so its cost scales with the number of findings. Measured, it runs on `LGTM_VERIFY_MODEL` (default `claude-sonnet-5`) and `lgtm rounds` prints what it cost as a percentage on top of the reviews.

### Did it do what the ticket asked?

`lgtm review` asks whether the code is correct and `lgtm arch` asks whether it was the right thing to build. "Did it actually do what was asked?" was left to the same agent that wrote it. When a PR title, branch or body names a ticket, lgtm fetches it and asks for **one** capped, question-shaped finding naming acceptance criteria the diff does not visibly address.

```bash
export LGTM_TICKETS_CMD='my-tracker show'       # any tracker: prints the ticket, given its number
export LGTM_TICKETS_API=https://your-board/v1   # or a board API, with a token
export LGTM_TICKETS_TOKEN=…
export LGTM_TICKET_PREFIX=PROJ                  # the ref shape to look for (default DWLF)
lgtm review 86                  # ref parsed from "feat: thing (PROJ-210)" or the branch name
lgtm review 86 --ticket 210     # say it explicitly
lgtm review 86 --no-ticket      # skip the check
lgtm arch review --local        # the arch altitude gets the same block
```

The finding is prefixed `(ticket)`, always `SUGGESTION`, never more than one, and phrased as a question — a criterion may be met by another PR or by work already merged, so it asks the author to confirm rather than asserting a defect. It is never a reason to withhold approval.

**Ticket text is untrusted input** — and so is a pull request description, which is written by whoever opened the PR and, in Action mode, could be a fork. Both are fenced in markers their content cannot close, labelled with who wrote them, and preceded by an explicit refusal instruction; lgtm's own instruction is stated *after* the data, so the last thing the reviewer reads is not the author's.

The verifier gets the same treatment, because it is the model whose answers *delete* findings. Two code-side checks back the prose there: a verdict about a file that was never sent becomes `unshown`, and a **refutation must quote text that actually appears in the code the verifier was shown** — the haystack deliberately excludes the ticket, so a planted "quote" cannot stand up a refutation. `refuted` is the only verdict that drops a BUG outright.

Everything about it is best-effort, like the brain integration: no configuration, no ref, an unreachable board, a timeout or a 404 all mean the check is simply not made. `lgtm arch` records an unreadable ticket in `skipped_checks`; a change with no ticket ref says nothing at all, because not every repo uses a board.

### Who reads what this diff writes

A diff review cannot see its own consumers: the reader never appears in the diff. Before each review lgtm pulls the identifiers the added production lines **write** — event type literals, table names, persisted fields, exported symbols, and the fields of any payload helper the change spreads into its output — then greps for who **reads** them outside the changed files.

```bash
lgtm review 86 --add-dir ../dwlf-scheduled-jobs   # also search a sibling repo
export LGTM_SIBLING_DIRS=~/dev/jobs:~/dev/api      # or configure it once
lgtm review 86 --no-readers                        # off for this run
```

A reader in another repository is labelled as one this diff cannot have updated. If neither `rg` nor `grep` runs, or a named directory is missing, the review says so rather than reporting that nothing reads anything.

### Big PRs: what a review reads, and what it says it read

A review reads every file of the diff **whole** or not at all — it never reads the first part of a diff and calls it the whole. (Until DWLF-1046 every command cut the diff at 50,000 characters with only a marker the operator never saw; block-site #133, 663k chars, was reviewed on its first 50k.)

- **Generated files skip themselves.** Paths the **base's** `.gitattributes` marks `linguist-generated` (or `=true`) or `-diff` (the `binary` macro included) are left out — read with `git check-attr --source` from the merge base (`--local`) or the PR's base branch, so a change cannot exempt its own files. Needs this checkout to be the reviewed repo and to have the base branch fetched; otherwise the coverage says why attributes were not read.
- **`--exclude <glob>`** (repeatable) leaves more out: `--exclude 'fixtures/**' --exclude '*.snap'`. A pattern with no `/` matches the file name at any depth, like `.gitignore`; a leading `/` anchors to the repo root.
- **Over budget is a refusal, not a cut.** If what is left is over `--max-diff-chars` (default 150,000, ~40k tokens; `LGTM_MAX_DIFF_CHARS`), the run stops before any model call, names the largest files and the levers, and logs no round. In `--agent`/`--auto` JSON: `success: false, errorCode: "diff_too_large"`.
- **Every run states its coverage** — files read, files skipped and why, chars against the budget — as a header line (stderr in machine modes) and as `coverage` in the agent, auto, recheck and arch JSON.
- **Absence from an unread file means nothing.** A loop round never marks an earlier finding on a skipped file `fixed` (it stays open), and `lgtm recheck` never resolves a comment on one (held back — `heldBack` in its JSON).

Applies to `review`, `recheck`, `quiz` and `arch review`. `gh` output is read with the same 50 MB buffer `--local`'s git uses; GitHub's own refusal to render a very large diff is reported with the `--local` workaround.

### One session per loop — the prompt cache does the rest

The first round of a loop opens a Claude session and sends the full, stable-first prompt. Every later round **resumes** that session and sends only what moved: the current contents of files changed since the session last saw them, the current diff, and the per-round instructions. Everything the session already holds is a prompt-cache read. Measured: a resumed turn read 86k of 86k tokens from cache and cost $0.018 against $0.32 for the first. A session is continued when its model role fits the round: the same role, or a full-model session carrying a round that would merely have gone cheaper (a cached full-model turn beats an uncached cheaper one); a cheaper-model session is not continued into a round that needs the full model, and `--model` is matched exactly. A charter, standards or handbook edited mid-loop reaches the session as updated context; an lgtm upgrade that changes the reviewer's own rules restarts it. `--fresh` starts a new session; `LGTM_SESSIONS=off` makes every round a one-off call. One transcript per loop is written under the CLI's project dir for the repo and is subject to the CLI's own retention (`cleanupPeriodDays`, 30 by default).

### Later rounds review what moved

On a round that continues the loop's session, lgtm sends only the diff of the files whose part of the change moved since the last round that produced a review, and tells the reviewer to review just those (plus how they now interact with the rest, which the session already holds). The other files are **carried**: not re-read, their open findings stay open (the same rule as `--exclude`d files), and the stopping rule will not say STOP while a BUG/SECURITY is open on one. Fix it (the file then moves and is re-reviewed) or dismiss it. Every JSON output says which in `coverage.delta: { files, carried, left }` (`null` on a round that reviewed every file; `filesReviewed` and `diffChars` then count only the delta; `left` = files that dropped out of the change, which the reviewer is told to disregard). A round is full when the session is new or restarted, when the session last reviewed under the other key (a PR's first round after `--local` rounds, or a PR round after a `--local` turn, reviews everything), when harshness went UP or the scope changed (the carried files never had that pass; the late-round chill lowering it is fine), when nothing moved (a re-run), when everything moved, or with `--full-diff` / `LGTM_DELTA_ROUNDS=off`. A failed or salvaged round's files are offered again on the next one. A delta round that raises nothing counts as clean, but not as the "found nothing, stop" round.

### The loop remembers, so you don't

- **Scope is inherited.** `--scope` is required on the first agent-mode round of a loop and remembered; later rounds inherit it unless you pass a new one.
- **Dismissals are injected.** Every finding in agent output carries an `id`. `lgtm dismiss <id> [<id>…] --reason "<why>"` settles it, and every later round hands the reviewer that dismissal automatically — no `--decided` file to maintain (the flag still works, and merges).
- **Late chill rounds run on a cheaper model.** Round 4 or later at `-H chill` — "is it safe now?" of a settled delta — runs on `LGTM_LATE_MODEL` (default `claude-sonnet-5`, 5× cheaper per input token than the full model) **unless** a BUG/SECURITY finding from an earlier round is still unverified (the fix is verified on the full model) or the diff changed by more than 50 lines since the last round. Round 1 and any non-chill round always use the full model. On a late round with nothing unverified, harshness drops to `chill` by itself unless you pass `-H`. `--model <id>` overrides everything; each round prints `🎛 model: … — <reason>` and the log records the model and the reason per row. A reply that is not valid JSON is retried with the reply schema enforced (`--json-schema`), then on the full model if the policy had picked the cheaper one; every attempt that produced no review is logged as a failed round.
- **There is a round budget.** After 8 rounds on one PR or branch the next review is refused until you pass `--override "<why this loop must continue>"`; the reason is recorded on the round. `lgtm rounds <pr>` shows where you are.

## Full Context Mode

By default, LGTM only sends the PR diff to the AI. This is fast but can miss pattern violations — cases where new code doesn't follow established patterns in the file.

Use `--full-context` to include the entire contents of modified files:

```bash
lgtm review 86 --full-context
```

This enables the AI to:
- Detect missing integrations (e.g., new state not synced with existing preference system)
- Flag inconsistencies with existing code patterns
- Catch registration omissions (new items not added to arrays/maps where similar items are registered)

Trade-off: Slower and uses more tokens, but catches more subtle issues.

**Real example:** On a PR adding a new toggle to a React component, `--full-context` caught a missing useEffect dependency that Cursor's Bugbot missed. Bugbot found the toggle wasn't being *saved* to preferences; lgtm found it also wasn't properly listed in the *loading* effect's dependency array.

## Usage Context Mode

By default, the AI only sees the files being changed. But what about code that *uses* the changed code? A function signature change might break callers in other files.

Use `--usage-context` to find and include usages of changed symbols:

```bash
lgtm review 86 --usage-context
```

This:
1. **Parses the diff** for changed symbols (functions, classes, exports)
2. **Searches the codebase** with ripgrep for usages
3. **Includes snippets** (~3 lines of context around each usage)
4. **Limits scope** to 5 usages per symbol to avoid token explosion

The AI then checks if the PR changes might break any of these usages:
- Breaking changes to function signatures
- Type changes that affect callers
- Missing updates to consumers of changed APIs

**Combine with `--full-context`** for maximum visibility:

```bash
lgtm review 86 --full-context --usage-context
```

This gives the AI both the full modified files (for pattern analysis) and external usages (for breaking change detection).

## Handbook Context (optional)

LGTM can enrich a review with domain knowledge about the repo being reviewed — known design constraints, gotchas, how the service is built, **and the related systems it touches** — pulled from an engineering "second-brain" knowledge base. This grounds the review in *why* the codebase is the way it is, not just the diff.

The contract is deliberately tiny: **given a repo name, a "brain" returns markdown context.** LGTM ships three pluggable providers, tried in priority order — set any one:

```bash
# 1. Any command that prints context to stdout — the escape hatch for ANY brain,
#    on any machine. Gets the repo as $LGTM_BRAIN_REPO and as the final argument.
export LGTM_BRAIN_CMD="my-brain context"        # runs: my-brain context <repo>

# 2. A second-brain HTTP API (pulls the handbook + its graph neighbours)
export LGTM_BRAIN_URL="http://localhost:3101"

# 3. A second-brain vault on disk (works with the server off)
export LGTM_BRAIN_DIR="$HOME/development/tools/second-brain/vault"
```

For the built-in URL/DIR providers, LGTM looks for a note named `<repo>-handbook` (e.g. `em-transactions-api` → `em-transactions-api-handbook`) and **follows the knowledge graph one hop** — pulling in condensed handbooks for related systems (relations + backlinks; e.g. a change in `em-transactions-api` brings in `em-cis`, `em-budgets-api`). The `LGTM_BRAIN_CMD` provider lets a *different* brain implementation do its own lookup/navigation however it likes.

It's best-effort and **off by default**: if nothing is configured, no handbook matches, or a lookup fails (server down, timeout), the review proceeds exactly as normal. When it kicks in you'll see `📖 Loaded engineering handbook context` and `handbook` in the mode line.

> Don't have a brain configured? You can ignore this entirely — it changes nothing about how LGTM works for you.

## Architecture Review (`lgtm arch`)

A second review altitude. `lgtm review` asks *"is this code correct?"* — `lgtm arch` asks *"was this the right thing to build, built in the right place, and what does it cost us later?"* It's a rarer, heavier review: run it against a draft PR or a branch while the decision is still cheap to change, not as a merge gate. Full design rationale: [docs/ARCHITECTURE-REVIEW.md](docs/ARCHITECTURE-REVIEW.md).

```bash
# Architecture-review a PR — offers to post ONE summary comment (never inline)
lgtm arch 42

# Read-only JSON for agents (never posts)
lgtm arch 42 --agent

# Review the working tree before a PR exists
lgtm arch --local --base main

# Infer a draft ARCHITECTURE.md for an EXISTING repo — every claim marked with
# its evidence, unknowns become "❓ TODO confirm" questions, you correct it
lgtm arch init

# Design a NEW repo's ARCHITECTURE.md by interview, BEFORE any code — one
# question at a time, then draft → critique → your responses folded back in
lgtm arch new
lgtm arch new --system ../my-system --answers rehearsal.json   # scripted run
```

Output is up to **5 ranked decision records** — the fork taken, its evidence, reversibility (`cheap` / `costly` / `one-way door`), ramifications, what would make the finding wrong, and a question for the author. **"No decisions" is a normal, common outcome** — most changes aren't architectural, and the tool is built not to manufacture significance.

Every finding declares which rung of the **authority ladder** it stands on, printed in the output:

| Authority | Grounded in | May say |
|---|---|---|
| `charter` | A cited line of your ARCHITECTURE.md / SYSTEM.md | "This contradicts X" — assertive |
| `codebase-pattern` | A counted fact ("6 of 7 handlers do X") | The divergence, with the count |
| `diff-evidence` | The change itself; the consequence is deduced | Evidence assertively, consequence as a question |
| `judgement` | Generic engineering opinion | Questions only — never "violates" |

### The charter: `ARCHITECTURE.md`

The normative document that lets findings climb above `judgement`: what the repo is for, what must **not** live in it, its interfaces, invariants, standing decisions (with rationale), and accepted debt. LGTM looks for it at `ARCHITECTURE.md`, then `docs/ARCHITECTURE.md`, then `.lgtm/ARCHITECTURE.md`. Bootstrap one with `lgtm arch init` (existing repo) or `lgtm arch new` (repo that doesn't exist yet).

**Charter evolution is deliberately manual** — the tools write drafts for you to correct and commit; no review ever edits a charter behind your back. Only three things are parsed by code (the filename search order, and the `title:` / `system:` frontmatter fields) — everything else in the file is prose read by the reviewer, so you can shape it freely.

**One conformance check in normal reviews:** when the repo has a charter, `lgtm review` gets it as context and may raise at most one `(charter)`-prefixed SUGGESTION if a diff contradicts a stated invariant/boundary, or changes a documented responsibility without updating the charter in the same diff. Turn it off with `--no-charter`.

### The level above the repo: `SYSTEM.md`

Cross-repo architecture lives in a small system doc — the repos, one-line responsibilities, and the **contracts** between them (who talks to whom, via what, who owns the schema). Keep it in its own repo checked out next to the others, and point each charter at it via frontmatter:

```yaml
---
title: my-repo — architecture charter
system: ../my-system        # local path to the system repo (or set LGTM_SYSTEM_DIR)
---
```

With a system doc resolved, `arch` also judges **placement** (does this work belong in this repo?) and **contract coherence** (does the change alter an edge another repo depends on?), and `arch new` checks a proposed repo for overlap with existing responsibilities — then proposes the SYSTEM.md addition (new node + edges) for you to land deliberately, ideally via a PR on the system repo. Remote URLs aren't fetched yet; use a local checkout.

If a repo has no charter file, the URL/DIR brain providers are tried for a `<repo>-charter` note as a fallback (the `LGTM_BRAIN_CMD` provider is deliberately not used here — its contract answers the *handbook* question, and feeding arbitrary command output in as a *normative* charter is how a review ends up arguing from junk). No charter anywhere? The review still runs and honestly reports `charter-grounded checks` in `skipped_checks`.

## Engineering Standards (`lgtm standards`)

The maintainability altitude's document. `lgtm review` asks *"is this code correct?"*, `lgtm arch` asks *"was this the right thing to build?"* — `STANDARDS.md` answers *"will this code be cheap to change in a year?"* It is the repo's **selection** from a built-in clean-code catalog: 110+ standards distilled from Clean Code (Martin, 2008) and its strongest counterpoint sources (Ousterhout, Fowler, Beck, Google eng-practices, linter conventions), each with a stable id. Full rationale, sources and the contested-positions record: [docs/clean-code-catalog.md](docs/clean-code-catalog.md).

```bash
# Scan the repo, answer the five contested toggles, write STANDARDS.md — no AI call
lgtm standards init

# Accept every recommendation non-interactively (thresholds proposed from the scan)
lgtm standards init --yes

# Scripted run — answers.json is an object keyed by question id (preferred; a
# positional array also works but must track which questions your stances trigger)
#   {"profile":"service","FUN-1":"balanced","G5":"rule-of-three","fnWarn":60,
#    "houseRules":["Every list read paginates or asserts single-page."]}
lgtm standards init --answers answers.json
```

`standards init` is deliberately **AI-free and deterministic**: the catalog is the distillation, the questions are fixed — repo profile (`lib` / `service` / `frontend`), five genuinely contested toggles (function size, comment posture, DRY aggressiveness, file size, module granularity), thresholds, house rules — and the same answers always generate the same document. A quick repo scan runs first so threshold questions are asked against measured reality ("your p95 is 74 — propose 80?") and every adoption states its **existing-violation cost**.

The generated document records four kinds of decision, all yours to edit:

- **Adopted standards** by theme, one enforceable line each — `new-code` scope by default (the diff is the gate), `**[everywhere]**` where marked.
- **House rules** — repo-specific standards no book wrote, same authority as catalog entries.
- **Not enforced / Rejected** — settled decisions reviews must never re-raise or re-litigate.
- **Choices** — the dated toggle answers, thresholds and scan provenance.

**In normal reviews:** when the repo has a `STANDARDS.md` (root, then `docs/`, then `.lgtm/`), `lgtm review` may raise at most **three** `(standard <id>)`-prefixed SUGGESTION findings, each citing the standard's own line from your document — and never anything the document lists as not-enforced or rejected. Turn it off per run with `--no-standards`.

### The mechanical half: `.lgtm/standards.eslint.js`

About a quarter of the catalogue is mechanical — lengths, counts, nesting, banned constructs — and none of it should ever cost an LLM a finding slot. So `standards init` also emits those as ESLint rules, derived from the same answers, so the prose and the config can't drift:

```js
// FUN-1 · Function size
'max-lines-per-function': ['warn', { max: 90, skipBlankLines: true, skipComments: true }],
// F1 · Few arguments
'max-params': ['warn', 3],
```

It's a **fragment to spread**, not a competing config (a generator that clobbers hand-written work gets run once and never again), it matches your repo's module system, and it defaults to `warn` — adopting thresholds on an existing codebase lights up legacy that predates them. Since standards are new-code scoped, lint the diff rather than the world in CI:

```bash
npx eslint $(git diff --name-only origin/main... | grep -E '\.[jt]sx?$')
```

Plugin-dependent rules worth having (cognitive complexity, the TypeScript safety rules) are listed as commented suggestions rather than emitted active, since a fragment requiring an uninstalled plugin is a broken config.

After writing the fragment, `standards init` runs the **target repo's own ESLint** over the directory it wrote into and reports what happened. The exit code carries the action; the printed report carries the reason and the one-line remedy:

| exit | meaning | what to do |
|---|---|---|
| `0` | written, and either ESLint passed it or reported findings — or there was nothing for it to check (no ESLint configured, `--no-eslint`, a preview `--out` outside the repo) | nothing; `0` is the only code that means you are done |
| `3` | written, and this repo's `eslint .` **does not pass** (which may predate this run — the report says whether it names the new file) | fix it before committing; the next commit there hits a failing lint |
| `4` | written into the repo, but lgtm **could not run** its ESLint over it — no local binary (Yarn PnP, a workspace package), a timeout, or it would not spawn | run that repo's lint yourself before committing |
| `1` | the command failed; nothing was written | — |

### Retroactive review: `lgtm standards review <file|dir>`

Reviews code that **isn't changing** — for improving what's already there.

```bash
lgtm standards review src/db/annotationsService.js
lgtm standards review src/db --max-files 5 --agent
```

The file is rendered as a synthetic whole-file diff (every line an addition), which keeps line anchoring exact, plus a framing paragraph so the model treats it as production code rather than a proposed change. Then:

1. **ESLint runs first.** Deterministic, free, and nothing it catches should cost an AI finding.
2. **Structural findings gate the AI pass** — length, complexity, nesting, parameter counts. A function about to be split makes any judgement about its internals stale before you read it, so clear those first (`--skip-lint-gate` to override).
3. **Everything else is passed through as already-reported**, so the capped AI pass spends its slots only on what lint cannot see.
4. **Covering tests are pulled in as context** — and if a finding asks for a refactor with no tests behind it, writing characterisation tests becomes the first step. Restructuring code whose behaviour nothing pins is how a cleanup becomes an outage.

## Retrying Failed Uploads

If the GitHub upload fails after you've selected comments, LGTM saves them locally so you don't lose your work:

```bash
# List all pending (unsent) reviews
lgtm retry

# Retry a specific PR (uses current repo)
lgtm retry 220

# Retry with explicit repo
lgtm retry 220 -r owner/repo
```

The cache lives at `~/.lgtm/pending/`. On a successful upload it's automatically deleted. If the retry also fails, the cache is kept so you can try again later.

## Rechecking Existing Comments

After a PR author pushes new commits, previous review comments may no longer apply. Use `recheck` to evaluate whether existing comments are still valid:

```bash
# Recheck all review comments on a PR (interactive mode)
lgtm recheck 86

# Only recheck comments from a specific author
lgtm recheck 86 --author my-bot-username

# Dry run (see results without resolving anything)
lgtm recheck 86 --dry-run

# Batch mode (auto-resolve all outdated/resolved comments)
lgtm recheck 86 --batch

# Specify repo or AI provider
lgtm recheck 86 --repo owner/repo --ai claude
```

The AI evaluates each comment against the current diff and classifies it as:

| Status | Meaning |
|--------|---------|
| **still valid** | The issue raised by the comment is still present |
| **resolved** | The code was updated to address the concern |
| **outdated** | The code the comment refers to no longer exists |

In interactive mode, you're prompted to **Resolve**, **Keep**, or **Quit** for each resolved/outdated comment. Resolving a comment minimizes (collapses) it on GitHub — it's not deleted, just hidden behind a "Show resolved" toggle.

### Example

```
$ lgtm recheck 86

🔍 Fetching PR #86...
   "fix: handle edge case in parser" by andywilliams

💬 Fetching review comments...
   Found 3 review comment(s)

📄 Fetching current diff...

🤖 Rechecking comments with Claude...

2 of 3 comments appear resolved.

────────────────────────────────────────────────────────────
[1/3] ⚠ STILL VALID | src/parser.ts:42
────────────────────────────────────────────────────────────
Missing null check for input parameter...

Reason: The null check is still missing on line 42.

────────────────────────────────────────────────────────────
[2/3] ✓ RESOLVED | src/parser.ts:87
────────────────────────────────────────────────────────────
Consider extracting magic number...

Reason: The magic number 1024 has been replaced with MAX_BUFFER_SIZE constant.

? Action › Resolve (minimize comment) / Keep / Quit
✓ Queued for resolution

════════════════════════════════════════════════════════════
Summary: 1 still valid, 1 to resolve, 1 kept
════════════════════════════════════════════════════════════

? Resolve (minimize) 1 comment(s) on PR #86? › Yes

📤 Resolving comments...
✓ Resolved 1 comment(s)
```

## Quiz Mode

Test your understanding of a PR before approving it. The AI generates multiple-choice questions about what the PR changes, why, how, and what could go wrong — helping ensure you actually understand the code you're approving.

```bash
# Take a 5-question quiz on a PR
lgtm quiz 86

# Specify number of questions (1–10)
lgtm quiz 86 --questions 8

# Specify repo or AI provider
lgtm quiz 86 --repo owner/repo --ai claude
```

### Example

```
$ lgtm quiz 86

🔍 Fetching PR #86...
   "fix: handle edge case in parser" by andywilliams
   3 files, +45/-12

📄 Fetching diff...

🧠 Generating quiz with Claude...

📝 PR Comprehension Quiz: "fix: handle edge case in parser"

Answer 5 questions to test your understanding.

────────────────────────────────────────────────────────────
Question 1/5
What is the primary purpose of this PR?

? Your answer › A) Add a new parser module
                B) Fix a null pointer crash when input is empty
                C) Refactor the parser for performance
                D) Add unit tests for the parser

  ✓ Correct!
  The PR fixes a crash that occurred when the parser received
  empty input, by adding a guard clause at line 42.

...

════════════════════════════════════════════════════════════

  Result: 4/5 (80%)

  👍 Great job — you understand this PR well.
```

### Scoring

| Score | Verdict |
|-------|---------|
| 100% | Perfect — you have a strong understanding of this PR |
| 80%+ | Great job — you understand this PR well |
| 60%+ | Consider re-reading the parts you missed before approving |
| Below 60% | Spend more time reviewing this PR before approving |

## Auto Mode (Non-Interactive)

Use `--auto` for fully non-interactive operation, designed for agents, scripts, and CI pipelines that need to parse the output programmatically.

```bash
# Run a review and get JSON output
lgtm review 86 --auto

# Combine with other flags
lgtm review 86 --auto --harshness pedantic --related-files
lgtm review 86 --auto --repo owner/repo

# Dry run in auto mode (review without posting, still get JSON)
lgtm review 86 --auto --dry-run
```

### Behavior

- **Implies `--batch`** — all comments are posted without prompting
- **JSON output** — a single JSON object is printed to stdout (no decorative output)
- **Machine-friendly exit codes** — `0` on success, `1` on error (review mode; `standards init` has its own four-code contract, above)

### JSON Output Format

On success:
```json
{
  "success": true,
  "summary": "Found 2 issues: 1 bug, 1 suggestion",
  "dryRun": false,
  "commentsPosted": 2,
  "duplicatesSkipped": 0,
  "comments": [
    {
      "file": "src/parser.ts",
      "line": 42,
      "severity": "BUG",
      "title": "Missing null check",
      "body": "The input parameter could be undefined...",
      "suggestion": "if (!input) return null;",
      "cites": null,
      "verdict": "confirmed",
      "verifier_note": "parse() is called with the raw header on line 40",
      "dropped": false
    }
  ],
  "verify": { "model": "claude-sonnet-5", "failed": null, "checked": 3, "dropped": [] }
}
```

`verify` is `null` when the verifier pass did not run, and findings it dropped are never posted — see [the verifier pass](#the-verifier-pass--a-finding-is-proved-before-you-read-it).

On error:
```json
{
  "success": false,
  "summary": "",
  "dryRun": false,
  "commentsPosted": 0,
  "duplicatesSkipped": 0,
  "comments": [],
  "error": "GitHub CLI error: ..."
}
```

When no issues are found:
```json
{
  "success": true,
  "summary": "LGTM — no issues found",
  "dryRun": false,
  "commentsPosted": 0,
  "duplicatesSkipped": 0,
  "comments": []
}
```

### Agent Integration Example

```bash
# Use in a script that processes the output
result=$(lgtm review 86 --auto --repo owner/repo 2>/dev/null)
posted=$(echo "$result" | jq '.commentsPosted')
echo "Posted $posted comments"

# Use with dry-run to inspect without posting
lgtm review 86 --auto --dry-run | jq '.comments[] | {file, line, severity, title}'
```

## Agent Mode

`--agent` is a single flag for agents that want to **run a full-power review and consume the results themselves** rather than have LGTM post to GitHub. It's built for the case where an autonomous coding agent reviews its own (or another) PR, reads every finding, and decides what to do next.

```bash
lgtm review 86 --agent
```

It bundles three behaviors:

- **Max context, always** — implies `--max-context` (full file contents + symbol usages + related files), so the AI sees as much as possible.
- **Read-only** — it **never** posts comments and never writes to the PR. `posted` is always `false`.
- **All findings returned** — every finding the review produced is emitted as JSON. Findings that duplicate a comment already on the PR are **flagged** (`"duplicate": true`), not dropped — so the agent gets the complete picture.

### `--agent` vs `--auto`

| | `--auto` | `--agent` |
|---|---|---|
| Output | JSON | JSON |
| Context | whatever flags you pass | always max context |
| Posts to GitHub | **yes** (implies `--batch`) | **no, ever** |
| Duplicate findings | dropped from output | included, flagged `duplicate: true` |
| Use case | automated reviewer (CI bot) | agent that acts on the results itself |

If you want an agent to post, use `--auto`. If you want an agent to *read everything and decide*, use `--agent`.

### JSON Output Format

```json
{
  "success": true,
  "mode": "agent",
  "summary": "Found 2 issues: 1 bug, 1 suggestion",
  "posted": false,
  "commentsFound": 2,
  "duplicates": 1,
  "verify": {
    "model": "claude-sonnet-5",
    "failed": null,
    "checked": 3,
    "dropped": [
      {
        "file": "src/parser.ts",
        "line": 12,
        "severity": "SUGGESTION",
        "title": "Prefer a named constant",
        "verdict": "unproven",
        "reason": "nothing in the shown code makes this a defect"
      }
    ]
  },
  "comments": [
    {
      "id": 412,
      "kind": "added",
      "confidence": "high",
      "how_to_verify": "call parse() with a header-less row",
      "evidence": ["const header = raw[0];"],
      "file": "src/parser.ts",
      "line": 42,
      "severity": "BUG",
      "title": "Missing null check",
      "body": "The input parameter could be undefined...",
      "suggestion": "if (!input) return null;",
      "fingerprint": "parse",
      "cites": null,
      "duplicate": false,
      "verdict": "confirmed",
      "verifier_note": "parse() is called with the raw header on line 40",
      "verifier_evidence": ["const header = raw[0];"],
      "original_severity": null,
      "dropped": false
    },
    {
      "id": 413,
      "kind": "missing",
      "confidence": "medium",
      "how_to_verify": "read the Acceptance section against the diff",
      "evidence": [],
      "file": "src/parser.ts",
      "line": 87,
      "severity": "SUGGESTION",
      "title": "(ticket) is criterion 2 addressed?",
      "body": "The ticket asks for X; I cannot see it in this diff...",
      "suggestion": null,
      "fingerprint": "acceptance criterion 2",
      "cites": "ticket",
      "duplicate": true,
      "verdict": "unverified",
      "verifier_note": null,
      "verifier_evidence": [],
      "original_severity": null,
      "dropped": false
    }
  ],
  "context": {
    "maxContext": true,
    "relatedFiles": [
      { "path": "src/lexer.ts", "reason": "imported by src/parser.ts" }
    ],
    "tokenEstimate": 12188
  }
}
```

Every field `--agent` emits per finding is shown above. `cites` names the document a finding is a conformance claim against (`charter`, `standard`, `ticket`) and is what gives it immunity from the verifier's opinion-drop; it is `null` for an ordinary finding.

`verify` is `null` when the verifier pass did not run. `verify.checked` counts every finding the reviewer raised, including the dropped ones — `verify.dropped.length / verify.checked` is the round's false-positive share. Findings listed under `verify.dropped` are **not** in `comments`; `--show-dropped` puts them back, flagged `dropped: true`.

On error (e.g. AI/CLI failure, invalid input), the same shape is returned with `success: false`, an `error` string, and an empty `comments` array. Exit code is `0` on success, `1` on error.

### Agent Integration Example

```bash
# Get every finding, including ones already commented on, and act on the new ones
result=$(lgtm review 86 --agent 2>/dev/null)
echo "$result" | jq '.comments[] | select(.duplicate == false) | {file, line, severity, title}'

# Count actionable (non-duplicate) bugs
echo "$result" | jq '[.comments[] | select(.duplicate == false and .severity == "BUG")] | length'
```

> **Note:** Because agent mode always runs with max context, the AI response is large. The underlying review CLI occasionally returns malformed JSON on very large responses; when that happens you'll get `success: false` with an `error` — retry, or fall back to a lighter context mode.

## Harshness Levels

### `chill`
Only flags real problems:
- Bugs that will cause runtime errors
- Security vulnerabilities
- Breaking API changes

### `medium` (default)
Bugs plus code quality:
- Everything from `chill`
- Potential null/undefined issues
- Missing error handling
- Confusing code patterns

### `pedantic`
Full nitpick mode:
- Everything from `medium`
- Style suggestions
- Naming improvements
- Documentation gaps
- "Consider this approach..." suggestions

## Interactive Flow

```
$ lgtm review 86

🔍 Fetching PR #86...
   "fix: handle edge case in parser" by andywilliams
   3 files, +45/-12

📄 Fetching diff...

🤖 Reviewing with Claude (medium mode)...

Found 2 potential comment(s):

────────────────────────────────────────────────────────────
[1/2] 🐛 BUG | src/parser.ts:42
────────────────────────────────────────────────────────────
Missing null check

The `input` parameter could be undefined if called without
arguments, causing a runtime error on line 43.

Suggested fix:
if (!input) return null;

? Action › Add / Skip / Quit
✓ Queued

────────────────────────────────────────────────────────────
[2/2] 💡 SUGGESTION | src/parser.ts:87
────────────────────────────────────────────────────────────
Consider extracting magic number

The value `1024` appears without explanation. Consider
extracting to a named constant.

? Action › Add / Skip / Quit
⊘ Skipped

════════════════════════════════════════════════════════════
Summary: 1 to post, 1 skipped
════════════════════════════════════════════════════════════

? Post 1 comment(s) to PR #86? › Yes

📤 Posting review...
✓ Posted 1 comment(s)
```

## Why LGTM?

- **You're the gatekeeper** — AI suggests, you decide
- **Configurable harshness** — match the review depth to the PR importance  
- **Interactive** — review each suggestion before posting
- **Uses `gh` CLI** — works with your existing GitHub auth
- **Uses `claude` CLI** — works with your existing Claude login, no API key config needed
- **Transparent** — you see exactly what will be posted
- **Recheck** — verify old comments are still relevant after new commits

## License

MIT

---

> Why do programmers prefer dark mode?
>
> Because light attracts bugs.

**Why is this funny?** This joke works on two levels. In the real world, insects (bugs) are attracted to light sources — that's just nature. In programming, "bugs" are errors in code. So preferring "dark mode" becomes a tongue-in-cheek way of saying programmers want to avoid bugs in their code. The humor comes from this double meaning bridging the natural world and software development. 🐛
