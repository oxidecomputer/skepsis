/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Terminal-independent root UI controller. Lays out the files panel, the diff view and its
// scrollbar, the status row, and modal overlays (help, file picker) over a dimmed backdrop into a
// single Grid, and routes input to the focused or hovered pane. Side effects (clipboard, comments,
// refresh) go through Effects. Pending image escape sequences are queued in `out`.
import { match } from 'ts-pattern'
import { BOLD, Grid, inside, type Rect } from './grid.ts'
import type * as ImagesLib from './images.ts'
import type { Images } from './images.ts'
import type { SendInput } from '../core/send.ts'
import type { ThemeMode } from '../shared/types.ts'
import type { Input } from './input.ts'
import type { PatchMarks } from './marks.ts'
import { drawHelp, FileList, helpRect, Picker } from './panels.ts'
import type { FileDiff, Patch } from './patch.ts'
import type { WriteCommentInput } from './payload.ts'
import { isImage } from './rows.ts'
import { TextArea } from './textarea.ts'
import { colors, setTheme, style, theme, themeFor, type ThemeName } from './theme.ts'
import { View } from './view.ts'
import { stringWidth } from './width.ts'

export interface Effects {
  copy(text: string): void
  /** Sends a comment. Resolves to an error message on failure, or undefined on success. */
  send(input: SendInput): Promise<string | undefined>
  /** Inserts a working-copy `<review>` comment. Resolves to an error message on failure, or
   * undefined on success. */
  writeComment?: (input: WriteCommentInput) => Promise<string | undefined>
  /** Removes a working-copy `<review>` comment starting at `line`. Resolves to an error message
   * on failure, or undefined on success. */
  removeComment?: (
    file: string,
    line: number,
    expectedLines?: string[],
  ) => Promise<string | undefined>
  /** Opens `file` at `line` in the user's editor and waits for it to exit. Resolves to an error
   * message on failure, or undefined on success. */
  edit(file: string, line: number): Promise<string | undefined>
  /** Preloads the working-copy comment module while the user types. */
  preloadComment?: () => void
  /** Schedules a redraw after an asynchronous state change (such as comment delivery). */
  redraw(): void
  /** Re-runs the diff for `r` and shows it if it changed. Resolves to an optional status message,
   * or rejects when the diff can't be run. */
  refresh(): Promise<string | undefined>
  /** Persists the theme setting to the shared config file used by the web UI. */
  saveTheme(setting: ThemeMode): Promise<void>
}

/** Labels for file-level reload changes, matching the web UI toast. */
const CHANGE_LABELS = {
  added: 'new in diff',
  removed: 'gone from diff',
  base: 'base changed',
}

const SIMILARITY = /^similarity index \d+%\n/gm
// jj --color=always replaces literal ESC bytes in file content with U+241B (␛), whereas
// parsePatch strips raw ANSI SGR sequences from `--color=never` output.
const ESCAPED_ANSI = /␛\[[0-9;:]*m/g

/** Extracts the raw patch slice belonging to file `i`, normalized for diff-change comparison. */
const fileText = (p: Patch, i: number) =>
  p.text
    .slice(p.files[i]!.range[0], p.files[i + 1]?.range[0] ?? p.text.length)
    .replace(SIMILARITY, '')
    .replace(ESCAPED_ANSI, '')

/** Indexes files by path, appending an occurrence suffix when `git log -p` repeats a path. */
function byPath(p: Patch) {
  const seen = new Map<string, number>()
  return new Map(
    p.files.map((f, i) => {
      const n = seen.get(f.path) ?? 0
      seen.set(f.path, n + 1)
      return [n ? `${f.path} ${n}` : f.path, { ...f, i }]
    }),
  )
}

export function changedFiles(before: Patch, after: Patch): string[] {
  const [old, cur] = [byPath(before), byPath(after)]
  const out: string[] = []
  for (const key of new Set([...old.keys(), ...cur.keys()])) {
    const [o, c] = [old.get(key), cur.get(key)]
    const path = (o ?? c)!.path
    const status = !c
      ? 'removed'
      : !o
        ? 'added'
        : o.oldBlob !== c.oldBlob
          ? 'base'
          : undefined
    if (status) out.push(`${path}  ${CHANGE_LABELS[status]}`)
    else if (o!.newBlob !== c!.newBlob || fileText(before, o!.i) !== fileText(after, c!.i))
      out.push(path)
  }
  return out
}

/** Screen region supporting mouse text selection and soft-wrap line joining. */
interface Selectable {
  rect: Rect
  /** True for the diff pane, where a text selection can open an inline comment. */
  source?: boolean
  columns(x: number, y: number): [number, number] | undefined
  continues(y: number): boolean
}

interface TextSelection {
  region: Selectable
  cols: [number, number]
  anchor: [number, number]
  focus: [number, number]
}

type Press = { kind: 'text' | 'lines' | 'scrollbar'; x: number; y: number }

const WHEEL = 3

export class App {
  view: View
  width: number
  height: number
  effects: Effects
  quit?: 'quit' | 'quit-keep'
  /** Terminal kitty-graphics support and detected cell pixel dimensions. */
  graphics = false
  cell?: [number, number]
  /** Saved theme preference and detected terminal background, which `system` follows. */
  themeSetting: ThemeMode = 'system'
  terminalTheme?: ThemeName
  focus: 'diff' | 'files' = 'diff'
  files?: FileList
  picker?: Picker
  help = false
  images?: Images
  /** Pane bounding boxes from the last draw, used for mouse hit-testing. */
  rects: { diff: Rect; files?: Rect; modal?: Rect; list?: Rect } = {
    diff: { x: 0, y: 0, w: 0, h: 0 },
  }
  /** Pending async work triggered by input (inline images, sending comments, marking). */
  busy: Promise<unknown> = Promise.resolve()
  #press?: Press
  #marking: Promise<void> = Promise.resolve()
  #editing = false
  /** Reloaded patch deferred until the file picker closes. */
  #waiting?: { patch: Patch; marks?: PatchMarks; generated?: string[] }
  /** Floating change-notice lines shown until refreshed with `r` or reverted on disk. */
  notice?: string[]
  #selection?: TextSelection
  #last?: Grid
  /** Working directory inside the repository the patch belongs to. */
  readonly cwd: string

  constructor(
    patch: Patch,
    width: number,
    height: number,
    effects: Effects,
    canSend: boolean,
    cwd = process.cwd(),
    canWrite = false,
  ) {
    this.cwd = cwd
    this.width = width
    this.height = height
    this.effects = effects
    this.view = new View(patch, width, height - 1, canSend, canWrite)
  }

  get patch() {
    return this.view.patch
  }

  resize(width: number, height: number) {
    this.width = width
    this.height = height
  }

  /** Drains pending escape sequences (such as kitty image uploads) for the next frame. */
  get out(): string {
    const out = this.images?.out ?? ''
    if (this.images) this.images.out = ''
    return out
  }

  input(e: Input) {
    match(e)
      .with({ type: 'key' }, ({ name }) => this.key(name))
      .with({ type: 'paste' }, ({ text }) => {
        if (this.picker) {
          this.picker.input.insert(text.replace(/\s+/g, ' '))
          this.picker.filter()
        } else this.view.paste(text)
      })
      .with({ type: 'mouse' }, (m) => this.mouse(m))
      .with({ type: 'reply' }, () => {})
      .exhaustive()
    // Apply any deferred patch reload once the picker has closed.
    this.#update()
  }

  // Keys

  key(k: string) {
    if (k === 'ctrl-c') return void (this.quit = 'quit')
    const selection = this.#selection
    this.#selection = undefined
    if (this.help) {
      this.help = false
      return
    }
    if (this.picker) return this.#pickerKey(k)
    const v = this.view
    const busy = v.editor || v.prompt || v.pending
    if (!busy && k === 'c' && selection?.region.source) {
      v.note = ''
      return this.#commentOn(selection)
    }
    if (!busy && this.focus === 'files' && this.#filesKey(k)) return
    const wasEditing = !!v.editor
    const out = v.key(k)
    if (!wasEditing && v.editor?.canWrite) this.effects.preloadComment?.()
    if (!out) return
    match(out)
      .with('quit', 'quit-keep', (q) => {
        this.quit = q
      })
      .with('send', () => this.#later(this.#send()))
      .with('write', () => this.#later(this.#writeComment()))
      .with('resolve', () => this.#later(this.#resolve()))
      .with('edit', () => this.#later(this.#edit()))
      .with('copy', () => this.#copy(v.copyText()))
      .with('files', () => this.#toggleFiles())
      .with('picker', () => this.#openPicker())
      .with('help', () => {
        this.help = true
      })
      .with('theme', () => this.#toggleTheme())
      .with('refresh', () =>
        this.#later(
          this.effects.refresh().then(
            (message) => {
              if (message) v.message = message
              this.effects.redraw()
            },
            (err: Error) => {
              v.error = err.message.split('\n')[0]!
              this.effects.redraw()
            },
          ),
        ),
      )
      .with('view-hunk', 'view-file', (kind) => {
        // Serialize mark toggles so each reads the cursor left by the previous toggle.
        const file = kind === 'view-file'
        this.#marking = this.#marking.then(() => this.#toggleViewed(file))
        this.#later(this.#marking)
      })
      .exhaustive()
  }

  /** Replaces the displayed patch and marks, keeping the cursor's line where it is on screen and
   * each fold on what it folds. Items that were viewed and no longer are unfold. Deferred while the
   * file picker is open. */
  update(patch: Patch, marks?: PatchMarks, generated?: string[]) {
    this.#waiting = { patch, marks, generated }
    this.#update()
  }

  #update() {
    const w = this.#waiting
    const v = this.view
    if (!w || this.picker) return
    this.#waiting = undefined
    const was = v.marks && w.marks?.viewedIn(v.marks)
    v.load(w.patch)
    if (w.marks) v.showMarks(w.marks, was)
    else v.marks = undefined
    if (w.generated) v.showGenerated(w.generated)
    if (this.files) this.files = new FileList(w.patch)
    this.notice = undefined
    this.effects.redraw()
  }

  /** Updates the floating on-disk change notice by comparing `patch` against the displayed diff (or
   * clears it when undefined), redrawing only on change. */
  changed(patch: Patch | undefined) {
    const files = patch && changedFiles(this.view.patch, patch)
    const n = files?.length ?? 0
    const notice = n
      ? [
          `The diff changed on disk · ${n} ${n === 1 ? 'file' : 'files'} · r refresh`,
          ...files!,
        ]
      : undefined
    if (JSON.stringify(notice) === JSON.stringify(this.notice)) return
    this.notice = notice
    this.effects.redraw()
  }

  /** Applies the effective theme from `themeSetting` and `terminalTheme`. */
  showTheme() {
    setTheme(themeFor(this.themeSetting, this.terminalTheme))
  }

  /** Flips between dark and light themes and saves the preference as the web UI's toggle does: as
   * `system` whenever the chosen theme matches the terminal's, so that pressing `t` again goes back
   * to following the terminal. */
  #toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    this.themeSetting = next === themeFor('system', this.terminalTheme) ? 'system' : next
    this.showTheme()
    const v = this.view
    v.note = `${next} theme`
    this.#later(
      this.effects.saveTheme(this.themeSetting).catch((err: Error) => {
        v.error = `The theme couldn't be saved: ${err.message}`
        this.effects.redraw()
      }),
    )
  }

  #later(p: Promise<unknown>) {
    this.busy = Promise.all([this.busy, p])
  }

  #filesKey(k: string): boolean {
    const list = this.files!
    if (k === 'j' || k === 'down' || k === 'k' || k === 'up') {
      list.select(list.selected + (k === 'j' || k === 'down' ? 1 : -1))
      if (list.file !== undefined) this.view.goToFile(list.file)
    } else if (k === 'tab' || k === 'esc' || k === 'enter') this.focus = 'diff'
    else if (k === 'b') this.#toggleFiles()
    else return false
    return true
  }

  #pickerKey(k: string) {
    const p = this.picker!
    const done = p.key(k)
    if (done === 'pick' && p.list.file !== undefined) this.view.goToFile(p.list.file)
    if (done) this.picker = undefined
  }

  #toggleFiles() {
    if (this.files && this.focus === 'files') {
      this.files = undefined
      this.focus = 'diff'
      return
    }
    this.files ??= new FileList(this.patch)
    this.files.select(this.view.file)
    this.focus = 'files'
  }

  #openPicker() {
    this.picker = new Picker(this.patch)
    this.picker.filter()
  }

  /** Lazily imported images.ts module. */
  #lib?: typeof ImagesLib
  /** Binary image files whose inline PNG sides have already been kicked off. */
  #inlineLoaded = new WeakSet<FileDiff>()
  async #imageModule() {
    const m = (this.#lib ??= await import('./images.ts'))
    this.images ??= new m.Images()
    return m
  }

  async #loadInlineImage(f: FileDiff) {
    const { oldPicture, newPicture, cellsFor } = await this.#imageModule()
    const [old, nu] = await Promise.all([
      oldPicture(f, this.cwd),
      newPicture(f, this.cwd, this.view.canWrite),
    ])
    if (!this.graphics || !this.cell) return
    this.view.setImageRenderer({ images: this.images!, cell: this.cell, cellsFor })
    this.view.setInlineImage(f, { old, new: nu })
    this.effects.redraw()
  }

  async #send() {
    const v = this.view
    const e = v.editor!
    e.submitting = 'send'
    e.error = undefined
    this.effects.redraw()
    let error: string | undefined
    let sent = ''
    try {
      const p = v.payload()
      sent = `${p.file}:${p.lines![0]}`
      error = await this.effects.send(p)
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    e.submitting = undefined
    if (v.editor !== e) {
      if (error) v.error = `send failed: ${error.split('\n')[0]}`
      else v.note = `sent: ${sent}`
    } else if (error) v.sendFailed(error)
    else {
      v.closeEditor()
      v.note = `sent: ${sent}`
    }
    this.effects.redraw()
  }

  async #writeComment() {
    const v = this.view
    const e = v.editor!
    e.submitting = 'write'
    e.error = undefined
    this.effects.redraw()
    let error: string | undefined
    let written: { file: string; line: number } | undefined
    try {
      const input = v.writeComment()
      written = { file: input.file, line: input.afterLine }
      error = await this.effects.writeComment?.(input)
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    e.submitting = undefined
    if (v.editor !== e) {
      if (error) v.error = `comment failed: ${error.split('\n')[0]}`
      else v.note = `commented: ${written!.file}:${written!.line}`
    } else if (error) v.sendFailed(error)
    else {
      v.closeEditor()
      v.note = `commented: ${written!.file}:${written!.line}`
      await this.effects.refresh().catch(() => {})
      v.jumpToReviewLine(written!.file, written!.line + 1)
    }
    this.effects.redraw()
  }

  async #resolve() {
    const v = this.view
    const target = v.resolveTarget()
    if (typeof target === 'string') {
      v.message = target
      return this.effects.redraw()
    }
    try {
      const error = await this.effects.removeComment?.(
        target.file,
        target.line,
        target.lines,
      )
      if (error) v.error = error.split('\n')[0]!
      else {
        v.note = `resolved: ${target.file}:${target.line}`
        await this.effects.refresh().catch(() => {})
      }
    } catch (err) {
      v.error = (err instanceof Error ? err.message : String(err)).split('\n')[0]!
    }
    this.effects.redraw()
  }

  /** Opens the cursor's file and line in the editor, then runs the diff again to show the edits. */
  async #edit() {
    if (this.#editing) return
    const v = this.view
    const target = v.editTarget()
    if (typeof target === 'string') {
      v.message = target
      return this.effects.redraw()
    }
    this.#editing = true
    try {
      const error = await this.effects.edit(target.file, target.line)
      if (error) v.error = error.split('\n')[0]!
    } catch (err) {
      v.error = (err instanceof Error ? err.message : String(err)).split('\n')[0]!
    } finally {
      this.#editing = false
    }
    // Redraw as soon as the editor exits, since running the diff takes a moment.
    this.effects.redraw()
    await this.effects.refresh().catch(() => {})
    this.effects.redraw()
  }

  /** Toggles viewed state for the cursor's file or hunk, updates folds, and advances to the next
   * unviewed item when marking. Reads the cursor when run so queued toggles compose
   * sequentially. */
  async #toggleViewed(file: boolean) {
    const v = this.view
    const marks = v.marks!
    const row = v.cursorRow
    if (file ? row.file < 0 : row.hunk < 0) {
      v.message = file
        ? 'v marks the file the cursor is in: the diff has none'
        : 'V marks the hunk the cursor is in: use v for the file'
      return this.effects.redraw()
    }
    const was = { files: [...marks.files], hunks: [...marks.hunks] }
    try {
      const marked = await (file ? marks.toggleFile(row.file) : marks.toggleHunk(row.hunk))
      // Ignore if a refresh replaced the diff and its marks while toggling.
      if (v.marks !== marks) return
      v.showMarks(marks, was)
      if (marked) v.nextUnviewed(file)
    } catch (err) {
      if (v.marks === marks) v.showMarks(marks, was)
      const e = err as NodeJS.ErrnoException
      if (e.code) v.error = `The viewed marks couldn't be kept: ${e.message}`
      else v.message = e.message
    }
    this.effects.redraw()
  }

  /** Opens the inline comment box for the current mouse text selection, which is drawn as selected
   * while the box is open. */
  #commentOn(selection: TextSelection) {
    const cells = this.#selectedCells(this.#last!, selection)
    const d = this.rects.diff
    const [[y0, x0], [y1, , x1]] = [cells[0]!, cells.at(-1)!]
    this.view.openEditor(this.view.textTarget([x0 - d.x, y0 - d.y], [x1 - d.x, y1 - d.y]))
    if (this.view.editor?.canWrite) this.effects.preloadComment?.()
  }

  #copy(text: string) {
    this.effects.copy(text)
    const n = text.split('\n').length
    this.view.note = `copied ${n} line${n > 1 ? 's' : ''}`
  }

  // Mouse

  mouse(e: Extract<Input, { type: 'mouse' }>) {
    const v = this.view
    const { diff, files, modal, list } = this.rects
    const at = (r?: Rect) => !!r && inside(r, e.x, e.y)
    const p = this.#press
    match(e.kind)
      .with('wheel', () => {
        this.#selection = undefined
        if (this.picker && list) this.picker.list.scroll(e.button * WHEEL)
        else if (modal) return
        else if (at(files)) this.files!.scroll(e.button * WHEEL)
        else if (at(diff)) v.screen.scrollBy(e.button * WHEEL)
      })
      .with('down', () => {
        if (e.button !== 0) return
        this.#selection = undefined
        this.#press = undefined
        if (modal) return this.#modalClick(e.x, e.y)
        if (at(files)) {
          const i = this.files!.at(e.y - files!.y)
          if (i !== undefined) {
            this.files!.select(i)
            v.goToFile(this.files!.file!)
          }
          this.focus = 'files'
        } else if (at(diff)) {
          this.focus = 'diff'
          const [x, y] = [e.x - diff.x, e.y - diff.y]
          if (x === v.textWidth) {
            this.#press = { kind: 'scrollbar', x, y }
            return v.scrollTo(y)
          }
          if (v.editor) return
          const overText = !!v.textColumns(x, y)
          if (v.click(x, y))
            this.#press = { kind: overText ? 'text' : 'lines', x: e.x, y: e.y }
        }
      })
      .with('drag', () => {
        if (!p) return
        match(p.kind)
          .with('scrollbar', () => v.scrollTo(e.y - diff.y))
          .with('lines', () => v.drag(e.y - diff.y))
          .with('text', () => this.#select(this.#diffSelectable(), [p.x, p.y], [e.x, e.y]))
          .exhaustive()
      })
      .with('up', () => {
        this.#press = undefined
        const text = this.#selection && this.#selectedText(this.#last!)
        if (text) this.#copy(text)
      })
      .with('move', () => {})
      .exhaustive()
  }

  #modalClick(x: number, y: number) {
    const { modal, list } = this.rects
    if (this.picker && list && inside(list, x, y)) {
      const i = this.picker.list.at(y - list.y)
      if (i !== undefined) {
        this.picker.list.select(i)
        this.#pickerKey('enter')
      }
    } else if (!this.picker || !inside(modal!, x, y)) {
      this.picker = undefined
      this.help = false
    }
  }

  #diffSelectable(): Selectable {
    const r = this.rects.diff
    return {
      rect: r,
      source: true,
      columns: (x, y) =>
        this.view.textColumns(x - r.x, y - r.y)?.map((c) => c + r.x) as
          | [number, number]
          | undefined,
      continues: (y) => this.view.continues(y - r.y),
    }
  }

  #select(region: Selectable, anchor: [number, number], focus: [number, number]) {
    const cols = region.columns(...anchor)
    if (!cols || (anchor[0] === focus[0] && anchor[1] === focus[1])) return
    const r = region.rect
    const fy = Math.max(r.y, Math.min(r.y + r.h - 1, focus[1]))
    this.#selection = {
      region,
      cols,
      anchor,
      focus: [Math.max(cols[0], Math.min(cols[1] - 1, focus[0])), fy],
    }
  }

  /** Returns `[row, colStart, colEnd]` ranges for the text selection, expanded to include full
   * double-width characters. */
  #selectedCells(grid: Grid, s = this.#selection): [number, number, number][] {
    if (!s) return []
    const [a, b] =
      s.anchor[1] < s.focus[1] || (s.anchor[1] === s.focus[1] && s.anchor[0] <= s.focus[0])
        ? [s.anchor, s.focus]
        : [s.focus, s.anchor]
    const out: [number, number, number][] = []
    for (let y = a[1]; y <= b[1]; y++) {
      let c0 = y === a[1] ? a[0] : s.cols[0]
      let c1 = y === b[1] ? b[0] + 1 : s.cols[1]
      if (grid.ch[y * grid.width + c0] === '') c0--
      if (c1 < grid.width && grid.ch[y * grid.width + c1] === '') c1++
      if (c1 > c0) out.push([y, c0, c1])
    }
    return out
  }

  /** Extracts the selected text from `grid`, joining soft-wrapped rows without newlines. */
  #selectedText(grid: Grid): string {
    let out = ''
    for (const [y, c0, c1] of this.#selectedCells(grid)) {
      const text = grid.text(y, c0, c1).trimEnd()
      out += (out && !this.#selection!.region.continues(y) ? '\n' : '') + text
    }
    return out
  }

  selectedText() {
    return this.#last ? this.#selectedText(this.#last) : ''
  }

  // Drawing

  /** Lays out all active panes and modals and renders them into a new Grid. */
  draw(): Grid {
    const grid = new Grid(this.width, this.height)
    const body = this.height - 1
    const fw = this.files ? Math.min(36, Math.max(20, Math.floor(this.width / 4))) : 0
    const diff = { x: fw, y: 0, w: this.width - fw, h: body }
    this.rects = { diff }
    if (diff.w !== this.view.width || body !== this.view.height)
      this.view.resize(diff.w, body)
    if (this.graphics && this.cell) {
      if (this.#lib && this.images)
        this.view.setImageRenderer({
          images: this.images,
          cell: this.cell,
          cellsFor: this.#lib.cellsFor,
        })
      for (const [i] of this.view.screen.onScreen()) {
        const f = this.patch.files[this.view.rows[i]!.file]
        if (f?.binary && isImage(f.path) && !this.#inlineLoaded.has(f)) {
          this.#inlineLoaded.add(f)
          this.#later(this.#loadInlineImage(f))
        }
      }
    } else this.view.setImageRenderer(undefined)
    this.view.draw(grid, diff)
    const border = style(colors.gutterFg)
    if (this.files) {
      this.rects.files = { x: 0, y: 0, w: fw - 1, h: body }
      this.files.select(this.view.file)
      this.files.draw(grid, this.rects.files, colors.hunkBg)
      for (let y = 0; y < body; y++) grid.set(fw - 1, y, '│', border)
    }
    for (const [y, c0, c1] of this.#selectedCells(grid))
      grid.paint(c0, c1, y, colors.textSelBg)
    this.#drawStatus(grid)
    this.#drawNotice(grid, diff)
    this.#drawModal(grid)
    this.#last = grid
    return grid
  }

  /** Draws the active modal (help or picker) over a dimmed backdrop. */
  #drawModal(grid: Grid) {
    let r: Rect | undefined
    if (this.help) r = helpRect(this.width, this.height)
    else if (this.picker) r = this.picker.rect(this.width, this.height)
    if (!r) return
    this.rects.modal = r
    grid.dim(r)
    if (this.help) drawHelp(grid, r)
    else if (this.picker) {
      this.picker.draw(grid, r)
      this.rects.list = this.picker.listRect(r)
    }
  }

  /** Draws the view's message or error, or else the on-disk change notice, in a box floating at the
   * bottom-right of the diff. The box moves to the top-right when the cursor occupies the bottom
   * rows. */
  #drawNotice(grid: Grid, diff: Rect) {
    const { error, message } = this.view
    // A message is one piece of text wrapped to the box. The notice is a heading and a list.
    const said = error || message
    const text = new TextArea()
    text.insert(said)
    const all = said
      ? text
          .rows(diff.w - 6)
          .map(([from, to]) => text.chars.slice(from, to).join('').trimEnd())
      : this.notice
    if (!all) return
    const most = Math.max(1, Math.min(all.length, diff.h - 3))
    const lines = all.slice(0, most)
    if (all.length > most) lines[most - 1] = `and ${all.length - most + 1} more`
    const w = Math.min(diff.w - 2, Math.max(...lines.map(stringWidth)) + 4)
    const h = lines.length + 2
    const cursor = this.view.shown.findIndex((at) => at?.row === this.view.screen.cursor)
    const low = diff.y + diff.h - h
    const top = cursor >= 0 && diff.y + cursor >= low ? diff.y : low
    const r = { x: diff.x + diff.w - w - 2, y: top, w, h }
    if (r.x < diff.x || r.y < diff.y) return
    grid.frame(r, style(colors.fg, colors.hunkBg), style(colors.hunkFg, colors.hunkBg))
    lines.forEach((l, i) =>
      grid.print(
        r.x + 2,
        r.y + 1 + i,
        l,
        style(
          error ? colors.error : said || !i ? colors.fileFg : colors.fg,
          colors.hunkBg,
          said || !i ? BOLD : 0,
        ),
        r.x + r.w - 2,
      ),
    )
  }

  #drawStatus(grid: Grid) {
    const v = this.view
    const y = this.height - 1
    const st = style(colors.statusFg, colors.statusBg)
    // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
    grid.fill({ x: 0, y, w: this.width, h: 1 }, st)
    // Right-align the note, truncating trailing metadata first and the note second so active search
    // hints stay visible.
    const [at, find, rest] = v.status()
    const message = v.note
    const x = Math.max(
      find ? stringWidth(at + find) + 2 : 1,
      this.width - stringWidth(message) - 1,
    )
    const stop = message ? x - 2 : this.width
    const bright = style(colors.fg, colors.statusBg)
    let col = grid.print(0, y, at, st, stop)
    // Draw the search prompt cursor after the leading `/`.
    const typed = v.prompt && col + 1 + v.prompt.area.cursorAt(Infinity)[1]
    col = grid.print(col, y, find, bright, stop)
    grid.print(col, y, rest, st, stop)
    if (typed && typed < stop) grid.cursor(typed, y, style(colors.statusBg, colors.fg))
    if (message) grid.print(x, y, message, bright, this.width - 1)
  }
}
