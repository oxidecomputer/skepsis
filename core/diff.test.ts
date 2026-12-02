/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePatchFiles } from '@pierre/diffs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DiffArgs } from '../shared/types.ts'
import {
  diffCommand,
  diffPaths,
  extractFileHashes,
  getDiff,
  normalizeJjRenames,
  normalizePatch,
} from './diff.ts'
import { isolateVcsConfig, requireJj, run } from '../testUtil.ts'

const base = { toWorkingCopy: true, files: [], endpoints: null }

const home = await isolateVcsConfig()
afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

// End-to-end guard: with git's mnemonic prefixes turned on in the repo config,
// the exact scenario that produced "invalid git diff header diff --git c/… w/…"
// and the CodeView duplicate-id crash, the diffCommand override must still
// yield standard a//b/ headers that the client parser and extractFileHashes
// both understand.
describe('git mnemonicPrefix override (integration)', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skepsis-diff-test-'))
    await run('git', ['init', '-q'], dir)
    // The setting that breaks skepsis without the override.
    await run('git', ['config', 'diff.mnemonicPrefix', 'true'], dir)
    await writeFile(join(dir, 'f.txt'), 'hello\n')
    await writeFile(join(dir, 'g.txt'), 'other\n')
    await run('git', ['add', '.'], dir)
    await run('git', ['commit', '-qm', 'init'], dir)
    await writeFile(join(dir, 'f.txt'), 'hello\nworld\n')
    await writeFile(join(dir, 'g.txt'), 'other\nmore\n')
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('produces a//b/ headers despite diff.mnemonicPrefix=true', async () => {
    const { args } = diffCommand({ vcs: 'git', args: ['HEAD'], ...base })
    // exec rejects on nonzero exit, so no explicit exit-code assertion needed
    const { stdout } = await run('git', args, dir)
    expect(stdout).toContain('diff --git a/f.txt b/f.txt')
    expect(stdout).toContain('--- a/f.txt')
    expect(stdout).toContain('+++ b/f.txt')
    // The mnemonic prefixes must be gone.
    expect(stdout).not.toContain('c/f.txt')
    expect(stdout).not.toContain('w/f.txt')
    expect(stdout).not.toContain('i/f.txt')
  })

  it('sanity: without the override, git emits the breaking c//w/ headers', async () => {
    const { stdout } = await run('git', ['diff', 'HEAD'], dir)
    expect(stdout).toContain('diff --git c/f.txt w/f.txt')
  })

  it('limits the diff to files passed after --', async () => {
    const { args } = diffCommand({ vcs: 'git', args: ['HEAD'], ...base, files: ['f.txt'] })
    const { stdout } = await run('git', args, dir)
    expect(stdout).toContain('diff --git a/f.txt b/f.txt')
    expect(stdout).not.toContain('g.txt')
  })
})

// Diff drivers from .gitattributes: an external command whose output has no
// git header and no trailing newline, as nbdiff's does, and a textconv.
describe('git diff drivers (integration)', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skepsis-diff-test-'))
    await run('git', ['init', '-q'], dir)
    await writeFile(join(dir, '.gitattributes'), '*.ext diff=ext\n*.tc diff=tc\n')
    await run(
      'git',
      ['config', 'diff.ext.command', 'printf "\\033[31mEXTERNAL\\033[0m"'],
      dir,
    )
    await run('git', ['config', 'diff.tc.textconv', 'tr a-z A-Z <'], dir)
    await run('git', ['config', 'color.diff', 'always'], dir)
    const names = ['a.ext', 'b.tc', 'c.txt']
    await Promise.all(names.map((f) => writeFile(join(dir, f), 'hello\n')))
    await run('git', ['add', '.'], dir)
    await run('git', ['commit', '-qm', 'init'], dir)
    await Promise.all(names.map((f) => writeFile(join(dir, f), 'hello\nworld\n')))
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('produces a plain patch of every file', async () => {
    const { args } = diffCommand({ vcs: 'git', args: ['HEAD'], ...base })
    const { stdout } = await run('git', args, dir)
    expect(stdout).not.toContain('EXTERNAL')
    expect(stdout).not.toContain('\x1b')
    expect(stdout).toContain('+world')
    expect(stdout).not.toContain('WORLD')
    const files = parsePatchFiles(stdout).flatMap((p) => p.files.map((f) => f.name))
    expect(files).toEqual(['a.ext', 'b.tc', 'c.txt'])
    expect(Object.keys(extractFileHashes(stdout)).toSorted()).toEqual([
      'a.ext',
      'b.tc',
      'c.txt',
    ])
  })

  it('sanity: without the flags, the drivers break the patch', async () => {
    const { stdout } = await run('git', ['diff', 'HEAD'], dir)
    expect(stdout).toContain('EXTERNAL\x1b[0m\x1b[1mdiff --git')
    expect(stdout).toContain('WORLD')
  })
})

// Same guard as above for jj: a user config of diff.git.show-path-prefix=false
// blanks the a//b/ prefixes entirely, breaking the same parsers.
describe('jj show-path-prefix override (integration)', () => {
  let tmp: string
  let repo: string

  beforeAll(async () => {
    await requireJj()
    tmp = await mkdtemp(join(tmpdir(), 'skepsis-jj-test-'))
    await run('jj', ['git', 'init', 'repo'], tmp)
    repo = join(tmp, 'repo')
    // The setting that breaks skepsis without the override.
    await run('jj', ['config', 'set', '--repo', 'diff.git.show-path-prefix', 'false'], repo)
    await writeFile(join(repo, 'f.txt'), 'hello\n')
    await writeFile(join(repo, 'g.txt'), 'other\n')
  })

  afterAll(async () => {
    // tmp is undefined if beforeAll bailed on the jj check
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  it('produces a//b/ headers despite show-path-prefix=false', async () => {
    const { cmd, args } = diffCommand({ vcs: 'jj', args: ['-r', '@'], ...base })
    const { stdout } = await run(cmd, args, repo)
    expect(stdout).toContain('diff --git a/f.txt b/f.txt')
    expect(stdout).toContain('+++ b/f.txt')
  })

  it('sanity: without the override, jj blanks the prefixes', async () => {
    const { stdout } = await run('jj', ['diff', '-r', '@', '--git'], repo)
    expect(stdout).toContain('diff --git f.txt f.txt')
  })

  it('limits the diff to files passed after --', async () => {
    const src: DiffArgs = { vcs: 'jj', args: ['-r', '@'], ...base, files: ['f.txt'] }
    const { cmd, args } = diffCommand(src)
    const { stdout } = await run(cmd, args, repo)
    expect(stdout).toContain('diff --git a/f.txt b/f.txt')
    expect(stdout).not.toContain('g.txt')
  })
})

// jj's analog of color.diff=always: ui.color=always colors piped output.
describe('jj color override (integration)', () => {
  let tmp: string
  let repo: string

  beforeAll(async () => {
    await requireJj()
    tmp = await mkdtemp(join(tmpdir(), 'skepsis-jj-color-test-'))
    await run('jj', ['git', 'init', 'repo'], tmp)
    repo = join(tmp, 'repo')
    await run('jj', ['config', 'set', '--repo', 'ui.color', 'always'], repo)
    await writeFile(join(repo, 'f.txt'), 'hello\n')
  })

  afterAll(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  it('produces an uncolored patch despite ui.color=always', async () => {
    const { cmd, args } = diffCommand({ vcs: 'jj', args: ['-r', '@'], ...base })
    const { stdout } = await run(cmd, args, repo)
    expect(stdout).not.toContain('\x1b')
    expect(parsePatchFiles(stdout).flatMap((p) => p.files.map((f) => f.name))).toEqual([
      'f.txt',
    ])
  })

  it('sanity: without the override, jj colors the headers', async () => {
    const { stdout } = await run('jj', ['diff', '-r', '@', '--git'], repo)
    expect(stdout).toContain('\x1b[1mdiff --git a/f.txt b/f.txt')
  })
})

// jj's git-format diff omits the "similarity index" line, and @pierre/diffs
// only treats a git diff block as a rename when it has one. Without it, a
// rename parses as a plain change to the new path and loses the old name.
describe('jj rename headers (integration)', () => {
  let tmp: string
  let repo: string

  beforeAll(async () => {
    await requireJj()
    tmp = await mkdtemp(join(tmpdir(), 'skepsis-jj-rename-test-'))
    await run('jj', ['git', 'init', 'repo'], tmp)
    repo = join(tmp, 'repo')
    await writeFile(join(repo, 'pure.txt'), 'same\n')
    await writeFile(join(repo, 'changed.txt'), 'a\nb\nc\nd\ne\n')
    await run('jj', ['commit', '-m', 'base'], repo)
    await rename(join(repo, 'pure.txt'), join(repo, 'pure2.txt'))
    await rename(join(repo, 'changed.txt'), join(repo, 'changed2.txt'))
    await writeFile(join(repo, 'changed2.txt'), 'a\nb\nC\nd\ne\n')
  })

  afterAll(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  async function parsedFiles() {
    const { cmd, args } = diffCommand({ vcs: 'jj', args: ['-r', '@'], ...base })
    const { stdout } = await run(cmd, args, repo)
    return parsePatchFiles(normalizeJjRenames(stdout)).flatMap((p) => p.files)
  }

  it('parses pure and changed renames with their old names', async () => {
    const files = await parsedFiles()
    expect(files.map((f) => [f.type, f.prevName, f.name])).toEqual([
      ['rename-changed', 'changed.txt', 'changed2.txt'],
      ['rename-pure', 'pure.txt', 'pure2.txt'],
    ])
  })

  // A pure rename has no index line to take a blob ID from, but still needs
  // a hash for viewed state to key on.
  it('gives pure renames a file hash', async () => {
    const { cmd, args } = diffCommand({ vcs: 'jj', args: ['-r', '@'], ...base })
    const { stdout } = await run(cmd, args, repo)
    const hashes = extractFileHashes(stdout)
    expect(Object.keys(hashes).toSorted()).toEqual(['changed2.txt', 'pure2.txt'])
    expect(hashes['pure2.txt']).toMatch(/^[0-9a-f]+$/)
  })

  it('sanity: without normalizing, renames parse as plain changes', async () => {
    const { cmd, args } = diffCommand({ vcs: 'jj', args: ['-r', '@'], ...base })
    const { stdout } = await run(cmd, args, repo)
    const files = parsePatchFiles(stdout).flatMap((p) => p.files)
    expect(files.map((f) => [f.type, f.prevName])).toEqual([
      ['change', undefined],
      ['change', undefined],
    ])
  })
})

// `jj interdiff --git` output for a commit whose description and f.txt both
// changed. The description block has no index line and no a//b/ prefixes on
// its ---/+++ lines.
const INTERDIFF = `diff --git a/JJ-COMMIT-DESCRIPTION b/JJ-COMMIT-DESCRIPTION
--- JJ-COMMIT-DESCRIPTION
+++ JJ-COMMIT-DESCRIPTION
@@ -1,1 +1,1 @@
-feature
+feature, reworded
diff --git a/f.txt b/f.txt
index 7be73ce3c1..a7bc997ebe 100644
--- a/f.txt
+++ b/f.txt
@@ -1,3 +1,4 @@ a
 a
 B
 c
+d
`

describe('interdiff file hashes', () => {
  it('parses the description block under the same name as its hash', () => {
    const files = parsePatchFiles(INTERDIFF).flatMap((p) => p.files)
    const hashes = extractFileHashes(INTERDIFF, true)
    expect(files.map((f) => f.name)).toEqual(Object.keys(hashes))
  })

  it('changes the description hash when the description does', () => {
    const before = extractFileHashes(INTERDIFF, true)
    const after = extractFileHashes(INTERDIFF.replace('reworded', 'reworded again'), true)
    expect(after['JJ-COMMIT-DESCRIPTION']).not.toBe(before['JJ-COMMIT-DESCRIPTION'])
  })

  it('hashes an added description', () => {
    const added = `diff --git a/JJ-COMMIT-DESCRIPTION b/JJ-COMMIT-DESCRIPTION
--- JJ-COMMIT-DESCRIPTION
+++ JJ-COMMIT-DESCRIPTION
@@ -0,0 +1,1 @@
+feature
`
    expect(extractFileHashes(added, true)['JJ-COMMIT-DESCRIPTION']).toMatch(
      /^[0-9a-f]{12}$/,
    )
    expect(parsePatchFiles(added).flatMap((p) => p.files.map((f) => f.name))).toEqual([
      'JJ-COMMIT-DESCRIPTION',
    ])
  })

  // Keyed on the new blob, marking f.txt viewed here would also mark it
  // viewed in the commit's own diff, where most of the change is unseen.
  it("doesn't key files on their new blob", () => {
    expect(extractFileHashes(INTERDIFF)['f.txt']).toBe('a7bc997ebe')
    expect(extractFileHashes(INTERDIFF, true)['f.txt']).not.toBe('a7bc997ebe')
  })
})

describe('diffPaths', () => {
  it('has each file and the old name of each rename', () => {
    const patch = [
      'diff --git a/old.ts b/new.ts',
      'similarity index 100%',
      'rename from old.ts',
      'rename to new.ts',
      'diff --git a/f.txt b/f.txt',
      'index 1111111..2222222 100644',
    ].join('\n')
    const fileHashes = extractFileHashes(patch)
    expect(diffPaths({ patch, fileHashes })).toEqual(new Set(['new.ts', 'f.txt', 'old.ts']))
  })
})

// Git quotes paths containing non-ASCII bytes, double quotes, or control
// characters. Paths can also contain " b/". The web UI keys viewed marks by the
// names @pierre/diffs produces, so extractFileHashes must match them.
describe('paths git quotes (integration)', () => {
  let dir: string
  let patch: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skepsis-diff-paths-'))
    await run('git', ['init', '-q'], dir)
    await mkdir(join(dir, 'x b'))
    const write = (names: string[], text: string) =>
      Promise.all(names.map((name) => writeFile(join(dir, name), text)))
    await write(['café.txt', 'x b/y.txt', 'say "hi".txt', 'olé.txt'], 'one\ntwo\nthree\n')
    await run('git', ['add', '.'], dir)
    await run('git', ['commit', '-qm', 'init'], dir)
    await write(['café.txt', 'x b/y.txt', 'say "hi".txt'], 'one\n2\nthree\n')
    await run('git', ['mv', 'olé.txt', 'naïve.txt'], dir)
    const { cmd, args } = diffCommand({ vcs: 'git', args: ['HEAD', '-M'], ...base })
    ;({ stdout: patch } = await run(cmd, args, dir))
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('keys each file by the name @pierre/diffs gives it', () => {
    expect(patch).toContain('"b/caf\\303\\251.txt"')
    const names = parsePatchFiles(patch).flatMap((p) => p.files.map((f) => f.name))
    expect(names.toSorted()).toEqual(['café.txt', 'naïve.txt', 'say "hi".txt', 'x b/y.txt'])
    expect(Object.keys(extractFileHashes(patch)).toSorted()).toEqual(names.toSorted())
  })

  it("has a quoted rename's old name", () => {
    expect(diffPaths({ patch, fileHashes: extractFileHashes(patch) })).toContain('olé.txt')
  })
})

const fileTypes = (patch: string) =>
  parsePatchFiles(patch).flatMap((p) => p.files.map((f) => [f.type, f.name]))

/** A changed file and an added one, as git writes them with path prefixes `x` and `y` */
const prefixed = (x: string, y: string) =>
  [
    `diff --git ${x}src/f.txt ${y}src/f.txt`,
    'index 1111111..2222222 100644',
    `--- ${x}src/f.txt`,
    `+++ ${y}src/f.txt`,
    '@@ -1 +1 @@',
    '-a',
    '+b',
    `diff --git ${x}new.txt ${y}new.txt`,
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    `+++ ${y}new.txt`,
    '@@ -0,0 +1 @@',
    '+--- c/x',
    '',
  ].join('\n')

describe('normalizePatch', () => {
  it('gives plain diff -u output git headers', () => {
    const plain = [
      'diff -u old/f.md new/f.md',
      '--- old/f.md\t2026-12-02 15:55:50',
      '+++ new/f.md\t2026-12-02 15:56:10',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '+B',
      '--- /dev/null',
      '+++ b/added.md',
      '@@ -0,0 +1 @@',
      '+new',
      '--- a/gone.md',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-old',
      '',
    ].join('\n')
    expect(normalizePatch(plain)).toBe(
      [
        'diff --git a/old/f.md b/new/f.md',
        '--- a/old/f.md',
        '+++ b/new/f.md',
        '@@ -1,2 +1,2 @@',
        ' a',
        '-b',
        '+B',
        'diff --git a/added.md b/added.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/added.md',
        '@@ -0,0 +1 @@',
        '+new',
        'diff --git a/gone.md b/gone.md',
        'deleted file mode 100644',
        '--- a/gone.md',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-old',
        '',
      ].join('\n'),
    )
    expect(fileTypes(normalizePatch(plain))).toEqual([
      ['change', 'new/f.md'],
      ['new', 'added.md'],
      ['deleted', 'gone.md'],
    ])
  })

  it("doesn't take removed and added lines that look like headers for one", () => {
    const sql = ['--- f.sql', '+++ f.sql', '@@ -1 +1 @@', '--- old', '+++ new', ''].join(
      '\n',
    )
    expect(normalizePatch(sql).match(/^diff --git /gm)).toHaveLength(1)
  })

  it('keeps a directory named a or b', () => {
    const inA = '--- a/f.txt\n+++ a/f.txt\n@@ -1 +1 @@\n-x\n+y\n'
    expect(normalizePatch(inA)).toContain('diff --git a/a/f.txt b/a/f.txt\n')
  })

  it('converts CRLF line endings to LF when every line has them', () => {
    const plain = '--- /dev/null\n+++ b/f.txt\n@@ -0,0 +1 @@\n+new\n'
    expect(normalizePatch(plain.replaceAll('\n', '\r\n'))).toBe(normalizePatch(plain))
    // A CR in a patch with LF endings is part of a file's line.
    const crlfFile = 'diff --git a/f.txt b/f.txt\n@@ -1 +1 @@\n-a\r\n+b\r\n'
    expect(normalizePatch(crlfFile)).toBe(crlfFile)
  })

  it("leaves a merge's combined diff alone", () => {
    const merge = [
      'diff --cc f.txt',
      'index 1111111,2222222..3333333',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@@ -1,2 -1,2 +1,2 @@@',
      '--- old',
      '+++ new',
      '  same',
      '',
    ].join('\n')
    expect(normalizePatch(merge)).toBe(merge)
  })

  it("gives git's other prefixes, or none, a/ and b/", () => {
    const standard = prefixed('a/', 'b/')
    expect(normalizePatch(standard)).toBe(standard)
    expect(normalizePatch(prefixed('c/', 'w/'))).toBe(standard)
    expect(normalizePatch(prefixed('', ''))).toBe(standard)
    expect(Object.keys(extractFileHashes(normalizePatch(prefixed('i/', 'w/'))))).toEqual([
      'src/f.txt',
      'new.txt',
    ])
  })

  it('leaves git headers alone', () => {
    expect(normalizePatch(INTERDIFF)).toBe(INTERDIFF)
  })

  it('marks jj renames', () => {
    const renamed = 'diff --git a/a.txt b/b.txt\nrename from a.txt\nrename to b.txt\n'
    expect(fileTypes(normalizePatch(renamed))).toEqual([['rename-pure', 'b.txt']])
  })

  it('strips colors', () => {
    const colored =
      '\x1b[1mdiff --git a/f.txt b/f.txt\x1b[m\n@@ -1 +1 @@\n\x1b[31m-a\x1b[m\n'
    expect(normalizePatch(colored)).toBe('diff --git a/f.txt b/f.txt\n@@ -1 +1 @@\n-a\n')
  })

  it('refuses what has no files, unless it is blank', () => {
    expect(() => normalizePatch(' f.txt | 2 +-\n')).toThrow('Not a unified diff')
    expect(normalizePatch('\n')).toBe('\n')
  })
})

const patchSource = (text: string) => ({ vcs: null, label: 'p', read: () => text })
/** diff -u output with no blob IDs, changing f.txt's `a` to `line` */
const plainPatch = (line: string) => `--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+${line}\n`

describe('getDiff with a patch', () => {
  it('keys a file with an index line on its new blob', async () => {
    const { fileHashes } = await getDiff(patchSource(INTERDIFF), '/nowhere')
    expect(fileHashes['f.txt']).toBe('a7bc997ebe')
  })

  // With no blob ID, a file's hash covers its whole block.
  it('keys a file without one on its content', async () => {
    const [first, same, changed] = await Promise.all(
      ['b', 'b', 'c'].map(
        async (line) => (await getDiff(patchSource(plainPatch(line)), '/')).fileHashes,
      ),
    )
    expect(Object.keys(first!)).toEqual(['f.txt'])
    expect(same).toEqual(first)
    expect(changed!['f.txt']).not.toBe(first!['f.txt'])
  })

  it('reads the patch each time', async () => {
    let text = INTERDIFF
    const src = { vcs: null, label: 'p', read: async () => text }
    expect((await getDiff(src, '/')).patch).toBe(INTERDIFF)
    text = ''
    expect(await getDiff(src, '/')).toEqual({ patch: '', fileHashes: {} })
  })
})
