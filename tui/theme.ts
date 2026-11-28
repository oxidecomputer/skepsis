/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Theme palettes (0xRRGGBB) and style helpers: GitHub dark (as in ts/) and GitHub light (as the web
// UI's light mode has it in src/styles.css).
import type { ThemeMode } from '../shared/types.ts'
import type { Style } from './grid.ts'

export type ThemeName = 'dark' | 'light'

// The add, remove, and emphasis backgrounds are delta's defaults for a dark or a light terminal
// (https://github.com/dandavison/delta/blob/696fae0/src/color.rs#L156-L186).
const dark = {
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

// The page's tokens where it has one: --bg-code, --fg, --fg-bright, --fg-muted, --bg-panel,
// --bg-muted, --blue-text, --green-text, --red, and --amber.
const light: typeof dark = {
  bg: 0xffffff,
  fg: 0x20272f,
  addBg: 0xd0ffd0,
  addFg: 0x006519,
  addEmph: 0xa0efa0,
  delFg: 0xc22826,
  delBg: 0xffe0e0,
  delEmph: 0xffc0c0,
  fileBg: 0xeaedf2,
  fileFg: 0x0b1219,
  hunkFg: 0x0054bd,
  hunkBg: 0xf5f7f9,
  gutterFg: 0x58626c,
  cursor: 0x865900,
  selectBg: 0xddf4ff,
  textSelBg: 0xb6e3ff,
  matchBg: 0xf2cc60,
  matchFg: 0x0b1219,
  muted: 0x58626c,
  statusBg: 0xf5f7f9,
  statusFg: 0x58626c,
  error: 0xc22826,
  link: 0x0054bd,
  code: 0xc22826,
  quote: 0x58626c,
  heading: 0x0054bd,
}

/** Active color palette, mutated in place by setTheme so `colors.x` stays current. Derived styles
 * must be computed at draw time or keyed by `theme`. */
export const colors = { ...dark }
export let theme: ThemeName = 'dark'

export function setTheme(name: ThemeName) {
  theme = name
  Object.assign(colors, name === 'light' ? light : dark)
}

/** Resolves the active theme from the saved setting, falling back to the terminal background for
 * 'system' and then to 'dark'. */
export const themeFor = (setting: ThemeMode, terminal: ThemeName | undefined): ThemeName =>
  setting === 'system' ? (terminal ?? 'dark') : setting

/** Classifies an RGB background (0–255 components) as light when its luma exceeds 50%. */
export const themeOf = ([r = 0, g = 0, b = 0]: number[]): ThemeName =>
  0.299 * r + 0.587 * g + 0.114 * b > 127.5 ? 'light' : 'dark'

/** Dims and desaturates a color for modal backdrops (toward black in dark mode and toward white in
 * light mode) while keeping text readable in both. */
export function fade(c: number): number {
  if (c < 0) return c
  const [r, g, b] = [c >> 16, (c >> 8) & 255, c & 255]
  const gray = (r + g + b) / 3
  const [to, keep] = theme === 'light' ? [255, 0.57] : [0, 0.45]
  const mix = (v: number) => Math.round(to + (gray + (v - gray) * 0.3 - to) * keep)
  return (mix(r) << 16) | (mix(g) << 8) | mix(b)
}

export const style = (fg: number, bg = colors.bg, attr = 0): Style => ({ fg, bg, attr })

export const hex = (s: string) => parseInt(s.slice(1, 7), 16)
