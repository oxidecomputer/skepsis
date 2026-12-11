/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Lists beside and over the diff: the files panel, the fuzzy file picker, and the help. Each holds
// its own state and renders into a Rect. App manages layout and focus.
import { BOLD, type Grid, type Rect } from './grid.ts'
import type { FileDiff, Patch } from './patch.ts'
import { TextArea } from './textarea.ts'
import { colors, style } from './theme.ts'

export function counts(patch: Patch, f: FileDiff): [number, number] {
  let add = 0
  let del = 0
  for (const h of f.hunks)
    for (const l of patch.hunks[h]!.lines)
      if (l.kind === 'add') add++
      else if (l.kind === 'del') del++
  return [add, del]
}

/** Scrollable list of files with a selected entry. Wheel scrolling moves the viewport
 * independently, while changing the selection scrolls it into view. */
export class FileList {
  patch: Patch
  /** File indices, in the order shown. */
  items: number[]
  selected = 0
  top = 0
  /** Viewport height in rows from the most recent draw. */
  height = 1

  constructor(patch: Patch, items = patch.files.map((_, i) => i)) {
    this.patch = patch
    this.items = items
  }

  get file(): number | undefined {
    return this.items[this.selected]
  }

  select(i: number) {
    const to = Math.max(0, Math.min(this.items.length - 1, i))
    if (to === this.selected) return
    this.selected = to
    if (to < this.top) this.top = to
    if (to >= this.top + this.height) this.top = to - this.height + 1
  }

  scroll(n: number) {
    this.top = Math.max(0, Math.min(this.items.length - this.height, this.top + n))
  }

  /** Returns the item index at viewport row `y`, or undefined if out of bounds. */
  at(y: number): number | undefined {
    const i = this.top + y
    return y >= 0 && i < this.items.length ? i : undefined
  }

  /** Draws each file as basename, +/- line counts, and dimmed directory path. */
  draw(grid: Grid, r: Rect, bg: number) {
    this.height = Math.max(1, r.h)
    this.scroll(0)
    for (let y = 0; y < r.h; y++) {
      const i = this.top + y
      const on = i === this.selected
      const line = on ? colors.selectBg : bg
      // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
      grid.fill({ x: r.x, y: r.y + y, w: r.w, h: 1 }, style(colors.fg, line))
      if (i >= this.items.length) continue
      const f = this.patch.files[this.items[i]!]
      const slash = f!.path.lastIndexOf('/')
      const end = r.x + r.w
      let x = grid.print(
        r.x + 1,
        r.y + y,
        f!.path.slice(slash + 1),
        style(on ? colors.cursor : colors.fg, line, on ? BOLD : 0),
        end,
      )
      const [add, del] = counts(this.patch, f!)
      x = grid.print(x + 1, r.y + y, `+${add}`, style(colors.addFg, line), end)
      x = grid.print(x + 1, r.y + y, `-${del}`, style(colors.delFg, line), end)
      grid.print(
        x + 1,
        r.y + y,
        f!.path.slice(0, slash + 1),
        style(colors.muted, line),
        end,
      )
    }
  }
}

/** Scores a case-insensitive subsequence match of `query` in `text`, favoring adjacent matches,
 * path/word boundaries, and shorter strings on ties. */
export function fuzzy(query: string, text: string): number | undefined {
  const t = text.toLowerCase()
  let score = 0
  let at = 0
  let last = -2
  for (const ch of query.toLowerCase()) {
    if (ch === ' ') continue
    const i = t.indexOf(ch, at)
    if (i < 0) return undefined
    score += (i === last + 1 ? 3 : 1) + (i === 0 || '/._- '.includes(t[i - 1]!) ? 2 : 0)
    last = i
    at = i + 1
  }
  return score - t.length / 1000
}

/** Fuzzy file picker modal ranking matching files by score. */
export class Picker {
  input = new TextArea()
  list: FileList

  constructor(patch: Patch) {
    this.list = new FileList(patch)
  }

  filter() {
    const q = this.input.value
    const files = this.list.patch.files
    this.list = new FileList(
      this.list.patch,
      files
        .map((f, i) => [q ? fuzzy(q, f.path) : 0, i] as const)
        .filter(([s]) => s !== undefined)
        .toSorted(([a], [b]) => b! - a!)
        .map(([, i]) => i),
    )
  }

  /** Handles a keypress. Returns `'pick'` or `'close'` when the picker finishes. */
  key(k: string): 'pick' | 'close' | undefined {
    if (k === 'esc') return 'close'
    if (k === 'enter') return 'pick'
    if (k === 'up' || k === 'ctrl-p') this.list.select(this.list.selected - 1)
    else if (k === 'down' || k === 'ctrl-n') this.list.select(this.list.selected + 1)
    else if (this.input.key(k, Infinity) === 'edited') this.filter()
  }

  rect(width: number, height: number): Rect {
    const w = Math.min(90, width - 4)
    // Keep at least 3 rows (borders plus input line) on very short terminals.
    const h = Math.min(
      height,
      Math.max(3, Math.min(this.list.patch.files.length + 4, height - 4, 24)),
    )
    return {
      x: Math.floor((width - w) / 2),
      y: Math.max(0, Math.min(height - h, Math.max(1, Math.floor((height - h) / 4)))),
      w,
      h,
    }
  }

  /** Returns the list's rectangle within the picker's rectangle `r`. */
  listRect(r: Rect): Rect {
    return { x: r.x + 1, y: r.y + 2, w: r.w - 2, h: r.h - 3 }
  }

  draw(grid: Grid, r: Rect) {
    grid.frame(
      r,
      style(colors.fg, colors.hunkBg),
      style(colors.hunkFg, colors.hunkBg),
      'Go to file',
      '⏎ go · ↑↓ move · esc close',
    )
    const q = this.input.value
    // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
    grid.fill({ x: r.x + 1, y: r.y + 1, w: r.w - 2, h: 1 }, style(colors.fg))
    const end = r.x + r.w - 2
    grid.print(
      r.x + 2,
      r.y + 1,
      q || 'type part of a path',
      style(q ? colors.fg : colors.muted),
      end,
    )
    const x = r.x + 2 + this.input.cursorAt(Infinity)[1]
    if (q && x < end) grid.cursor(x, r.y + 1, style(colors.bg, colors.fg))
    this.list.draw(grid, this.listRect(r), colors.hunkBg)
  }
}

export const keyHelp: [string, string][] = [
  ['j k, J K, n p', 'next/prev line, hunk, file'],
  ['d u, space pgup', 'half-page, full-page down or up'],
  ['gg G', 'top or bottom'],
  ['v, V', 'mark file, hunk viewed'],
  ['tab, e, E', 'fold hunk, file, all files'],
  ['s', 'toggle side-by-side'],
  ['b, ctrl-p', 'files panel, go to file'],
  ['/, n N, esc', 'search, next/prev match, clear'],
  ['c', 'comment on lines or selected text'],
  ['C', 'toggle raw <review> comment lines'],
  ['R', 'resolve <review> comment at cursor'],
  ['o', 'edit file at cursor line'],
  ['r', 'refresh diff'],
  ['x then j k, drag', 'select lines, drag text to copy'],
  ['y', 'copy selected or current line'],
  ['t', 'toggle light or dark theme'],
  ['?, q, Q', 'help, quit, quit keeping screen'],
]

export function helpRect(width: number, height: number): Rect {
  const keyW = Math.max(...keyHelp.map(([k]) => k.length))
  const doesW = Math.max(...keyHelp.map(([, d]) => d.length))
  const w = Math.min(width - 2, keyW + doesW + 7)
  const h = Math.min(height - 2, keyHelp.length + 2)
  return {
    x: Math.floor((width - w) / 2),
    y: Math.max(0, Math.floor((height - h) / 2)),
    w,
    h,
  }
}

export function drawHelp(grid: Grid, r: Rect) {
  grid.frame(
    r,
    style(colors.fg, colors.hunkBg),
    style(colors.hunkFg, colors.hunkBg),
    'Keys',
    'any key closes',
  )
  const keyW = Math.max(...keyHelp.map(([k]) => k.length))
  keyHelp.slice(0, r.h - 2).forEach(([k, d], i) => {
    const bg = i % 2 ? colors.fileBg : colors.hunkBg
    if (bg !== colors.hunkBg) {
      // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
      grid.fill({ x: r.x + 1, y: r.y + 1 + i, w: r.w - 2, h: 1 }, style(colors.fg, bg))
    }
    grid.print(r.x + 2, r.y + 1 + i, k, style(colors.cursor, bg), r.x + r.w - 1)
    grid.print(r.x + 5 + keyW, r.y + 1 + i, d, style(colors.fg, bg), r.x + r.w - 1)
  })
}
