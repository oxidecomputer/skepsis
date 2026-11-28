/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Colors, as 0xRRGGBB numbers, and the styles built from them (GitHub dark, as in ts/).
import type { Style } from './grid.ts'

// The add, remove, and emphasis backgrounds are delta's defaults for a dark terminal.
export const colors = {
  bg: 0x0d1117,
  fg: 0xe6edf3,
  addBg: 0x002800,
  addFg: 0x3fb950,
  addEmph: 0x006000,
  delFg: 0xf85149,
  delBg: 0x3f0001,
  delEmph: 0x901011,
  fileBg: 0x1f2a3a,
  fileFg: 0xf0f6fc,
  hunkFg: 0x79c0ff,
  hunkBg: 0x131a24,
  gutterFg: 0x6e7681,
  cursor: 0xf2cc60,
  selectBg: 0x2a3550,
  textSelBg: 0x264f78,
  matchBg: 0x9e6a03,
  matchFg: 0xffffff,
  /** Secondary text, readable on every panel's background. */
  muted: 0x9ea7b3,
  statusBg: 0x161b22,
  statusFg: 0x9ea7b3,
  error: 0xff7b72,
  link: 0x58a6ff,
  code: 0xff7b72,
  quote: 0x8b949e,
  heading: 0x79c0ff,
}

export const style = (fg: number, bg = colors.bg, attr = 0): Style => ({ fg, bg, attr })
export const plain = style(colors.fg)

export const hex = (s: string) => parseInt(s.slice(1, 7), 16)
