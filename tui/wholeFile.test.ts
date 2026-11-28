/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isolateVcsConfig, run as exec } from '../testUtil.ts'
import { colorize, highlightHunk, langOf, load } from './highlight.ts'
import { parsePatch } from './patch.ts'
import { setTheme } from './theme.ts'

const home = await isolateVcsConfig()
const { open } = await import('./harness.ts')
const { blob, readContainedRegular, Upgrades } = await import('./wholeFile.ts')
const { Preview } = await import('./preview.ts')
const { Images } = await import('./images.ts')

let tmp: string
let n = 0
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'skepsis-tui-whole-'))
})
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

/** Generates ten filler lines so the changed line sits deep inside a multi-line construct. */
const filler = (line: (i: number) => string) =>
  Array.from({ length: 10 }, (_, i) => line(i)).join('\n')

/** Creates a git repo with `path` changed from `before` to `after`, opens its diff with hunk
 * highlighting, and wires up an Upgrades instance. */
async function opened(path: string, before: string, after: string) {
  const cwd = join(tmp, `repo-${n++}`)
  await exec('git', ['init', '-q', cwd], tmp)
  await writeFile(join(cwd, path), before)
  await exec('git', ['add', '.'], cwd)
  await exec('git', ['commit', '-qm', 'init'], cwd)
  await writeFile(join(cwd, path), after)
  const { stdout: patch } = await exec('git', ['diff'], cwd)
  const run = await open(patch, { width: 120, height: 40 })
  const v = run.app.view
  await load([langOf(path)])
  const upgrades = new Upgrades(v, cwd, () => run.redraws++, undefined, true)
  // Highlight hunks before drawing, matching the pager.
  v.highlight = (h) => {
    upgrades.now(v.patch.hunks[h]!.file)
    highlightHunk(v.patch, v.patch.hunks[h]!)
  }
  /** Returns the foreground color of the first character of `word` on the rendered row containing
   * `line`. */
  const color = (line: string, word: string) => {
    const grid = run.app.draw()
    const y = grid.lines().findIndex((l) => l.includes(line))
    expect(y).toBeGreaterThanOrEqual(0)
    return grid.fg[y * grid.width + grid.text(y).indexOf(line) + line.indexOf(word)]
  }
  return { run, cwd, upgrades, color }
}

/** Returns the foreground color `lang` assigns to the first character of `word` in `text`. */
async function colorIn(text: string, lang: string, word: string) {
  await load([langOf(`x.${lang}`)])
  const spans = colorize(text, lang)![0]!
  const at = text.indexOf(word)
  for (let i = 0; i < spans.length; i += 3) if (spans[i]! > at) return spans[i + 1]
  return undefined
}

const cases: {
  name: string
  path: string
  before: string
  after: string
  /** Hunk line, target word, and a standalone `[snippet, lang, word]` giving its expected color. */
  line: string
  word: string
  right: [string, string, string]
}[] = [
  {
    name: 'a TypeScript block comment',
    path: 'a.ts',
    before: `/*\n${filler((i) => ` * the comment says ${i}`)}\n * old words\n */\nconst x = 1\n`,
    after: `/*\n${filler((i) => ` * the comment says ${i}`)}\n * new words\n */\nconst x = 1\n`,
    line: 'the comment says 9',
    word: 'comment',
    right: ['/* the comment */', 'ts', 'comment'],
  },
  {
    name: 'a Rust block comment',
    path: 'a.rs',
    before: `fn a() {}\n/*\n${filler((i) => `   the comment says ${i}`)}\n   old words\n*/\nfn b() {}\n`,
    after: `fn a() {}\n/*\n${filler((i) => `   the comment says ${i}`)}\n   new words\n*/\nfn b() {}\n`,
    line: 'the comment says 9',
    word: 'comment',
    right: ['/* the comment */', 'rs', 'comment'],
  },
  {
    name: 'a Python docstring',
    path: 'a.py',
    before: `def f():\n    """\n${filler((i) => `    The docstring says ${i}`)}\n    old words\n    """\n    return 1\n`,
    after: `def f():\n    """\n${filler((i) => `    The docstring says ${i}`)}\n    new words\n    """\n    return 1\n`,
    line: 'return 1',
    word: 'return',
    right: ['return 1', 'py', 'return'],
  },
  {
    name: 'a template literal',
    path: 'a.ts',
    before: `const css = \`\n${filler((i) => `  .a${i} { color: red }`)}\n  .old { }\n\`\n// after the string\n`,
    after: `const css = \`\n${filler((i) => `  .a${i} { color: red }`)}\n  .new { }\n\`\n// after the string\n`,
    line: '// after the string',
    word: 'after',
    right: ['// after the string', 'ts', 'after'],
  },
  {
    name: 'a Markdown code fence',
    path: 'a.md',
    before: `# Title\n\n\`\`\`sh\n${filler((i) => `echo ${i}`)}\necho old\n\`\`\`\n\n## How it works\n`,
    after: `# Title\n\n\`\`\`sh\n${filler((i) => `echo ${i}`)}\necho new\n\`\`\`\n\n## How it works\n`,
    line: '## How it works',
    word: 'How',
    right: ['## How it works', 'md', 'How'],
  },
  {
    name: 'JSX',
    path: 'a.tsx',
    before:
      'export const A = () => (\n  <div>\n    <span>\n      one\n    </span>\n    <b>two</b>\n    <i>three</i>\n    <p>old</p>\n  </div>\n)\n',
    after:
      'export const A = () => (\n  <div>\n    <span>\n      one\n    </span>\n    <b>two</b>\n    <i>three</i>\n    <p>new</p>\n  </div>\n)\n',
    line: '</span>',
    word: 'span',
    right: ['const a = <div></span>', 'tsx', 'span'],
  },
]

for (const c of cases)
  it(`colors a hunk that starts inside ${c.name} as the whole file reads`, async () => {
    const { color, upgrades } = await opened(c.path, c.before, c.after)
    const right = await colorIn(...c.right)
    expect(color(c.line, c.word)).not.toBe(right)
    await upgrades.kick()
    expect(color(c.line, c.word)).toBe(right)
  })

it('colors the removed side from the old contents', async () => {
  // The removed line is inside the comment in the old file only.
  const { color, upgrades } = await opened(
    'a.ts',
    `/*\n${filler((i) => ` * the comment says ${i}`)}\nconst removed = 1\n */\n`,
    `/*\n${filler((i) => ` * the comment says ${i}`)}\n */\n`,
  )
  const comment = await colorIn('/* removed */', 'ts', 'removed')
  expect(color('const removed', 'removed')).not.toBe(comment)
  await upgrades.kick()
  expect(color('const removed', 'removed')).toBe(comment)
})

it('keeps the hunk colors where the file on disk is not what the patch shows', async () => {
  const c = cases[0]!
  const { color, upgrades, cwd } = await opened(c.path, c.before, c.after)
  const before = color(' * new words', 'new')
  expect(before).not.toBe(await colorIn(...c.right))
  // The new side is read from disk, where git has no blob for it.
  await writeFile(join(cwd, c.path), c.after.replace('new words', 'newer words'))
  await upgrades.kick()
  expect(color(' * new words', 'new')).toBe(before)
})

it('draws nothing again when whole files change no colors', async () => {
  const { run, upgrades, color } = await opened(
    'a.ts',
    'const a = 1\nconst b = 2\n',
    'const a = 1\nconst b = 3\n',
  )
  const before = color('const b = 3', 'const')
  await upgrades.kick()
  expect(color('const b = 3', 'const')).toBe(before)
  expect(run.redraws).toBe(0)
})

it('waits for a folded file to be opened, and colors a new patch from the same file', async () => {
  const c = cases[0]!
  const { run, color, upgrades, cwd } = await opened(c.path, c.before, c.after)
  const right = await colorIn(...c.right)
  const v = run.app.view
  v.screen.foldedFiles[0] = true
  await upgrades.kick()
  v.screen.foldedFiles[0] = false
  expect(color(c.line, c.word)).not.toBe(right)
  await upgrades.kick()
  expect(color(c.line, c.word)).toBe(right)
  // Refreshing with the same patch reuses cached whole-file colors from the first frame.
  const { stdout } = await exec('git', ['diff'], cwd)
  run.app.update(parsePatch(stdout, 4))
  expect(color(c.line, c.word)).toBe(right)
  // After editing the file on disk, the new patch re-highlights from the updated contents.
  await writeFile(join(cwd, c.path), c.after.replace('new words', 'newer words'))
  run.app.update(parsePatch((await exec('git', ['diff'], cwd)).stdout, 4))
  await upgrades.kick()
  expect(color(c.line, c.word)).toBe(right)
})

/** Builds a minimal patch for a Markdown file with new content `s`. */
const md = (path: string, s: string) =>
  `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+${s}\n`

it('colors a hunk from the whole file again in the other theme, as soon as it is drawn', async () => {
  const c = cases[0]!
  const { color, upgrades } = await opened(c.path, c.before, c.after)
  await upgrades.kick()
  const dark = await colorIn(...c.right)
  expect(color(c.line, c.word)).toBe(dark)
  setTheme('light')
  try {
    const light = await colorIn(...c.right)
    expect(light).not.toBe(dark)
    // Re-highlights directly from the cached file without falling back to hunk-only colors.
    expect(color(c.line, c.word)).toBe(light)
  } finally {
    setTheme('dark')
  }
})

describe('the Markdown preview', () => {
  /** Creates a git repo with doc.md committed as `before` then `after`, and overwritten with
   * `disk`. */
  async function repo(before: string, after: string, disk: string) {
    const cwd = join(tmp, `repo-${n++}`)
    await exec('git', ['init', '-q', cwd], tmp)
    await writeFile(join(cwd, 'doc.md'), before)
    await exec('git', ['add', '.'], cwd)
    await exec('git', ['commit', '-qm', 'before'], cwd)
    await writeFile(join(cwd, 'doc.md'), after)
    await exec('git', ['commit', '-qam', 'after', '--allow-empty'], cwd)
    await writeFile(join(cwd, 'doc.md'), disk)
    return cwd
  }

  it("of a commit shows the commit's version, not the one on disk", async () => {
    const cwd = await repo(
      '# Doc\n',
      '# Doc\n\nThe reviewed version\n',
      '# Doc\n\nOn disk\n',
    )
    const { stdout } = await exec('git', ['diff', 'HEAD~', 'HEAD'], cwd)
    const p = new Preview(new Images(), cwd)
    await p.show(parsePatch(stdout), 0)
    expect(p.text).toContain('The reviewed version')
  })

  it('of a diff run in a subdirectory shows the file at the root, on disk', async () => {
    const cwd = await repo(
      '# Doc\n',
      '# Doc\n',
      '# Doc\n\nThe whole file, on disk.\n\nchanged\n',
    )
    const { stdout } = await exec('git', ['diff'], cwd)
    await mkdir(join(cwd, 'sub'))
    const p = new Preview(new Images(), join(cwd, 'sub'))
    await p.show(parsePatch(stdout), 0)
    expect(p.text).toContain('The whole file, on disk.')
    expect(p.dir).toBe(cwd)
  })

  it('of a file that is a FIFO shows the hunks rather than wait', async () => {
    const dir = join(tmp, `fifo-${n++}`)
    await exec('git', ['init', '-q', dir], tmp)
    await exec('mkfifo', [join(dir, 'x.md')], dir)
    const patch =
      'diff --git a/x.md b/x.md\nindex 1111111..2222222 100644\n--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-a\n+b\n'
    // Run in a child process with a timeout so a blocking FIFO read fails instead of hanging.
    const script = [
      `const { Preview } = await import(${JSON.stringify(new URL('preview.ts', import.meta.url).href)})`,
      `const { Images } = await import(${JSON.stringify(new URL('images.ts', import.meta.url).href)})`,
      `const { parsePatch } = await import(${JSON.stringify(new URL('patch.ts', import.meta.url).href)})`,
      'const p = new Preview(new Images())',
      `await p.show(parsePatch(${JSON.stringify(patch)}), 0)`,
      'console.log(p.text)',
    ].join('\n')
    await writeFile(join(dir, 'show.mjs'), script)
    const r = spawnSync(process.execPath, ['show.mjs'], {
      cwd: dir,
      timeout: 5000,
      encoding: 'utf8',
    })
    expect(r.stdout.trim(), r.stderr).toBe('b')
  })

  it('shows an image whose path is a directory as not found', () => {
    const p = new Preview(new Images(), tmp)
    p.text = '![a directory](.)'
    p.layOut(40, undefined, false)
    expect(p.lines.flatMap((l) => l.runs.map((r) => r.text)).join('')).toContain(
      'not found',
    )
  })

  it('shows the new diff after r, and lays out a file as long as the last', async () => {
    const p = new Preview(new Images(), tmp)
    const text = () => p.lines.flatMap((l) => l.runs.map((r) => r.text)).join('')
    await p.show(parsePatch(md('nope/x.md', 'before r')), 0)
    await p.show(parsePatch(md('nope/x.md', 'after r')), 0)
    expect(p.text).toContain('after r')
    const two = parsePatch(md('nope/one.md', 'file one') + md('nope/two.md', 'file two'))
    await p.show(two, 0)
    p.layOut(40, undefined, false)
    // Mirrors App.draw: trigger show() and call layOut() before it resolves.
    const shown = p.show(two, 1)
    p.layOut(40, undefined, false)
    await shown
    p.layOut(40, undefined, false)
    expect(text()).toContain('file two')
  })
})

it('confines and bounds readContainedRegular and git blob reads', async () => {
  const root = join(tmp, `confined-${n++}`)
  const outside = join(tmp, `outside-${n++}`)
  await mkdir(join(root, 'sub'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(root, 'ok.txt'), 'hello')
  await writeFile(join(root, 'big.txt'), 'x'.repeat(20))
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(join(outside, 'secret.txt'), join(root, 'link.txt'))
  await symlink(outside, join(root, 'sub', 'dirlink'))

  expect((await readContainedRegular(root, 'ok.txt', 10))?.toString()).toBe('hello')
  expect(await readContainedRegular(root, 'big.txt', 10)).toBeUndefined()
  expect(await readContainedRegular(root, '../outside/secret.txt', 100)).toBeUndefined()
  expect(await readContainedRegular(root, 'link.txt', 100)).toBeUndefined()
  expect(await readContainedRegular(root, 'sub/dirlink/secret.txt', 100)).toBeUndefined()

  await exec('git', ['init', '-q', root], tmp)
  await exec('git', ['add', 'ok.txt', 'big.txt'], root)
  const { stdout: okId } = await exec('git', ['hash-object', 'ok.txt'], root)
  const { stdout: bigId } = await exec('git', ['hash-object', 'big.txt'], root)
  expect((await blob(okId.trim(), root, 10))?.toString()).toBe('hello')
  expect(await blob(bigId.trim(), root, 10)).toBeUndefined()
})
