/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolateVcsConfig, run as exec } from '../testUtil.ts'
import { colorize, highlightHunk, langOf, load } from './highlight.ts'
import { parsePatch } from './patch.ts'
import { parseDisplayPatch, reviewLines } from './payload.ts'
import { setTheme } from './theme.ts'

const home = await isolateVcsConfig()
const { open } = await import('./harness.ts')
const { blob, readContainedRegular, Upgrades } = await import('./wholeFile.ts')
const { newPicture } = await import('./images.ts')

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

it('skips disk fallback for deleted or non-working-copy PNGs', async () => {
  const cwd = join(tmp, `img-${n++}`)
  await exec('git', ['init', '-q', cwd], tmp)
  // Minimal 1x1 PNG header bytes (length > 24 with PNG signature and IHDR dimensions).
  const png = Buffer.alloc(32)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  png.writeUInt32BE(1, 16)
  png.writeUInt32BE(1, 20)
  await writeFile(join(cwd, 'pic.png'), png)

  const deleted = parsePatch(
    [
      'diff --git a/pic.png b/pic.png',
      'deleted file mode 100644',
      'index 1111111..0000000',
      'Binary files a/pic.png and /dev/null differ',
      '',
    ].join('\n'),
  ).files[0]!
  expect(await newPicture(deleted, cwd, true)).toBeUndefined()

  const modified = parsePatch(
    [
      'diff --git a/pic.png b/pic.png',
      'index 1111111..2222222 100644',
      'Binary files a/pic.png and b/pic.png differ',
      '',
    ].join('\n'),
  ).files[0]!
  expect(await newPicture(modified, cwd, false)).toBeUndefined()
  expect((await newPicture(modified, cwd, true))?.px).toEqual([1, 1])
})

it('detects a script comment when the diff omits its shebang', async () => {
  const cwd = join(tmp, `script-${n++}`)
  await exec('git', ['init', '-q', cwd], tmp)
  const lines = ['#!/bin/sh', 'echo hi', '# <review>', '# check this', '# </review>']
  await writeFile(join(cwd, 'script'), lines.join('\n'))
  const { stdout } = await exec('git', ['hash-object', '-w', 'script'], cwd)
  const diff = (id: string) =>
    [
      'diff --git a/script b/script',
      `index 1111111..${id}`,
      '@@ -2,0 +3,3 @@',
      ...lines.slice(2).map((l) => '+' + l),
      '',
    ].join('\n')
  const working = await parseDisplayPatch(diff('2222222'), 4, cwd, true)
  expect(reviewLines(working, 0).size).toBe(3)
  await writeFile(join(cwd, 'script'), 'unrelated working copy')
  const historical = await parseDisplayPatch(diff(stdout.trim()), 4, cwd, false)
  expect(reviewLines(historical, 0).size).toBe(3)
})
