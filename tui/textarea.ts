/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Multi-line text editor for comments and search queries: grapheme-indexed text with word wrapping,
// cursor movement, ctrl-y to put back the last deletion, and undo/redo. Uses readline keybindings
// following jjr's text_area.rs.
import { cellWidth, graphemes } from './width.ts'

export type Edit = 'edited' | 'moved' | 'submit' | 'leave' | 'ignored'

interface State {
  chars: string[]
  cursor: number
}

const isWord = (c: string) => /[\p{L}\p{N}_]/u.test(c)
const isSpace = (c: string) => /\s/.test(c)
const columns = (cs: string[]) => cs.reduce((w, c) => w + cellWidth(c), 0)

export class TextArea {
  /** Text stored as graphemes so cursor movement and deletion step over whole emoji. */
  chars: string[] = []
  cursor = 0
  /** Target display column preserved across consecutive vertical moves. */
  #goal?: number
  /** Text deleted last, which ctrl-y puts back. */
  #killed: string[] = []
  #undo: State[] = []
  #redo: State[] = []
  /** True while consecutive non-space characters are being typed so undo groups them. */
  #typing = false

  get value() {
    return this.chars.join('')
  }

  /** Word-wraps `chars` to `width` columns and returns [start, end) grapheme ranges per visual row.
   * Wrapping keeps trailing spaces on the prior row and breaks words wider than `width` at the row
   * edge. */
  rows(width: number): [number, number][] {
    const cs = this.chars
    const maxWidth = Math.max(1, width)
    const rows: [number, number][] = []
    let lineStart = 0
    for (;;) {
      let lineEnd = cs.indexOf('\n', lineStart)
      if (lineEnd < 0) lineEnd = cs.length
      for (let start = lineStart; ;) {
        let end = start
        // oxlint-disable-next-line no-unused-vars -- read through the compound assignment
        for (let used = 0; end < lineEnd && (used += cellWidth(cs[end]!)) <= maxWidth;)
          end++
        if (end === lineEnd) {
          rows.push([start, end])
          break
        }
        const space = cs.lastIndexOf(' ', end)
        const split =
          cs[end] === ' ' ? end + 1 : space >= start ? space + 1 : Math.max(end, start + 1)
        rows.push([start, split])
        start = split
      }
      if (lineEnd === cs.length) return rows
      lineStart = lineEnd + 1
    }
  }

  /** Returns `[row, column]` of the cursor when wrapped to `width` columns. */
  cursorAt(width: number): [number, number] {
    const rows = this.rows(width)
    let row = 0
    rows.forEach(([s, e], i) => s <= this.cursor && this.cursor <= e && (row = i))
    return [row, columns(this.chars.slice(rows[row]![0], this.cursor))]
  }

  /** Inserts `text` at the cursor, as typing and pasting do. */
  insert(text: string) {
    const typed = [...graphemes(text)]
    this.#save(typed.length === 1 && !isSpace(typed[0]!))
    // Re-segment with the preceding grapheme so combining marks or variation selectors merge.
    const at = Math.max(0, this.cursor - 1)
    const joined = [...graphemes(this.chars.slice(at, this.cursor).join('') + text)]
    this.chars = this.chars.slice(0, at).concat(joined, this.chars.slice(this.cursor))
    this.cursor = at + joined.length
  }

  /** Applies keypress `k` at wrapped `width` and returns the resulting edit action. */
  key(k: string, width: number): Edit {
    const line = this.#line()
    let out: Edit
    switch (k) {
      case 'enter':
      case 'ctrl-s':
        return 'submit'
      case 'esc':
        return 'leave'
      case 'alt-enter':
      case 'shift-enter':
      case 'ctrl-enter':
      case 'ctrl-j':
        this.insert('\n')
        return 'edited'
      case 'up':
      case 'ctrl-p':
        return this.#vertical(width, false)
      case 'down':
      case 'ctrl-n':
        return this.#vertical(width, true)
      case 'backspace':
      case 'ctrl-h':
        out = this.#delete(this.cursor - 1, this.cursor)
        break
      case 'alt-backspace':
      case 'ctrl-w':
        out = this.#kill(
          this.#back(this.cursor, k === 'ctrl-w' ? (c) => !isSpace(c) : isWord),
          this.cursor,
        )
        break
      case 'delete':
      case 'ctrl-d':
        out = this.#delete(this.cursor, this.cursor + 1)
        break
      case 'left':
      case 'ctrl-b':
        out = this.#moveTo(this.cursor - 1)
        break
      case 'right':
      case 'ctrl-f':
        out = this.#moveTo(this.cursor + 1)
        break
      case 'home':
      case 'ctrl-a':
        out = this.#moveTo(line[0])
        break
      case 'end':
      case 'ctrl-e':
        out = this.#moveTo(line[1])
        break
      case 'ctrl-u':
        out = this.#kill(line[0], this.cursor)
        break
      case 'ctrl-k':
        out = this.#kill(this.cursor, line[1])
        break
      case 'alt-b':
        out = this.#moveTo(this.#back(this.cursor, isWord))
        break
      case 'alt-f':
        out = this.#moveTo(this.#on(this.cursor, isWord))
        break
      case 'alt-d':
        out = this.#kill(this.cursor, this.#on(this.cursor, isWord))
        break
      case 'ctrl-y':
        this.insert(this.#killed.join(''))
        out = 'edited'
        break
      case 'ctrl-z':
      case 'cmd-z':
        out = this.#restore(this.#undo, this.#redo)
        break
      case 'cmd-Z':
        out = this.#restore(this.#redo, this.#undo)
        break
      case 'space':
        this.insert(' ')
        out = 'edited'
        break
      default:
        if ([...graphemes(k)].length !== 1) return 'ignored'
        this.insert(k)
        out = 'edited'
    }
    this.#goal = undefined
    if (out !== 'edited') this.#typing = false
    return out
  }

  #save(typing: boolean) {
    if (!(typing && this.#typing))
      this.#undo.push({ chars: [...this.chars], cursor: this.cursor })
    this.#redo = []
    this.#typing = typing
  }

  #restore(from: State[], to: State[]): Edit {
    const s = from.pop()
    if (!s) return 'ignored'
    to.push({ chars: this.chars, cursor: this.cursor })
    ;({ chars: this.chars, cursor: this.cursor } = s)
    this.#typing = false
    return 'edited'
  }

  #moveTo(i: number): Edit {
    this.cursor = Math.max(0, Math.min(i, this.chars.length))
    return 'moved'
  }

  #delete(from: number, to: number): Edit {
    const start = Math.max(0, from)
    const end = Math.min(to, this.chars.length)
    if (end <= start) return 'ignored'
    this.#save(false)
    this.chars.splice(start, end - start)
    this.cursor = start
    return 'edited'
  }

  #kill(from: number, to: number): Edit {
    if (to > from) this.#killed = this.chars.slice(from, to)
    return this.#delete(from, to)
  }

  /** Returns [start, end) grapheme indices of the logical line containing the cursor. */
  #line(): [number, number] {
    const start = this.chars.lastIndexOf('\n', this.cursor - 1) + 1
    const end = this.chars.indexOf('\n', this.cursor)
    return [start, end < 0 ? this.chars.length : end]
  }

  /** Scans backward from `i` past non-matching graphemes, then past matching ones. */
  #back(i: number, word: (c: string) => boolean): number {
    let at = i
    while (at > 0 && !word(this.chars[at - 1]!)) at--
    while (at > 0 && word(this.chars[at - 1]!)) at--
    return at
  }

  #on(i: number, word: (c: string) => boolean): number {
    let at = i
    while (at < this.chars.length && !word(this.chars[at]!)) at++
    while (at < this.chars.length && word(this.chars[at]!)) at++
    return at
  }

  /** Moves the cursor one visual row down or up, aiming for `#goal`. */
  #vertical(width: number, down: boolean): Edit {
    const rows = this.rows(width)
    const [row, column] = this.cursorAt(width)
    const target = rows[down ? row + 1 : row - 1]
    if (!target) return 'ignored'
    const goal = (this.#goal ??= column)
    // Exclude the trailing wrap space on soft-wrapped rows so the cursor stays on `target` instead
    // of landing on the next row.
    const next = rows[(down ? row + 1 : row - 1) + 1]
    const last =
      next && next[0] === target[1] && target[1] > target[0] ? target[1] - 1 : target[1]
    let i = target[0]
    // oxlint-disable-next-line no-unused-vars -- read through the compound assignment
    for (let used = 0; i < last && (used += cellWidth(this.chars[i]!)) <= goal;) i++
    this.cursor = i
    return 'moved'
  }
}
