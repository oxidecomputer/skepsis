/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, it } from 'vitest'
import { printLayered } from './draw.ts'
import { BOLD, Grid, ITALIC } from './grid.ts'
import { colorize, highlightHunk, langOf, load } from './highlight.ts'
import { parsePatch } from './patch.ts'
import { colors, style } from './theme.ts'

/** Highlights `text` as an added line in `path`, draws it, and returns a lookup of each word's
 * color and attributes. */
async function drawn(path: string, text: string) {
  const patch = parsePatch(
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,1 @@\n+${text}\n`,
  )
  await load([langOf(path)])
  expect(highlightHunk(patch, patch.hunks[0]!)).toBe(true)
  const line = patch.hunks[0]!.lines[0]!
  const grid = new Grid(80, 1)
  printLayered(grid, 0, 0, 80, line.text, 0, line.text.length, style(colors.fg), line)
  /** The color and attributes of the first character of `word`. */
  return (word: string) => {
    const i = text.indexOf(word)
    return { fg: grid.fg[i], attr: grid.attr[i] }
  }
}

it('colors JSX in .tsx files and tsx fences, which plain TypeScript reads as operators', async () => {
  const jsx = 'const a = <span className="x">hi</span>'
  const [tsx, ts] = [await drawn('a.tsx', jsx), await drawn('a.ts', jsx)]
  expect(tsx('span').fg).not.toBe(colors.fg)
  expect(tsx('className').fg).not.toBe(ts('className').fg)
  expect(tsx('className').fg).not.toBe(tsx('span').fg)
  expect(colorize(jsx, 'tsx')).not.toEqual(colorize(jsx, 'ts'))
})

it('knows files by name, before their extension', async () => {
  expect(langOf('notes.txt')).toBeUndefined()
  expect(langOf('src/CMakeLists.txt')).toBe('cmake')
  expect(langOf('Cargo.lock')).toBe('toml')
  expect(langOf('yarn.lock')).toBeUndefined()
  expect(langOf('home/.zshrc')).toBe('zsh')
  expect(langOf('.bashrc')).toBe('bash')
  expect(langOf('Dockerfile')).toBe('dockerfile')
  expect(langOf('x/Makefile')).toBe('makefile')
  const lock = await drawn('Cargo.lock', 'name = "skepsis"')
  expect(lock('name').fg).not.toBe(lock('"skepsis"').fg)
})

it("draws the theme's bold and italic", async () => {
  const md = await drawn('README.md', 'Some **bold** and _slanted_ text')
  expect(md('Some').attr).toBe(0)
  expect(md('bold').attr! & BOLD).toBe(BOLD)
  expect(md('slanted').attr! & ITALIC).toBe(ITALIC)
})
