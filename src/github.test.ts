import { describe, it } from "node:test";
import assert from "node:assert";
import { execSync } from "child_process";
import { friendlyGhError, GH_EXEC_OPTIONS, GH_MAX_BUFFER } from "./github.js";
import { MAX_FETCH_BYTES } from "./diffScope.js";

// Guards the translation of gh's raw "not a git repository" failure — which surfaced as a
// confusing "failed to run git" error — into an actionable "pass --repo / run inside the repo"
// message, without swallowing genuinely different gh errors (auth, PR-not-found, etc.).
describe("friendlyGhError", () => {
  const cmd = "gh pr view 3210 --json number,title";

  it("translates 'not a git repository' when no --repo was given", () => {
    const msg = friendlyGhError(
      "Command failed: gh pr view 3210\nfailed to run git: fatal: not a git repository (or any of the parent directories): .git",
      undefined,
      cmd
    );
    assert.match(msg, /Could not determine which repository/);
    assert.match(msg, /--repo owner\/repo/);
    assert.doesNotMatch(msg, /GitHub CLI error/); // not the raw wrapping
  });

  it("handles the 'no GitHub remote' phrasing too", () => {
    const msg = friendlyGhError(
      "none of the git remotes configured for this repository point to a known GitHub host",
      undefined,
      cmd
    );
    assert.match(msg, /Could not determine which repository/);
  });

  it("keeps the raw error when --repo WAS given (repo resolution isn't the problem)", () => {
    const msg = friendlyGhError("fatal: not a git repository", "EqualsGroup/em-transactions-api", cmd);
    assert.match(msg, /GitHub CLI error/);
    assert.match(msg, /Command: gh pr view 3210/);
  });

  it("falls through for unrelated gh errors (e.g. auth failures)", () => {
    const msg = friendlyGhError("HTTP 401: Bad credentials", undefined, cmd);
    assert.match(msg, /GitHub CLI error/);
    assert.match(msg, /Bad credentials/);
    assert.doesNotMatch(msg, /Could not determine which repository/);
  });
});

// block-site #134: a 7.6 MB fixture re-record made `gh pr diff` die with ENOBUFS, because
// gh ran with Node's default 1 MB stdout buffer while --local's git already had 50 MB.
describe("gh exec buffer", () => {
  it("holds an 8 MB diff — the size that used to die with ENOBUFS", () => {
    const out = execSync(`node -e "process.stdout.write('x'.repeat(8 * 1024 * 1024))"`, GH_EXEC_OPTIONS);
    assert.equal(out.length, 8 * 1024 * 1024);
  });

  it("is the shared fetch limit --local's git uses, so both modes fetch the same size of change", () => {
    assert.equal(GH_MAX_BUFFER, MAX_FETCH_BYTES);
    assert.equal(GH_EXEC_OPTIONS.maxBuffer, MAX_FETCH_BYTES);
  });
});

describe("friendlyGhError — size failures", () => {
  it("names the buffer instead of a bare ENOBUFS", () => {
    const msg = friendlyGhError("spawnSync /bin/sh ENOBUFS", "o/r", "gh pr diff 134 -R o/r");
    assert.match(msg, /exceeded lgtm's 50 MB buffer/);
    assert.match(msg, /Command: gh pr diff 134/);
  });

  it("points GitHub's own too-large refusal at --local", () => {
    const msg = friendlyGhError(
      "could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000).",
      "o/r",
      "gh pr diff 134 -R o/r"
    );
    assert.match(msg, /over GitHub's own size limit/);
    assert.match(msg, /--local/);
  });
});
