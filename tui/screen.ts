/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Viewport state over diff rows: cursor, folded files and hunks, line selection, and scroll
// position as [row, lineOffset]. Folded sections are skipped by row-index stepping (after the Rust
// spike's screen.rs).
import { isStop, type Row } from './rows.ts'

/** Context lines kept visible below the cursor's row when it moves down (matching jjr). */
const CONTEXT = 2

/** Saved viewport position used to restore state if a search is canceled. */
export interface Place {
  cursor: number
  scroll: [number, number]
}

export class Screen {
  rows: Row[]
  /** Cached wrapped height in screen lines for each row (-1 until measured). */
  heights: Int32Array
  measure: (row: Row) => number
  /** Viewport height in lines, excluding the status row. */
  body: number
  cursor = 0
  /** Starting row of an active line selection, which spans from `anchor` to `cursor`. */
  anchor?: number
  /** Top visible row index and how many of its wrapped lines are scrolled off the top. */
  scroll: [number, number] = [0, 0]
  foldedFiles: boolean[]
  foldedHunks: boolean[]
  /** Inclusive [first, last] row indices for each file and hunk, starting at its header. */
  files: [number, number][] = []
  hunks: [number, number][] = []
  /** Optional row with extra lines rendered beneath it (such as a comment box). */
  extra?: { row: number; lines: number }

  constructor(
    rows: Row[],
    files: number,
    hunks: number,
    body: number,
    measure: (row: Row) => number,
  ) {
    this.rows = []
    this.heights = new Int32Array(0)
    this.measure = measure
    this.body = body
    this.foldedFiles = Array.from({ length: files }, () => false)
    this.foldedHunks = Array.from({ length: hunks }, () => false)
    this.setRows(rows)
  }

  /** Replaces `rows` with another layout of the same patch and resets cursor and scroll. */
  setRows(rows: Row[]) {
    this.rows = rows
    this.heights = new Int32Array(rows.length).fill(-1)
    rows.forEach((row, i) => {
      if (row.kind === 'file') this.files[row.file] = [i, i]
      else if (row.kind !== 'blank' && row.kind !== 'text') this.files[row.file]![1] = i
      if (row.kind === 'hunk') this.hunks[row.hunk] = [i, i]
      else if (row.hunk >= 0) this.hunks[row.hunk]![1] = i
    })
    this.anchor = undefined
    this.cursor = Math.max(0, rows.findIndex(isStop))
    this.scroll = [0, 0]
  }

  /** Updates viewport height, invalidates cached heights if width changed, and keeps the cursor at
   * the same screen line. */
  resize(body: number, widthChanged: boolean) {
    const line = this.lineOf(this.cursor) ?? 0
    this.body = body
    if (widthChanged) this.heights.fill(-1)
    this.placeAt(this.cursor, line)
  }

  textHeight(i: number): number {
    let h = this.heights[i]
    if (h! < 0) h = this.heights[i] = this.measure(this.rows[i]!)
    return h!
  }

  height(i: number): number {
    return this.textHeight(i) + (this.extra?.row === i ? this.extra.lines : 0)
  }

  hidden(i: number): boolean {
    const row = this.rows[i]!
    // Blank separators and standalone text (such as commit headers) sit outside file/hunk bodies
    // and are never hidden by folding.
    if (row.kind === 'blank' || row.kind === 'text') return false
    return (
      (this.foldedFiles[row.file]! && row.kind !== 'file') ||
      (row.hunk >= 0 && this.foldedHunks[row.hunk]! && row.kind !== 'hunk')
    )
  }

  isFolded(i: number): boolean {
    const row = this.rows[i]!
    return row.kind === 'file'
      ? this.foldedFiles[row.file]!
      : row.kind === 'hunk' && this.foldedHunks[row.hunk]!
  }

  /** Returns the next visible row after visible row `i`. */
  next(i: number): number | undefined {
    const row = this.rows[i]!
    const next = !this.isFolded(i)
      ? i + 1
      : row.kind === 'file'
        ? this.files[row.file]![1] + 1
        : this.hunks[row.hunk]![1] + 1
    return next < this.rows.length ? next : undefined
  }

  /** Returns the previous visible row before row `i`. */
  prev(i: number): number | undefined {
    return i > 0 ? this.shownFor(i - 1) : undefined
  }

  /** Returns `i` if visible, or the header row of the folded section hiding it. */
  shownFor(i: number): number {
    const row = this.rows[i]!
    if (!this.hidden(i)) return i
    return this.foldedFiles[row.file] ? this.files[row.file]![0] : this.hunks[row.hunk]![0]
  }

  /** Yields `[row, y]` for visible rows from the top of the viewport downward. */
  *onScreen(): Generator<[number, number]> {
    let [i, y] = [this.scroll[0], -this.scroll[1]] as [number | undefined, number]
    while (i !== undefined && y < this.body) {
      yield [i, y]
      y += this.height(i)
      i = this.next(i)
    }
  }

  /** Returns the starting screen line of row `i`, or undefined if it does not start on screen. */
  lineOf(i: number): number | undefined {
    for (const [row, y] of this.onScreen()) if (row === i) return y >= 0 ? y : undefined
    return undefined
  }

  /** Returns `[row, lineOffset]` at screen line `y`, or undefined if below the last row. */
  rowAt(y: number): [number, number] | undefined {
    for (const [row, top] of this.onScreen())
      if (y < top + this.height(row)) return y >= top ? [row, y - top] : undefined
    return undefined
  }

  /** Advances a scroll position downward by `count` screen lines, clamped to the last line. */
  advance(pos: [number, number], count: number): [number, number] {
    let [i, sub] = pos
    let n = count
    while (n > 0) {
      const left = this.height(i) - sub
      if (n < left) return [i, sub + n]
      const next = this.next(i)
      if (next === undefined) return [i, this.height(i) - 1]
      n -= left
      ;[i, sub] = [next, 0]
    }
    return [i, sub]
  }

  /** Moves a scroll position upward by `count` screen lines, clamped to the top. */
  retreat(pos: [number, number], count: number): [number, number] {
    let i = pos[0]
    const sub = pos[1]
    let n = count
    if (n <= sub) return [i, sub - n]
    n -= sub
    while (n > 0) {
      const prev = this.prev(i)
      if (prev === undefined) return [i, 0]
      const h = this.height(prev)
      if (n <= h) return [prev, h - n]
      n -= h
      i = prev
    }
    return [i, 0]
  }

  /** Clamps `scroll` to visible rows and prevents scrolling past the bottom. */
  clamp() {
    const top = this.shownFor(this.scroll[0])
    this.scroll = [top, Math.min(this.scroll[1], this.height(top) - 1)]
    const last = this.shownFor(this.rows.length - 1)
    const bottom = this.retreat([last, this.height(last) - 1], Math.max(0, this.body - 1))
    if (before(bottom, this.scroll)) this.scroll = bottom
  }

  /** Scrolls the minimum needed to keep the cursor row, any non-stop rows immediately below it, and
   * CONTEXT trailing lines in view. If the block is taller than the viewport, aligns to its top
   * unless `endWins` is true (used for comment boxes). */
  fit(endWins = false) {
    let last = this.cursor
    for (
      let n = this.next(last);
      n !== undefined && !isStop(this.rows[n]!);
      n = this.next(n)
    )
      last = n
    const below = Math.max(0, this.body - 1 - (endWins ? 0 : CONTEXT))
    const bottom = this.retreat([last, this.height(last) - 1], below)
    const top: [number, number] = [this.cursor, 0]
    let s = this.scroll
    if (endWins) s = later(earlier(s, top), bottom)
    else s = earlier(later(s, bottom), top)
    this.scroll = s
    this.clamp()
  }

  /** Scroll so row `i` starts at screen line `y`. */
  placeAt(i: number, y: number) {
    this.scroll = this.retreat([i, 0], Math.max(0, y))
    this.clamp()
  }

  /** Finds the next visible stop row from `from` in the given direction that matches `where`. */
  nextStop(
    down: boolean,
    where: (r: Row) => boolean = () => true,
    from = this.cursor,
  ): number | undefined {
    for (
      let i = down ? this.next(from) : this.prev(from);
      i !== undefined;
      i = down ? this.next(i) : this.prev(i)
    ) {
      if (isStop(this.rows[i]!) && where(this.rows[i]!)) return i
    }
    return undefined
  }

  moveTo(i: number | undefined) {
    if (i === undefined) return
    this.cursor = i
    this.fit()
  }

  /** Moves the cursor to row `i` and scrolls it to the top of the viewport. */
  moveToTop(i: number | undefined) {
    if (i === undefined) return
    this.cursor = i
    this.placeAt(i, 0)
  }

  first() {
    this.cursor = Math.max(0, this.rows.findIndex(isStop))
    this.scroll = [0, 0]
  }

  last() {
    this.cursor = this.shownFor(this.rows.length - 1)
    if (!isStop(this.rows[this.cursor]!)) this.cursor = this.nextStop(false) ?? 0
    this.fit()
  }

  /** Scrolls by `n` lines (negative scrolls up) for wheel input. If the cursor scrolls off screen,
   * moves it to the nearest visible stop row at that edge. */
  scrollBy(n: number) {
    this.scroll = n > 0 ? this.advance(this.scroll, n) : this.retreat(this.scroll, -n)
    this.clamp()
    const y = this.lineOf(this.cursor)
    if (y !== undefined && y + this.textHeight(this.cursor) <= this.body) return
    const shown = [...this.onScreen()].filter(
      ([i, rowY]) =>
        rowY >= 0 && rowY + this.height(i) <= this.body && isStop(this.rows[i]!),
    )
    const edge = n > 0 ? shown[0] : shown.at(-1)
    if (edge) {
      this.cursor = edge[0]
      this.anchor = undefined
    }
  }

  /** Scrolls the viewport by `n` lines, as `d` and `ctrl-f` do, and puts the cursor on the stop at
   * or after its old screen line. */
  page(n: number) {
    const y = Math.max(0, this.lineOf(this.cursor) ?? 0)
    const was = this.scroll
    this.scroll = n > 0 ? this.advance(this.scroll, n) : this.retreat(this.scroll, -n)
    this.clamp()
    if (this.scroll[0] === was[0] && this.scroll[1] === was[1]) {
      if (n > 0) this.last()
      else this.first()
      return
    }
    this.anchor = undefined
    const at = this.rowAt(y)
    if (!at) return this.fit()
    const [row, offset] = at
    const stop = isStop(this.rows[row]!)
    const next = this.nextStop(true, undefined, row)
    // If `row` starts above the screen, fit() would scroll up to its first line. Going down, that
    // would undo the page, so the cursor goes to `next` if it starts on screen, and otherwise
    // fit() is skipped. Going up, fit() runs only if the whole row fits on screen. For a taller
    // row it would skip the lines in between.
    if (offset > y) {
      const skip = n > 0 && next !== undefined && this.lineOf(next) !== undefined
      if (skip) this.cursor = next
      else if (stop) this.cursor = row
      if (skip || (n < 0 && this.height(row) <= this.body)) this.fit()
      return
    }
    this.cursor = stop ? row : (next ?? row)
    this.fit()
  }

  /** Toggles folding on the cursor's file (when `file` is true or on a file header) or hunk. */
  toggleFold(file: boolean) {
    const row = this.rows[this.cursor]!
    if (row.file < 0) return
    if (file || row.hunk < 0) {
      this.foldedFiles[row.file] = !this.foldedFiles[row.file]
      this.cursor = this.files[row.file]![0]
    } else {
      this.foldedHunks[row.hunk] = !this.foldedHunks[row.hunk]
      this.cursor = this.hunks[row.hunk]![0]
    }
    this.anchor = undefined
    this.clamp()
    this.fit()
  }

  /** Fold every file, or unfold them all if all are folded. */
  toggleAll() {
    this.foldedFiles.fill(!this.foldedFiles.every(Boolean))
    this.anchor = undefined
    this.cursor = this.shownFor(this.cursor)
    this.clamp()
    this.fit()
  }

  /** Moves the cursor to row `i`, unfolding any enclosing file or hunk, and places it halfway down
   * the screen if it was off screen. */
  goTo(i: number) {
    const row = this.rows[i]!
    if (row.kind !== 'file') this.foldedFiles[row.file] = false
    if (row.hunk >= 0 && row.kind !== 'hunk') this.foldedHunks[row.hunk] = false
    this.cursor = i
    this.anchor = undefined
    if (this.lineOf(i) === undefined) this.placeAt(i, Math.floor(this.body / 2))
    this.clamp()
    this.fit()
  }

  /** Start a selection at the cursor, if it is on a line. */
  startSelection(): boolean {
    const onLine = this.rows[this.cursor]!.kind === 'line'
    if (onLine) this.anchor = this.cursor
    return onLine
  }

  /** Extends the line selection one row down or up, staying within the starting hunk. */
  extendSelection(down: boolean) {
    const anchor = this.anchor ?? this.cursor
    const next = down ? this.next(this.cursor) : this.prev(this.cursor)
    if (
      next === undefined ||
      this.rows[next]!.kind !== 'line' ||
      this.rows[next]!.hunk !== this.rows[anchor]!.hunk
    )
      return
    this.anchor = anchor
    this.cursor = next
    this.fit()
  }

  /** Extend the selection toward row `target`, as a drag does. */
  dragTo(target: number) {
    if (this.anchor === undefined && !this.startSelection()) return
    while (this.cursor !== target) {
      const was = this.cursor
      this.extendSelection(target > this.cursor)
      if (this.cursor === was) break
    }
  }

  /** Returns the inclusive [start, end] rows of the selection, or [cursor, cursor] if none. */
  selection(): [number, number] {
    const a = this.anchor ?? this.cursor
    return [Math.min(a, this.cursor), Math.max(a, this.cursor)]
  }

  place(): Place {
    return { cursor: this.cursor, scroll: this.scroll }
  }

  goBack(p: Place) {
    this.cursor = p.cursor
    this.scroll = p.scroll
    this.anchor = undefined
    this.clamp()
  }
}

const before = (a: [number, number], b: [number, number]) =>
  a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
const earlier = (a: [number, number], b: [number, number]) => (before(b, a) ? b : a)
const later = (a: [number, number], b: [number, number]) => (before(a, b) ? b : a)
