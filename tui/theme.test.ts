/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { afterEach, expect, it } from 'vitest'
import type { Grid } from './grid.ts'
import { fixture, open } from './harness.ts'
import { highlightHunk, langOf, load } from './highlight.ts'
import { InputParser } from './input.ts'
import { parsePatch } from './patch.ts'
import { colors, setTheme, theme, themeFor, themeOf } from './theme.ts'

const basic = fixture('basic.patch')
const markdown = fixture('markdown.patch')

afterEach(() => setTheme('dark'))

it('reads the background color the terminal answers OSC 11 with', () => {
  const p = new InputParser()
  const bg = (s: string) => p.feed(s).map((e) => (e.type === 'reply' ? e.value : e))
  expect(bg('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')).toStrictEqual([[255, 255, 255]])
  expect(bg('\x1b]11;rgb:0d0d/1111/1717\x07')).toStrictEqual([[13, 17, 23]])
  expect(bg('\x1b]11;rgb:fa/f0/e6\x1b\\')).toStrictEqual([[250, 240, 230]])
  expect(bg('\x1b]11;rgba:f/8/0/ffff\x07')).toStrictEqual([[255, 136, 0]])
  // Reply split across reads, followed immediately by a keypress.
  expect(bg('\x1b]11;rgb:ff')).toStrictEqual([])
  expect(bg('ff/eeee/dd')).toStrictEqual([])
  expect(bg('dd\x1b')).toStrictEqual([])
  expect(bg('\\j')).toStrictEqual([[255, 238, 221], { type: 'key', name: 'j' }])
  // Ignore unrelated OSC replies.
  expect(bg('\x1b]10;rgb:ffff/ffff/ffff\x1b\\')).toStrictEqual([])
})

it('chooses the saved setting, then the terminal, then dark', () => {
  expect(themeFor('light', 'dark')).toBe('light')
  expect(themeFor('dark', 'light')).toBe('dark')
  expect(themeFor('system', 'light')).toBe('light')
  expect(themeFor('system', undefined)).toBe('dark')
  expect(themeOf([255, 255, 255])).toBe('light')
  expect(themeOf([0xfd, 0xf6, 0xe3])).toBe('light') // Solarized light
  expect(themeOf([0x0d, 0x11, 0x17])).toBe('dark')
  expect(themeOf([0x80, 0x80, 0x80])).toBe('light')
  expect(themeOf([0x7f, 0x7f, 0x7f])).toBe('dark')
})

/** Asserts every cell background belongs to `name`, except text cursors (which use `colors.fg`). */
function allOf(grid: Grid, name: 'light' | 'dark') {
  const wrong = [...grid.bg].filter(
    (c) => c !== colors.fg && themeOf([c >> 16, (c >> 8) & 255, c & 255]) !== name,
  )
  expect(wrong.map((c) => c.toString(16))).toStrictEqual([])
}

it('t switches the theme, draws everything in it, and saves it as the page would', async () => {
  const run = await open(basic, { send: true, height: 24, width: 100 })
  const grid = () => run.app.draw()
  allOf(grid(), 'dark')
  await run.type('t')
  expect(theme).toBe('light')
  expect(run.screen()).toContain('light theme')
  // Exercise the files panel, search matches, line selection, and comment box.
  await run.type('b<tab>/fn<enter>ggjjxjc')
  expect(run.screen()).toMatch(/New comment[^]*2 lines s/)
  allOf(grid(), 'light')
  // Exercise text selection and the dimmed backdrop under the help overlay.
  await run.type('<esc>')
  const y = grid()
    .lines()
    .findIndex((l) => l.includes('fn eleven'))
  const x = grid().lines()[y]!.indexOf('fn eleven')
  await run.type(`<press ${x} ${y}><drag ${x + 5} ${y + 1}>`)
  expect(run.app.selectedText()).toBe('fn eleven() {}\nfn twe')
  allOf(grid(), 'light')
  await run.type('?')
  allOf(grid(), 'light')
  // Without a detected terminal theme, system defaults to dark, so toggling back saves 'system'.
  await run.type('qt')
  expect(theme).toBe('dark')
  expect(run.themes).toStrictEqual(['light', 'system'])
  allOf(grid(), 'dark')
})

it('t from a light terminal saves dark, and back follows the terminal again', async () => {
  const run = await open(basic)
  run.app.terminalTheme = 'light'
  run.app.showTheme()
  allOf(run.app.draw(), 'light')
  await run.type('tt')
  expect(run.themes).toStrictEqual(['dark', 'system'])
  expect(theme).toBe('light')
})

it('lays the Markdown preview out again in the other theme', async () => {
  const run = await open(markdown, { width: 120, height: 30 })
  await run.type('m')
  allOf(run.app.draw(), 'dark')
  await run.type('<tab>t')
  allOf(run.app.draw(), 'light')
})

it('colors a hunk again in the other theme', async () => {
  const patch = parsePatch(basic)
  const h = patch.hunks[0]!
  await load([langOf('a.rs')])
  highlightHunk(patch, h)
  const dark = h.lines.map((l) => `${l.syntax}`)
  setTheme('light')
  highlightHunk(patch, h)
  const light = h.lines.map((l) => `${l.syntax}`)
  expect(light).not.toStrictEqual(dark)
  setTheme('dark')
  highlightHunk(patch, h)
  expect(h.lines.map((l) => `${l.syntax}`)).toStrictEqual(dark)
})
