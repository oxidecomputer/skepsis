/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Terminal-independent diff view. Manages a patch's rows on a Screen, key handling, incremental
// search, inline comment boxes (inserted under their target line), and drawing into a Grid rect.
// Mouse coordinates are relative to the view.
import {
  drawEditor,
  errorLines,
  type Editor,
  drawRow,
  drawScrollbar,
  editorInner,
  measure,
  panelBoxes,
  panelText,
  wrapAt,
} from './draw.ts'
import { emphasize } from './emphasis.ts'
import type { Grid, Rect } from './grid.ts'
import type { PatchMarks } from './marks.ts'
import { hunkKey, type Line, type Patch, type Side } from './patch.ts'
import { rawLine, rawOffset, sendInput, shownOffset, type Target } from './payload.ts'
import { buildRows, gutterWidth, isStop, refOf, type Row, type SourceRef } from './rows.ts'
import { Screen, type Place } from './screen.ts'
import { nextMatch, search, type Search } from './search.ts'
import { TextArea } from './textarea.ts'
import { colors, style } from './theme.ts'
import { cellWidth, graphemes, stringWidth } from './width.ts'

export type Outcome =
  | 'quit'
  | 'quit-keep'
  | 'send'
  | 'files'
  | 'picker'
  | 'preview'
  | 'help'
  | 'copy'
  | 'view-hunk'
  | 'view-file'
  | 'refresh'
  | 'theme'
  // oxlint-disable-next-line typescript/no-invalid-void-type -- key handlers return void methods' results
  | void

/** Minimum view width (two 80-column panels) to open side by side by default. */
export const SPLIT_WIDTH = 160

const isFile = (r: Row) => r.kind === 'file'
const isHunk = (r: Row) => r.kind === 'hunk'

export class View {
  patch!: Patch
  screen!: Screen
  split = false
  /** User-selected layout mode: `auto` follows the width, or `s` pins `split` or `unified`. `split`
   * holds the active state. */
  layout: 'auto' | 'split' | 'unified' = 'auto'
  /** View size in cells: `width` with the scrollbar, and `height` without the status row. */
  width: number
  height: number
  canSend: boolean
  /** Transient status-row message, and an error rendered in the error color. Both clear on the next
   * keypress. */
  message = ''
  error = ''
  /** First key of an in-progress two-key sequence such as `gg`. */
  pending = ''
  search?: Search
  prompt?: { area: TextArea; from: Place }
  /** Diff side targeted by the last mouse click when side by side. */
  side?: Side
  editor?: Editor & { target: Target }
  /** Optional hook called to highlight a hunk right before drawing it. */
  highlight?: (hunk: number) => void
  /** Screen-row mapping from the last draw: row index and wrapped sub-line (`-1` for the comment
   * box). */
  shown: { row: number; sub: number }[] = []
  /** Viewed marks, once loaded. Viewed files and hunks are folded and badged in their headers. */
  marks?: PatchMarks

  constructor(patch: Patch, width: number, height: number, canSend = false) {
    this.width = width
    this.height = height
    this.canSend = canSend
    this.split = width >= SPLIT_WIDTH
    this.load(patch)
  }

  /** Loads or replaces the displayed patch, preserving cursor position (by source line or header)
   * and folded files/hunks (by path and content key). */
  load(patch: Patch) {
    const old = this.screen && this.#placeOf()
    const folded = this.screen
      ? new Set(
          this.patch.hunks
            .filter((_, h) => this.screen.foldedHunks[h])
            .map((h) => hunkKey(this.patch, h)),
        )
      : new Set()
    const foldedFiles = this.screen
      ? new Set(
          this.patch.files.filter((_, f) => this.screen.foldedFiles[f]).map((f) => f.path),
        )
      : new Set()
    this.patch = patch
    this.search = undefined
    this.screen = new Screen(
      buildRows(patch, this.split),
      patch.files.length,
      patch.hunks.length,
      this.body,
      (row) => measure(this.patch, row, this.textWidth, this.split),
    )
    if (folded.size)
      patch.hunks.forEach(
        (h, i) => (this.screen.foldedHunks[i] = folded.has(hunkKey(patch, h))),
      )
    if (foldedFiles.size)
      patch.files.forEach((f, i) => (this.screen.foldedFiles[i] = foldedFiles.has(f.path)))
    this.#restore(old)
    // Keep an open comment box attached to its line, adjusting line numbers if the reload shifted
    // them.
    const t = this.editor?.target
    const l = t && lineOn(this.cursorRow, t.side)
    if (t && l) {
      const shift = l[t.side] - (t.end_line ?? t.line)
      t.file = this.cursorRow.file
      t.line += shift
      if (t.end_line) t.end_line += shift
    }
    // Re-anchor an in-progress search prompt to the reloaded patch.
    if (this.prompt) this.prompt.from = this.screen.place()
    this.#syncEditor()
    if (this.editor) this.screen.fit(true)
  }

  get body() {
    return Math.max(1, this.height)
  }
  /** Row width in columns, excluding the 1-column scrollbar. */
  get textWidth() {
    return Math.max(2, this.width - 1)
  }
  get rows() {
    return this.screen.rows
  }
  get cursorRow(): Row {
    return this.rows[this.screen.cursor]!
  }
  get file() {
    return this.cursorRow.file
  }

  resize(width: number, height: number) {
    const changed = width !== this.width
    this.width = width
    this.height = height
    this.#syncEditor()
    this.screen.resize(this.body, changed)
    if (this.editor) this.screen.fit(true)
    // Skip auto layout switches while a comment box is open, since changing the layout would close
    // it.
    else if (this.layout === 'auto' && this.split !== width >= SPLIT_WIDTH)
      this.#setSplit(!this.split)
  }

  // Where the cursor is, to find again in other rows

  #placeOf(): Spot {
    const s = this.screen
    const row = this.cursorRow
    const t = this.editor?.target
    // When a comment box is open, anchor on its target line.
    const ref = t
      ? { file: t.file, side: t.side, line: t.end_line ?? t.line }
      : this.#ref(s.cursor)
    return {
      ref,
      text: ref && lineOn(row, ref.side)?.text,
      kind: row.kind,
      file: row.file,
      patch: this.patch,
      header: this.patch.hunks[row.hunk]?.header,
      y: s.lineOf(s.cursor) ?? 0,
    }
  }

  #restore(p?: Spot) {
    const s = this.screen
    if (!p) return s.fit()
    // Match the same file by index within the same patch, or by path after a reload.
    const sameFile = (r: Row) =>
      p.patch === this.patch
        ? r.file === p.file
        : this.patch.files[r.file]?.path === p.patch.files[p.file]?.path
    // Prefer the nearest line with identical text (surviving line-number shifts), falling back to
    // line-number distance.
    const far = (r: Row) => {
      if (!sameFile(r) || r.kind !== p.kind) return Infinity
      if (!p.ref)
        return r.kind !== 'hunk' || this.patch.hunks[r.hunk]!.header === p.header
          ? 0
          : Infinity
      const l = lineOn(r, p.ref.side)
      return l
        ? Math.abs(l[p.ref.side] - p.ref.line) + (l.text === p.text ? 0 : 1e9)
        : Infinity
    }
    let [i, best] = [0, Infinity]
    this.rows.forEach((r, j) => {
      const d = far(r)
      if (d < best) [i, best] = [j, d]
    })
    s.cursor = s.shownFor(i)
    s.placeAt(s.cursor, p.y)
    s.fit()
  }

  /** Returns the source reference for row `i`, preferring the clicked side or the new side. */
  #ref(i: number): SourceRef | undefined {
    const row = this.rows[i]!
    const old = refOf(row, 0, this.split)
    const nu = this.split ? refOf(row, 1, true) : undefined
    return this.side === 'old' ? (old ?? nu) : (nu ?? old)
  }

  /** Scrolls file `fi`'s header to the top of the viewport. */
  goToFile(fi: number) {
    this.screen.goTo(this.screen.files[fi]![0], 0)
  }

  /** Two-state toggle over the three-value layout setting, like the theme toggle (following
   * https://lea.verou.me/blog/2026/dark-mode-toggles/): flips the active layout and returns to
   * `auto` whenever the result matches the width default. */
  toggleSplit() {
    const split = !this.split
    this.layout = split === this.width >= SPLIT_WIDTH ? 'auto' : split ? 'split' : 'unified'
    this.#setSplit(split)
  }

  #setSplit(split: boolean) {
    const p = this.#placeOf()
    this.split = split
    this.editor = undefined
    this.screen.extra = undefined
    this.screen.setRows(buildRows(this.patch, this.split))
    this.#restore(p)
    if (this.search) this.setSearch(this.search.pattern)
  }

  // Search

  setSearch(pattern: string) {
    this.search = pattern
      ? search(pattern, this.rows.length, (r) => [
          panelText(this.patch, this.rows[r]!, 0),
          panelText(this.patch, this.rows[r]!, 1),
        ])
      : undefined
  }

  goToMatch(from: number, down: boolean, inclusive = false) {
    const r = this.search && nextMatch(this.search, from, down, inclusive)
    if (r === undefined) return
    const s = this.screen
    s.goTo(r)
    if (!isStop(this.rows[r]!)) s.moveTo(s.nextStop(true))
  }

  // Comments

  /** Builds a comment Target for the current line selection or cursor row. */
  target(): Target | undefined {
    const [a, b] = this.screen.selection()
    const refs: SourceRef[] = []
    for (let i = a; i <= b; i = this.screen.next(i) ?? b + 1) {
      const r = this.rows[i]!.kind === 'line' ? this.#ref(i) : undefined
      if (r) refs.push(r)
    }
    if (!refs.length) return undefined
    // A selection spanning deletions and additions targets the new side.
    const side = refs.some((r) => r.side === 'new') ? 'new' : 'old'
    const same = refs.filter((r) => r.side === side)
    const t: Target = { file: refs[0]!.file, side, line: same[0]!.line }
    if (same.at(-1)!.line !== t.line) t.end_line = same.at(-1)!.line
    return t
  }

  /** Opens the inline comment box for the current line/selection, or for a mouse text selection
   * (`text` from textTarget) placed under its last line. */
  openEditor(text?: { target: Target; row: number } | string) {
    const target = typeof text === 'object' ? text.target : this.target()
    if (!this.canSend) this.message = 'No send command: start with --send <command>'
    else if (typeof text === 'string') this.message = text
    else if (!target) this.message = 'c comments on lines: put the cursor on a line'
    else {
      this.screen.cursor = text?.row ?? this.screen.selection()[1]
      // Clear any line selection when commenting on a mouse text selection.
      if (text) this.screen.anchor = undefined
      this.editor = { area: new TextArea(), target }
      this.#syncEditor()
      this.screen.fit(true)
    }
  }

  /** Maps view cell `(x, y)` to its panel, source line, the UTF-16 offset and length of the
   * grapheme there in the tab-expanded line text (length 0 past the text), and the end of that
   * screen line. */
  #textAt(x: number, y: number) {
    const at = this.shown[y]
    if (!at || at.sub < 0) return undefined
    const row = this.rows[at.row]!
    if (row.kind !== 'line') return undefined
    const boxes = panelBoxes(this.textWidth, this.split)
    const panel = Math.max(
      0,
      boxes.findIndex((b) => x < b.x + b.w),
    ) as 0 | 1
    const l = panel ? row.right : row.left
    if (!l || l.kind === 'note') return undefined
    const starts = wrapAt(l.text, boxes[panel]!.w - gutterWidth(this.patch, this.split))
    let offset = starts[at.sub] ?? l.text.length
    const end = starts[at.sub + 1] ?? l.text.length
    let col = x - boxes[panel]!.x - gutterWidth(this.patch, this.split)
    for (const g of graphemes(l.text.slice(offset, end))) {
      col -= cellWidth(g)
      if (col < 0) return { row: at.row, panel, l, offset, length: g.length, end }
      offset += g.length
    }
    return { row: at.row, panel, l, offset, length: 0, end }
  }

  /** Resolves a mouse text selection from `[x0, y0]` to `[x1, y1)` into a comment Target (clamped
   * to the starting file and side) and its last row, or returns an error message if nothing
   * selectable is covered. */
  textTarget(
    [x0, y0]: [number, number],
    [x1, y1]: [number, number],
  ): { target: Target; row: number } | string {
    const start = this.#textAt(x0, y0)
    const ref = start && refOf(this.rows[start.row]!, start.panel, this.split)
    if (!start || !ref)
      return 'c comments on source lines: the selection starts outside them'
    const { side } = ref
    const file = this.rows[start.row]!.file
    const box = panelBoxes(this.textWidth, this.split)[start.panel]!
    // Collect lines on the starting side covered by the selection and each line's end offset.
    const lines: { row: number; l: Line; end: number }[] = []
    for (let y = y0; y <= y1; y++) {
      const at = this.#textAt(y === y1 ? x1 - 1 : box.x + box.w - 1, y)
      const row = this.shown[y] && this.rows[this.shown[y]!.row]
      if (
        row &&
        (row.file !== file || (row.kind === 'hunk' && this.screen.foldedHunks[row.hunk]))
      )
        break
      if (!at || at.panel !== start.panel || !at.l[side]) continue
      const end = y === y1 ? at.offset + at.length : at.end
      if (lines.at(-1)?.l === at.l) lines.at(-1)!.end = end
      else lines.push({ row: at.row, l: at.l, end })
    }
    let from = start.offset
    // If the selection starts at the end of a line, begin on the next line (matching the web UI).
    if (lines.length > 1 && from >= start.l.text.length) [, from] = [lines.shift(), 0]
    const [first, last] = [lines[0]!, lines.at(-1)!]
    const raw = ({ l, row }: (typeof lines)[0]) =>
      rawLine(this.patch, this.rows[row]!.hunk, l)
    const tab = this.patch.tabSize
    const columns: [number, number] = [
      rawOffset(raw(first), from, tab),
      rawOffset(raw(last), last.end, tab, true),
    ]
    if (first === last && columns[0] >= columns[1])
      return 'c comments on selected text: the selection has none'
    const target: Target = { file: ref.file, side, line: first.l[side] }
    if (last !== first) target.end_line = last.l[side]
    // Omit column bounds when the selection covers full lines, matching the web UI.
    if (columns[0] > 0 || columns[1] < raw(last).length) target.columns = columns
    return { target, row: last.row }
  }

  closeEditor() {
    this.editor = undefined
    this.screen.extra = undefined
    this.screen.anchor = undefined
    this.screen.clamp()
  }

  /** Returns the horizontal bounds for the comment box under its target side's panel. */
  editorBox() {
    const boxes = panelBoxes(this.textWidth, this.split)
    return boxes[this.split && this.editor?.target.side === 'new' ? 1 : 0]
  }

  #syncEditor() {
    const e = this.editor
    this.screen.extra = e && {
      row: this.screen.cursor,
      // Clamp box height to the viewport so top and bottom borders stay visible.
      lines: Math.min(
        Math.max(3, this.body),
        e.area.rows(editorInner(this.editorBox()!.w)).length + 2 + (e.error?.length ?? 0),
      ),
    }
  }

  /** Displays a send error inside the comment box until the next edit or retry. */
  sendFailed(error: string) {
    const e = this.editor!
    e.error = errorLines(error, editorInner(this.editorBox()!.w))
    this.#syncEditor()
    this.screen.fit(true)
  }

  /** Builds the SendInput payload for the open comment editor. */
  payload() {
    return sendInput(this.patch, this.editor!.target, this.editor!.area.value)
  }

  // Viewed marks

  /** Applies `marks`, folding newly viewed files/hunks and unfolding any that were marked in `was`
   * and are unmarked. */
  showMarks(marks: PatchMarks, was?: { files: boolean[]; hunks: boolean[] }) {
    const s = this.screen
    this.marks = marks
    marks.files.forEach((v, f) => {
      if (v !== (was?.files[f] ?? false)) s.foldedFiles[f] = v
    })
    marks.hunks.forEach((v, h) => {
      if (v !== (was?.hunks[h] ?? false)) s.foldedHunks[h] = v
    })
    s.cursor = s.shownFor(s.cursor)
    s.clamp()
    s.fit()
  }

  /** Moves the cursor to the next unviewed file (if `file` is true) or hunk. */
  nextUnviewed(file: boolean) {
    const m = this.marks!
    const next = this.rows.findIndex(
      (r, i) =>
        i > this.screen.cursor &&
        (file
          ? r.kind === 'file' && !m.files[r.file]
          : r.kind === 'hunk' && !m.hunks[r.hunk]),
    )
    if (next >= 0) this.screen.goTo(next)
  }

  #viewed(row: Row): boolean {
    if (row.kind === 'file') return !!this.marks?.files[row.file]
    return row.kind === 'hunk' && !!this.marks?.hunks[row.hunk]
  }

  // Keys

  /** Handles a key name produced by input.ts and returns any app-level action. */
  key(k: string): Outcome {
    this.message = ''
    this.error = ''
    if (this.editor) return this.#editorKey(k)
    if (this.prompt) return this.#promptKey(k)
    const s = this.screen
    const selecting = s.anchor !== undefined
    if (this.pending) {
      this.pending = ''
      if (k === 'g') s.first()
      else if (k === 'e') s.last()
      return
    }
    if (k !== 'c') this.side = undefined
    const half = Math.floor(this.body / 2)
    switch (k) {
      case 'j':
      case 'down':
        return selecting ? s.extendSelection(true) : s.moveTo(s.nextStop(true))
      case 'k':
      case 'up':
        return selecting ? s.extendSelection(false) : s.moveTo(s.nextStop(false))
      case 'x':
        return selecting ? s.extendSelection(true) : this.#startSelection()
      case 'd':
        return s.page(half)
      case 'u':
        return s.page(-half)
      case 'pagedown':
      case 'space':
        return s.page(this.body)
      case 'pageup':
        return s.page(-this.body)
      case 'g':
        this.pending = 'g'
        return
      case 'G':
      case 'end':
        return s.last()
      case 'home':
        return s.first()
      // In a search, n and N go to matches, as in less and vim.
      case 'n':
        return this.search
          ? this.goToMatch(s.cursor, true)
          : s.moveTo(s.nextStop(true, isFile))
      case 'N':
        return this.goToMatch(s.cursor, false)
      case 'p':
        return this.search ? undefined : s.moveTo(s.nextStop(false, isFile))
      case 'J':
        return s.moveTo(s.nextStop(true, isHunk))
      case 'K':
        return s.moveTo(s.nextStop(false, isHunk))
      case 'tab':
        return s.toggleFold(false)
      case 'e':
        return s.toggleFold(true)
      case 'E':
        return s.toggleAll()
      case '/':
        this.search = undefined
        this.prompt = { area: new TextArea(), from: s.place() }
        return
      case 'c':
        return this.openEditor()
      case 's':
        return this.toggleSplit()
      case 'esc':
        if (selecting) s.anchor = undefined
        else this.search = undefined
        return
      case 'q':
        return 'quit'
      case 'Q':
        return 'quit-keep'
      case 'b':
        return 'files'
      case 'ctrl-p':
        return 'picker'
      case 'm':
        return 'preview'
      case '?':
        return 'help'
      case 'y':
        return 'copy'
      case 'r':
        return 'refresh'
      case 't':
        return 'theme'
      case 'v':
      case 'V':
        if (!this.marks) this.message = 'The viewed marks are still loading'
        else return k === 'v' ? 'view-file' : 'view-hunk'
        return
    }
    return
  }

  #startSelection() {
    if (!this.screen.startSelection())
      this.message = 'x selects lines: put the cursor on a line'
  }

  #editorKey(k: string): Outcome {
    const e = this.editor!
    // Ignore input while sending so a failed send leaves the draft intact.
    if (e.sending) return
    const out = e.area.key(k, editorInner(this.editorBox()!.w))
    if (out === 'leave') this.closeEditor()
    else if (out === 'submit') {
      if (e.area.value.trim()) return 'send'
      this.message = 'Nothing to send: the comment is empty'
    } else if (out === 'edited') {
      e.error = undefined
      this.#syncEditor()
      this.screen.fit(true)
    }
    return
  }

  #promptKey(k: string): Outcome {
    const p = this.prompt!
    if (k === 'enter') {
      this.prompt = undefined
      return
    }
    if (k === 'esc') {
      this.prompt = undefined
      this.search = undefined
      this.screen.goBack(p.from)
      return
    }
    if (k === 'ctrl-j' || p.area.key(k, Infinity) !== 'edited') return
    this.#typed()
  }

  /** Pastes text into the active comment editor or search prompt. */
  paste(text: string) {
    if (this.editor) {
      if (this.editor.sending) return
      this.editor.error = undefined
      this.editor.area.insert(text.replace(/\r\n?/g, '\n'))
      this.#syncEditor()
      this.screen.fit(true)
    } else if (this.prompt) {
      this.prompt.area.insert(text.replace(/[\r\n]+$/, '').replace(/[\r\n]/g, ' '))
      this.#typed()
    }
  }

  #typed() {
    const p = this.prompt!
    this.screen.goBack(p.from)
    this.setSearch(p.area.value)
    this.goToMatch(p.from.cursor, true, true)
  }

  // Mouse

  /** Moves the cursor to view cell `(x, y)` if it is a stoppable row, recording which side was
   * clicked when side by side. */
  click(x: number, y: number): boolean {
    const at = this.shown[y]
    if (!at || at.sub < 0 || !isStop(this.rows[at.row]!)) return false
    this.screen.anchor = undefined
    this.screen.cursor = at.row
    this.side = this.split
      ? x >= panelBoxes(this.textWidth, true)[1]!.x
        ? 'new'
        : 'old'
      : undefined
    this.screen.fit()
    return true
  }

  /** Extends line selection to view row `y`. */
  drag(y: number) {
    const at = this.shown[Math.max(0, Math.min(y, this.shown.length - 1))]
    if (at && at.sub >= 0) this.screen.dragTo(at.row)
  }

  /** Scrolls to the position corresponding to scrollbar row `y` (clamped if dragged out of
   * bounds). */
  scrollTo(y: number) {
    const s = this.screen
    const at = Math.max(0, Math.min(y, this.body - 1))
    s.scroll = [s.shownFor(Math.floor((at * this.rows.length) / this.body)), 0]
    s.scrollBy(0)
  }

  /** Returns the `[start, end)` text columns of the panel at `(x, y)`, excluding the gutter. */
  textColumns(x: number, y: number): [number, number] | undefined {
    const at = this.shown[y]
    if (!at || at.sub < 0) return undefined
    if (this.rows[at.row]!.kind !== 'line') return [1, this.textWidth]
    const box = panelBoxes(this.textWidth, this.split).find(
      (b) => x >= b.x && x < b.x + b.w,
    )
    const from = box && box.x + gutterWidth(this.patch, this.split)
    return box && x >= from! ? [from!, box.x + box.w] : undefined
  }

  /** Returns true if view row `y` is a wrapped continuation of row `y - 1`. */
  continues(y: number): boolean {
    return (
      y > 0 &&
      (this.shown[y]?.sub ?? 0) > 0 &&
      this.shown[y]!.row === this.shown[y - 1]?.row
    )
  }

  // Drawing

  draw(grid: Grid, r: Rect) {
    const s = this.screen
    const [selA, selB] = s.anchor !== undefined ? s.selection() : [-1, -1]
    this.shown = []
    for (const [i, top] of s.onScreen()) {
      const row = this.rows[i]!
      if (row.hunk >= 0) {
        this.highlight?.(row.hunk)
        for (const l of [row.left, row.right])
          if (l) emphasize(this.patch.hunks[row.hunk]!, l)
      }
      const text = s.textHeight(i)
      for (let sub = Math.max(0, -top); sub < s.height(i) && top + sub < this.body; sub++) {
        const y = r.y + top + sub
        if (sub < text) {
          this.shown[top + sub] = { row: i, sub }
          drawRow(grid, r.x, y, this.patch, row, sub, {
            split: this.split,
            width: this.textWidth,
            cursor: i === s.cursor,
            selected: i >= selA && i <= selB,
            matches: this.search?.ranges.get(i),
            viewed: this.#viewed(row),
          })
          this.#paintText(grid, r.x, y, row, sub)
        } else {
          this.shown[top + sub] = { row: i, sub: -1 }
          const box = this.editorBox()
          // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
          grid.fill({ x: r.x, y, w: this.textWidth, h: 1 }, style(colors.fg))
          drawEditor(
            grid,
            r.x + box!.x,
            y,
            box!.w,
            sub - text,
            this.editor!,
            s.extra!.lines,
          )
        }
      }
    }
    for (let y = this.shown.length; y < this.body; y++)
      // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
      grid.fill({ x: r.x, y: r.y + y, w: this.textWidth, h: 1 }, style(colors.fg))
    drawScrollbar(
      grid,
      r.x + this.textWidth,
      r.y,
      this.body,
      this.#matchMarks(),
      this.#thumb(),
    )
  }

  /** Highlights the active comment's column selection on sub-line `sub` at screen row `y`. */
  #paintText(grid: Grid, x0: number, y: number, row: Row, sub: number) {
    const t = this.editor?.target
    if (!t?.columns || row.kind !== 'line' || row.file !== t.file) return
    const panel = this.split && t.side === 'new' ? 1 : 0
    const l = panel ? row.right : row.left
    const n = l && l.kind !== 'note' ? l[t.side] : 0
    const last = t.end_line ?? t.line
    if (!l || !n || n < t.line || n > last) return
    const raw = rawLine(this.patch, row.hunk, l)
    const tab = this.patch.tabSize
    const from = n === t.line ? shownOffset(raw, t.columns[0], tab) : 0
    const to = n === last ? shownOffset(raw, t.columns[1], tab) : l.text.length
    const box = panelBoxes(this.textWidth, this.split)[panel]!
    const starts = wrapAt(l.text, box.w - gutterWidth(this.patch, this.split))
    const [a, b] = [starts[sub] ?? 0, starts[sub + 1] ?? l.text.length]
    if (Math.max(from, a) >= Math.min(to, b)) return
    const x = x0 + box.x + gutterWidth(this.patch, this.split)
    const cols = (end: number) =>
      stringWidth(l.text.slice(a, Math.max(a, Math.min(end, b))))
    grid.paint(x + cols(from), x + cols(to), y, colors.textSelBg)
  }

  /** Maps search-match rows to boolean tick marks along the scrollbar height. */
  #matchMarks() {
    const marks: boolean[] = Array.from({ length: this.body }, () => false)
    for (const r of this.search?.ranges.keys() ?? [])
      marks[Math.floor((r * this.body) / this.rows.length)] = true
    return marks
  }

  #thumb(): [number, number] {
    const n = this.rows.length
    const first = this.shown.find(Boolean)?.row ?? 0
    const last = this.shown.at(-1)?.row ?? first
    const a = Math.floor((first * this.body) / n)
    return [a, Math.max(a + 1, Math.ceil(((last + 1) * this.body) / n))]
  }

  /** Formats the status row as `[position, search, metadata]`. */
  status(): [string, string, string] {
    const s = this.screen
    const head = ` skepsis ${s.cursor + 1}/${this.rows.length}`
    const sep = '  ·  '
    if (this.prompt) return [head + sep, `/${this.prompt.area.value}`, '']
    let find = ''
    if (this.search) {
      const i = this.search.rows.indexOf(s.cursor)
      const n = this.search.rows.length
      const count = !n ? 'no matches' : i >= 0 ? `${i + 1} of ${n}` : `${n} matches`
      find = `/${this.search.pattern}  ${count} · n N next, previous · esc end`
    }
    const ref = this.#ref(s.cursor)
    const parts = [
      ref
        ? `${this.patch.files[ref.file]!.path}:${ref.line} (${ref.side})`
        : (this.patch.files[this.file]?.path ?? ''),
    ]
    if (s.anchor !== undefined) {
      const [a, b] = s.selection()
      parts.push(b > a ? `${b - a + 1} lines selected` : '1 line selected')
    }
    if (this.marks) {
      const n = this.marks.hunks.filter(Boolean).length
      parts.push(`${n}/${this.marks.hunks.length} hunks viewed`)
    }
    if (this.split) parts.push('side by side')
    if (this.pending) parts.push(this.pending)
    // Drop empty segments (such as the file path in an empty diff).
    const rest = parts.filter(Boolean).join(sep)
    return [find || rest ? head + sep : head, find, find && rest ? sep + rest : rest]
  }

  /** Returns the text of the selected rows (or cursor row) for yanking with `y`. */
  copyText(): string {
    const [a, b] = this.screen.selection()
    const out: string[] = []
    for (let i = a; i <= b; i = this.screen.next(i) ?? b + 1) {
      const row = this.rows[i]!
      const panel = this.split && this.side !== 'old' && row.right ? 1 : 0
      out.push(panelText(this.patch, row, panel))
    }
    return out.join('\n')
  }
}

/** Snapshot of the cursor's location used to restore position across layout switches or reloads. */
interface Spot {
  ref?: SourceRef
  /** Text of `ref`'s line. */
  text?: string
  kind: Row['kind']
  /** The row's file index in `patch`. */
  file: number
  patch: Patch
  header?: string
  y: number
}

/** Returns whichever line in `r` has a line number on `side`. */
const lineOn = (r: Row, side: Side) =>
  [r.left, r.right].find((l) => l && l.kind !== 'note' && l[side])
