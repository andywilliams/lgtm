import { describe, it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attributeSkips, DEFAULT_MAX_DIFF_CHARS, diffFailure, DiffTooLargeError, formatCoverage, globToRegExp,
  matchingExclude, notShown, partitionByCoverage, resolveMaxDiffChars, scopeDiff, splitDiff,
} from './diffScope.js';

const section = (path: string, body = '+x\n') =>
  `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n${body}`;

describe('splitDiff', () => {
  it('splits per file and names each by its new path', () => {
    const files = splitDiff(section('src/a.ts') + section('src/b.ts'));
    assert.deepStrictEqual(files.map((f) => f.path), ['src/a.ts', 'src/b.ts']);
    assert.ok(files[0].text.startsWith('diff --git a/src/a.ts'));
  });

  it('names a deleted file by its old path, a rename by its new one', () => {
    const deleted = 'diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    const renamed = 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n';
    assert.deepStrictEqual(splitDiff(deleted + renamed).map((f) => f.path), ['old.ts', 'b.ts']);
  });

  it('names a binary section (no ---/+++ lines) from its header, spaces included', () => {
    const bin = 'diff --git a/img/my logo.png b/img/my logo.png\nindex 1..2 100644\nBinary files a/img/my logo.png and b/img/my logo.png differ\n';
    assert.deepStrictEqual(splitDiff(bin).map((f) => f.path), ['img/my logo.png']);
  });

  it('never takes a removed `-- comment` line for the path of a deleted file', () => {
    const del = 'diff --git a/db/001.sql b/db/001.sql\ndeleted file mode 100644\n--- a/db/001.sql\n+++ /dev/null\n@@ -1,2 +0,0 @@\n--- create table\n-CREATE TABLE t (id int);\n';
    assert.deepStrictEqual(splitDiff(del).map((f) => f.path), ['db/001.sql']);
  });

  it("decodes git's quoted paths", () => {
    const q = 'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"\n--- "a/caf\\303\\251.ts"\n+++ "b/caf\\303\\251.ts"\n@@ -1 +1 @@\n+x\n';
    assert.deepStrictEqual(splitDiff(q).map((f) => f.path), ['café.ts']);
  });

  it('rejoining every section gives back the diff exactly', () => {
    const diff = section('a.ts') + section('b.ts');
    assert.strictEqual(splitDiff(diff).map((f) => f.text).join('\n'), diff);
  });
});

describe('globToRegExp / matchingExclude', () => {
  const m = (glob: string, path: string) => globToRegExp(glob).test(path);
  it('** crosses directories, * does not', () => {
    assert.ok(m('test/fixtures/**', 'test/fixtures/a/b.json'));
    assert.ok(!m('src/*.ts', 'src/deep/a.ts'));
    assert.ok(m('src/**/*.ts', 'src/a.ts'));
    assert.ok(m('src/**/*.ts', 'src/deep/er/a.ts'));
  });
  it('a slash-free pattern matches the name at any depth, like .gitignore', () => {
    assert.ok(m('*.snap', 'a/b/c.snap'));
    assert.ok(m('fixtures/', 'pkg/fixtures/x.json'));
  });
  it('a leading slash anchors to the repo root', () => {
    assert.ok(m('/fixtures/', 'fixtures/x.json'));
    assert.ok(!m('/fixtures/', 'pkg/fixtures/x.json'));
  });
  it('dots are literal', () => {
    assert.ok(!m('*.json', 'a.jsonx'));
    assert.ok(!m('a.ts', 'abts'));
  });
  it('reports which glob matched', () => {
    assert.strictEqual(matchingExclude('x/y.snap', ['*.json', '*.snap']), '*.snap');
    assert.strictEqual(matchingExclude('x/y.ts', ['*.json']), null);
  });
});

describe('scopeDiff', () => {
  const diff = section('src/a.ts') + section('fixtures/big.json', '+' + 'y'.repeat(5000) + '\n') + section('gen/api.ts');

  it('drops excluded and attribute-marked files whole and records why', () => {
    const r = scopeDiff(diff, { excludes: ['fixtures/**'], attributes: new Map([['gen/api.ts', 'linguist-generated']]), maxChars: 1000 });
    assert.deepStrictEqual(r.files, ['src/a.ts']);
    assert.ok(!r.diff.includes('big.json') && !r.diff.includes('gen/api.ts'));
    assert.deepStrictEqual(r.coverage.skipped.map((s) => [s.path, s.kind, s.glob]), [
      ['fixtures/big.json', 'exclude', 'fixtures/**'],
      ['gen/api.ts', 'linguist-generated', null],
    ]);
    assert.strictEqual(r.coverage.filesReviewed, 1);
    assert.strictEqual(r.coverage.filesInDiff, 3);
  });

  it('REFUSES an over-budget diff instead of cutting it, with a code and the coverage', () => {
    assert.throws(
      () => scopeDiff(diff, { excludes: [], attributes: new Map(), maxChars: 1000 }),
      (e: unknown) => {
        assert.ok(e instanceof DiffTooLargeError);
        assert.strictEqual(e.code, 'diff_too_large');
        assert.match(e.message, /Nothing was reviewed/);
        assert.match(e.message, /fixtures\/big\.json/); // names the largest file
        assert.match(e.message, /--exclude/);
        assert.strictEqual(e.coverage.budgetChars, 1000);
        return true;
      },
    );
  });

  it('never returns a diff with the old truncation marker, whatever the size', () => {
    const r = scopeDiff(diff, { excludes: [], attributes: new Map(), maxChars: 1_000_000 });
    assert.strictEqual(r.diff, diff);
    assert.ok(!r.diff.includes('(diff truncated)'));
  });

  it('says when .gitattributes was not consulted', () => {
    const r = scopeDiff(section('a.ts'), { excludes: [], attributes: null, attributesNotRead: 'other-repo', maxChars: 10_000 });
    assert.deepStrictEqual(r.coverage.attributes, { read: false, source: null, notReadBecause: 'other-repo' });
    assert.ok(formatCoverage(r.coverage).some((l) => l.includes('.gitattributes not consulted: --repo names')));
  });

  it('records which tree the attributes came from', () => {
    const r = scopeDiff(section('a.ts'), { excludes: [], attributes: new Map(), attributesSource: 'origin/main', maxChars: 10_000 });
    assert.deepStrictEqual(r.coverage.attributes, { read: true, source: 'origin/main', notReadBecause: null });
  });
});

describe('attributeSkips (real git)', () => {
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' });

  it("reads linguist-generated, -diff and the binary macro from the BASE tree's .gitattributes", () => {
    const dir = mkdtempSync(join(tmpdir(), 'lgtm-attr-'));
    try {
      git(dir, 'init', '-q');
      writeFileSync(join(dir, '.gitattributes'), [
        'gen/** linguist-generated',
        'api.ts linguist-generated=true',
        '*.lock -diff',
        '*.bin binary',
        'kept.ts -linguist-generated',
      ].join('\n') + '\n');
      git(dir, 'add', '.gitattributes');
      git(dir, 'commit', '-qm', 'base');
      const skips = attributeSkips(['gen/a.ts', 'src/api.ts', 'yarn.lock', 'x.bin', 'kept.ts', 'src/b.ts'], dir, 'HEAD');
      assert.ok(skips);
      assert.deepStrictEqual(Object.fromEntries(skips), {
        'gen/a.ts': 'linguist-generated',
        'src/api.ts': 'linguist-generated',
        'yarn.lock': '-diff',
        'x.bin': '-diff',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores attributes the change itself adds — a PR cannot mark its own files unreviewable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lgtm-attr-'));
    try {
      git(dir, 'init', '-q', '-b', 'base');
      writeFileSync(join(dir, 'README'), 'x\n');
      git(dir, 'add', 'README');
      git(dir, 'commit', '-qm', 'base');
      git(dir, 'checkout', '-qb', 'change');
      writeFileSync(join(dir, '.gitattributes'), 'src/** linguist-generated\n');
      git(dir, 'add', '.gitattributes');
      git(dir, 'commit', '-qm', 'sneaky');
      assert.deepStrictEqual(Object.fromEntries(attributeSkips(['src/x.ts'], dir, 'base')!), {});
      assert.deepStrictEqual(Object.fromEntries(attributeSkips(['src/x.ts'], dir, 'HEAD')!), { 'src/x.ts': 'linguist-generated' }, 'control: the change tree does mark it');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null (not "nothing marked") when git cannot be asked', () => {
    assert.strictEqual(attributeSkips(['a.ts'], join(tmpdir(), 'lgtm-no-such-dir-' + process.pid), 'HEAD'), null);
  });
});

describe('partitionByCoverage', () => {
  it('holds back items on skipped files so nothing judges them by their absence', () => {
    const r = scopeDiff(section('src/a.ts') + section('gen/b.ts'), { excludes: ['gen/**'], attributes: new Map(), maxChars: 10_000 });
    const comments = [{ file: 'src/a.ts', id: 1 }, { file: 'gen/b.ts', id: 2 }];
    const { judged, heldBack } = partitionByCoverage(comments, r.coverage, (c) => c.file);
    assert.deepStrictEqual(judged.map((c) => c.id), [1]);
    assert.deepStrictEqual(heldBack.map((c) => c.id), [2]);
    assert.deepStrictEqual([...notShown(r.coverage)], ['gen/b.ts']);
  });
});

describe('diffFailure', () => {
  it("carries lgtm's own refusal code and nothing else's", () => {
    let refusal: unknown;
    try { scopeDiff(section('a.ts', '+' + 'x'.repeat(200) + '\n'), { excludes: [], attributes: new Map(), maxChars: 10 }); } catch (e) { refusal = e; }
    assert.strictEqual(diffFailure(refusal).errorCode, 'diff_too_large');
    assert.ok(diffFailure(refusal).coverage);
    assert.deepStrictEqual(diffFailure(Object.assign(new Error('nope'), { code: 'ENOENT' })), {});
  });
});

describe('resolveMaxDiffChars', () => {
  it('flag beats env beats default', () => {
    assert.strictEqual(resolveMaxDiffChars(undefined, ''), DEFAULT_MAX_DIFF_CHARS);
    assert.strictEqual(resolveMaxDiffChars(undefined, '90000'), 90000);
    assert.strictEqual(resolveMaxDiffChars('300_000', '90000'), 300000);
  });
  it('rejects a bad value rather than falling back silently', () => {
    assert.throws(() => resolveMaxDiffChars('lots', ''), /--max-diff-chars must be a positive integer/);
    assert.throws(() => resolveMaxDiffChars(undefined, '0'), /LGTM_MAX_DIFF_CHARS/);
  });
});
