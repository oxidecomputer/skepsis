/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/**
 * Viewed marks for the TUI. File marks are shared with the web UI (viewed.ts),
 * while hunk marks are shared with jjr (a terminal diff reviewer). A hunk
 * counts as viewed if it or its file is marked. A file counts as viewed if it
 * is marked or has at least one hunk and all of them are marked. These match
 * jjr's rules (src/viewed.rs and src/hunk_marks.rs in jjr) so both tools share
 * state.
 *
 * Hunk marks are stored in a log at `<hash>.hunks` beside viewed.ts's
 * `<hash>.viewed`. Each line records a mark or unmark and the UTC day number
 * (days since 1970-01-01):
 *
 *   +<hunk key> <day>
 *   -<hunk key> <day>
 *
 * Entries older than 30 days are dropped on read. A log that is mostly stale or
 * canceled entries is rewritten with only its marks.
 */

import { mkdir, readFile, rename, writeFile, appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { markViewed, unmarkViewed, viewedHashes, viewedPath } from './viewed.ts'

const KEEP_DAYS = 30

const today = () => Math.floor(Date.now() / 86_400_000)

const hunksPath = (cwd: string) => viewedPath(cwd).replace(/\.viewed$/, '.hunks')

/** Reads the hunk log, dropping entries older than KEEP_DAYS, and returns the
 *  active marks with the total line count. Malformed lines are skipped, and a
 *  non-UTF-8 file yields no marks. */
async function readLog(
  path: string,
): Promise<{ marks: Map<string, number>; lines: number }> {
  let text = ''
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))
  } catch {
    // missing, or not text
  }
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const marks = new Map<string, number>()
  for (const line of lines) {
    const at = line.indexOf(' ')
    const day = line.slice(at + 1).replace(/\r$/, '')
    if (at < 0 || !/^[+-]?\d+$/.test(day)) continue
    const key = line.slice(1, at)
    if (line[0] === '+') marks.set(key, Number(day))
    else if (line[0] === '-') marks.delete(key)
  }
  const now = today()
  for (const [key, day] of marks) if (now - day > KEEP_DAYS) marks.delete(key)
  return { marks, lines: lines.length }
}

/** Returns the hunk keys marked viewed in the diffs shown in `cwd`. */
async function loadHunkMarks(cwd: string): Promise<Set<string>> {
  const path = hunksPath(cwd)
  const { marks, lines } = await readLog(path)
  if (lines > 2 * marks.size + 100) {
    // Write to a sibling temp file and rename so readers never see a partial
    // file. A concurrent append during compaction is lost, which drops at most
    // that mark.
    const tmp = `${path}.${process.pid}.tmp`
    const text = [...marks].map(([key, day]) => `+${key} ${day}\n`).join('')
    await writeFile(tmp, text)
      .then(() => rename(tmp, path))
      .catch(() => {})
  }
  return new Set(marks.keys())
}

/** File identifier for viewed.ts (if present) together with its hunk keys. */
export interface MarkedFile {
  key?: { path: string; hash: string }
  hunks: string[]
}

export class Marks {
  #cwd: string
  /** Map of file path to viewed content hashes. */
  #files: Map<string, Set<string>>
  #hunks: Set<string>

  private constructor(cwd: string, files: Map<string, Set<string>>, hunks: Set<string>) {
    this.#cwd = cwd
    this.#files = files
    this.#hunks = hunks
  }

  /** Loads the marks kept for the diffs shown in `cwd`. */
  static async load(cwd: string): Promise<Marks> {
    const [files, hunks] = await Promise.all([viewedHashes(cwd), loadHunkMarks(cwd)])
    return new Marks(cwd, files, hunks)
  }

  #fileMarked(f: MarkedFile): boolean {
    return !!f.key && !!this.#files.get(f.key.path)?.has(f.key.hash)
  }

  fileViewed(f: MarkedFile): boolean {
    return (
      this.#fileMarked(f) ||
      (f.hunks.length > 0 && f.hunks.every((k) => this.#hunks.has(k)))
    )
  }

  hunkViewed(f: MarkedFile, hunk: number): boolean {
    return this.#hunks.has(f.hunks[hunk]!) || this.#fileMarked(f)
  }

  /** Toggles a hunk's viewed mark and returns whether it is viewed
   *  afterward. */
  async toggleHunk(f: MarkedFile, hunk: number): Promise<boolean> {
    const key = f.hunks[hunk]!
    if (!this.hunkViewed(f, hunk)) {
      await this.#setHunks([key], true)
      // Once all hunks are marked, mark the file too, as `v` marks it, so the
      // web UI also treats it as viewed.
      if (f.key && this.fileViewed(f)) await this.#setFile(f.key, true)
      return true
    }
    // Unmark the whole file and mark every other hunk individually so only this
    // hunk becomes unviewed.
    if (this.#fileMarked(f)) {
      await this.#setHunks(
        f.hunks.filter((k, i) => i !== hunk && !this.#hunks.has(k)),
        true,
      )
      await this.#setFile(f.key!, false)
    }
    await this.#setHunks([key], false)
    return false
  }

  /** Marks a file viewed, or unmarks the file and all its hunks so the whole
   *  file opens. Returns whether it is viewed afterward. */
  async toggleFile(f: MarkedFile): Promise<boolean> {
    if (this.fileViewed(f)) {
      if (this.#fileMarked(f)) await this.#setFile(f.key!, false)
      await this.#setHunks(
        f.hunks.filter((k) => this.#hunks.has(k)),
        false,
      )
      return false
    }
    if (!f.key) throw new Error("this file's diff header has no key to mark it by")
    await this.#setFile(f.key, true)
    return true
  }

  async #setFile({ path, hash }: { path: string; hash: string }, viewed: boolean) {
    if (viewed) {
      await markViewed(this.#cwd, path, hash)
      if (!this.#files.has(path)) this.#files.set(path, new Set())
      this.#files.get(path)!.add(hash)
    } else {
      await unmarkViewed(this.#cwd, path, hash)
      this.#files.get(path)?.delete(hash)
    }
  }

  /** Appends mark/unmark lines for `keys` in one write so concurrent writers do
   *  not interleave or overwrite each other's entries. */
  async #setHunks(keys: string[], viewed: boolean) {
    if (!keys.length) return
    const path = hunksPath(this.#cwd)
    const day = today()
    await mkdir(dirname(path), { recursive: true })
    await appendFile(
      path,
      keys.map((key) => `${viewed ? '+' : '-'}${key} ${day}\n`).join(''),
    )
    for (const key of keys) {
      if (viewed) this.#hunks.add(key)
      else this.#hunks.delete(key)
    }
  }
}
