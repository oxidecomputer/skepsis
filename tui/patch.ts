/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Lightweight git patch parser: `diff --git` starts a file, `@@` starts a hunk, and old/new line
// numbers are counted from hunk headers. Line pairing and word diffs live in emphasis.ts.
import type { CommentSyntax } from '../shared/reviewComments.ts'
import { diffGitPaths, unquote } from '../core/gitPaths.ts'
import { DEFAULT_TAB_SIZE } from '../shared/types.ts'
import { stringWidth } from './width.ts'

export type Side = 'old' | 'new'
export type LineKind = 'ctx' | 'add' | 'del' | 'note'

export interface Line {
  kind: LineKind
  /** Line content without leading ` `, `+`, or `-`, with tabs expanded to `tabSize` stops
   * (--tab-size). */
  text: string
  old: number // 0 where the line has no old side
  new: number // 0 where the line has no new side
  /** Syntax spans populated by highlight.ts as flat [end, color, attr] triples (attr holds bold,
   * italic, and underline bits). */
  syntax?: number[]
  /** Within-line changed ranges populated by emphasis.ts as alternating start and end offsets. */
  emphasis?: number[]
}

export interface Hunk {
  indexInFile: number
  header: string
  lines: Line[]
  file: number
  /** [start, end] offsets of the hunk body in `Patch.text`, after the header and including line
   * breaks. */
  content: [number, number]
  /** Prefix columns (`+`, `-`, space) per line, one per parent: 1 normally, or 2 or more in a
   * merge's combined diff (`diff --cc`). */
  columns: number
}

export interface FileDiff {
  reviewSyntaxes?: CommentSyntax[]
  path: string
  /** `old → new` for a rename, else the path. */
  label: string
  oldPath: string
  deleted?: boolean
  /** [start, end] offsets of this file's section in `Patch.text`, starting at `diff --git`. */
  range: [number, number]
  /** Indices into Patch.hunks. */
  hunks: number[]
  /** True for binary files (no diff lines in the patch). */
  binary?: boolean
  /** Mode header lines, shown as notes for mode-only changes or empty added/deleted files. */
  modes?: string[]
  /** The old and new sides' blob ids, from the `index` line. */
  oldBlob?: string
  newBlob?: string
  /** Non-diff lines before this file's header and after the previous file's last hunk (such as
   * commit headers in `git log -p`, or `--stat` output). */
  before?: string[]
}

export interface Patch {
  /** Raw patch text with ANSI color codes stripped. */
  text: string
  files: FileDiff[]
  hunks: Hunk[]
  /** Text after the last file's last hunk. */
  after?: string[]
  /** Tab stop width used to expand tabs in line text. */
  tabSize: number
  /** Digit width of the widest line number (minimum 5), used to size gutters. */
  digits: number
}

export function expandTabs(s: string, tabSize: number): string {
  if (!s.includes('\t')) return s
  let out = ''
  for (const part of s.split('\t').slice(0, -1))
    out += part + ' '.repeat(tabSize - (stringWidth(out + part) % tabSize))
  return out + s.slice(s.lastIndexOf('\t') + 1)
}

/** Matches ANSI SGR codes (for example from `git diff --color-moved`). */
// oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
const ANSI = /\x1b\[[0-9;:]*m/g

export function parsePatch(text: string, tabSize = DEFAULT_TAB_SIZE): Patch {
  const source = text.includes('\x1b[') ? text.replace(ANSI, '') : text
  const patch: Patch = { text: source, files: [], hunks: [], tabSize, digits: 4 }
  let most = 0
  let file: FileDiff | undefined
  let hunk: Hunk | undefined
  let last: Hunk | undefined
  let outside: string[] = []
  // Current line numbers and remaining line counts from the hunk header.
  let [oldNo, newNo, oldLeft, newLeft] = [0, 0, 0, 0]
  const content = (h: Hunk, line: string) => {
    if (line.startsWith('\\'))
      return h.lines.push({ kind: 'note', text: line, old: 0, new: 0 })
    const { columns } = h
    const prefix = line.slice(0, columns)
    const kind: LineKind = prefix.includes('+')
      ? 'add'
      : prefix.includes('-')
        ? 'del'
        : 'ctx'
    h.lines.push({
      kind,
      text: expandTabs(line.slice(columns), tabSize),
      // Combined diffs number lines only on the merged (new) side. Each parent has its own
      // numbering and contributes only some of the lines.
      old: kind === 'add' || columns > 1 ? 0 : oldNo++,
      new: kind === 'del' ? 0 : newNo++,
    })
    most = Math.max(most, oldNo - 1, newNo - 1)
    if (prefix[0] !== '+') oldLeft--
    if (!prefix.includes('-')) newLeft--
    if (oldLeft <= 0 && newLeft <= 0) hunk = undefined
  }
  for (let start = 0; start < source.length;) {
    const at = start
    let end = source.indexOf('\n', start)
    if (end < 0) end = source.length
    let line = source.slice(start, end)
    start = Math.min(end + 1, source.length)
    if (line.endsWith('\r')) line = line.slice(0, -1)
    // End the hunk early on a non-hunk line if the hunk header counts were wrong.
    if (hunk && line !== '' && !' +-\\'.includes(line[0]!)) hunk = undefined
    if (file && (hunk || !outside.length)) file.range[1] = start
    if (hunk) hunk.content[1] = start

    const header = /^diff (--git|--cc|--combined) (.*)$/.exec(line)
    if (header) {
      const [oldPath, path] =
        header[1] === '--git'
          ? diffGitPaths(header[2]!)
          : [unquote(header[2]!), unquote(header[2]!)]
      file = { path, oldPath, label: path, hunks: [], range: [at, start] }
      if (outside.length) [file!.before, outside] = [outside, []]
      patch.files.push(file!)
      hunk = last = undefined
      continue
    }
    if (hunk) {
      content(hunk, line)
      continue
    }
    if (!file) {
      outside.push(line)
      continue
    }
    // Standard `@@ -1,2 +1,3 @@`, or extra `@` and `-` ranges for each parent in a merge.
    const counts = /^(@@+) -(\d+)(?:,(\d+))? (?:-\d+(?:,\d+)? )*\+(\d+)(?:,(\d+))? @@/.exec(
      line,
    )
    if (counts && !outside.length) {
      ;[oldNo, oldLeft, newNo, newLeft] = [
        Number(counts[2]),
        Number(counts[3] ?? 1),
        Number(counts[4]),
        Number(counts[5] ?? 1),
      ]
      hunk = last = {
        indexInFile: file.hunks.length,
        header: line,
        lines: [],
        file: patch.files.length - 1,
        content: [start, start],
        columns: counts[1]!.length - 1,
      }
      file.hunks.push(patch.hunks.length)
      patch.hunks.push(hunk)
      if (oldLeft <= 0 && newLeft <= 0) hunk = undefined
      continue
    }
    if (last && line[0] === '\\' && !outside.length) {
      content(last, line)
      last.content[1] = start
      continue
    }
    // Hand-edited patches can have extra +/- lines past the header's count, separated by blank
    // lines. Reopen the hunk until a non-hunk line appears.
    if (
      last &&
      outside.every((l) => l === '') &&
      /^[-+]/.test(line) &&
      !/^(\+\+\+|---) /.test(line)
    ) {
      for (const blank of outside) content(last, blank)
      content(last, line)
      ;[hunk, outside, oldLeft, newLeft] = [last, [], Infinity, Infinity]
      last.content[1] = start
      continue
    }
    if (last || outside.length) {
      // Lines after a file's last hunk (such as the next commit header in `git log -p`).
      outside.push(line)
      continue
    }
    // Between a file's header and its first hunk: index, mode, rename, and +++ lines.
    const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line)
    if (index) [file.oldBlob, file.newBlob] = [index[1], index[2]]
    if (line.startsWith('rename from ')) file.oldPath = unquote(line.slice(12))
    if (line.startsWith('rename to ')) file.path = unquote(line.slice(10))
    if (line.startsWith('deleted file mode')) file.deleted = true
    if (/^(old|new|new file|deleted file) mode /.test(line)) (file.modes ??= []).push(line)
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true
    file.label = file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path
  }
  if (outside.length) patch.after = outside
  patch.digits = Math.max(4, String(most).length)
  return patch
}

const fileHunkKeys = new WeakMap<FileDiff, string[]>()

/** Computes and caches viewed-mark keys for all hunks in `f` in a single pass, matching jjr's
 * `hunk_key` (jjr/src/viewed.rs): the first 8 bytes (16 hex chars) of SHA-256 over the file path
 * (the old path for a deleted file), the count of preceding identical hunks in the file, and the
 * raw hunk body. */
export function hunkKeysForFile(patch: Patch, f: FileDiff): string[] {
  let keys = fileHunkKeys.get(f)
  if (keys) return keys
  const { createHash } = process.getBuiltinModule('node:crypto')
  const path = f.deleted ? f.oldPath : f.path
  const seen = new Map<string, number>()
  keys = f.hunks.map((hi) => {
    const own = patch.text.slice(...patch.hunks[hi]!.content)
    const alike = seen.get(own) ?? 0
    seen.set(own, alike + 1)
    return createHash('sha256')
      .update(`${path}\n${alike}\n`)
      .update(own)
      .digest('hex')
      .slice(0, 16)
  })
  fileHunkKeys.set(f, keys)
  return keys
}

/** Returns a single hunk's cached viewed-mark key. */
export function hunkKey(patch: Patch, h: Hunk): string {
  const f = patch.files[h.file]!
  return hunkKeysForFile(patch, f)[h.indexInFile]!
}
