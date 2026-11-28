/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Whole-file syntax highlighting after the first frame. Reads each file's old and new contents by
// blob ID from a single long-lived `git cat-file --batch` process, falling back to disk for
// working-tree new sides without a blob. Upgrades files one at a time, prioritizing visible files
// and then proximity to the cursor. Imported lazily on first use.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { withContainedFile } from '../core/containedFile.ts'
import { langOf, load, upgrade } from './highlight.ts'
import type { FileDiff, Patch } from './patch.ts'
import { theme, type ThemeName } from './theme.ts'
import type { View } from './view.ts'

/** Size and line-length caps for whole-file highlighting. Larger contents, or ones with a line
 * longer than MAX_LINE as minified code has, are skipped: lexing 512 KB of TSX takes 4–11 ms. */
const MAX_BYTES = 512 * 1024
const MAX_LINE = 2000
/** Maximum size in bytes for inline image blobs and disk reads. */
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024

/** Locates the repository root for `cwd` and, in jj repos, its backing git directory (which lives
 * inside `.jj` for non-colocated repos). */
function repoOf(cwd: string): { root: string; gitDir?: string } {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const repo = join(dir, '.jj', 'repo')
    if (existsSync(repo))
      try {
        // In secondary jj workspaces, .jj/repo is a file pointing to the main workspace's repo dir.
        const store = statSync(repo).isFile()
          ? join(resolve(dir, '.jj', readFileSync(repo, 'utf8').trim()), 'store')
          : join(repo, 'store')
        const target = readFileSync(join(store, 'git_target'), 'utf8').trim()
        return { root: dir, gitDir: resolve(store, target) }
      } catch {
        return { root: dir }
      }
    if (existsSync(join(dir, '.git'))) return { root: dir }
    if (dirname(dir) === dir) return { root: resolve(cwd) }
  }
}

/** Casts a stdio stream to access ref()/unref() so idle pipes do not keep Node alive. */
const handle = (pipe: unknown) => pipe as { ref(): void; unref(): void }

/** Reads git blobs in FIFO order from lazily spawned `git cat-file --batch-check` and `--batch`
 * processes, checking object type and size before streaming any blob bytes. */
class Blobs {
  #repo: { root: string; gitDir?: string }
  #checkProc?: ChildProcess
  #checkDead = false
  #checkWaiting: ((info: { type: string; size: number } | undefined) => void)[] = []
  #checkOut = ''
  #proc?: ChildProcess
  #dead = false
  #waiting: ((data: Buffer | undefined) => void)[] = []
  #chunks: Buffer[] = []
  #buffered = 0
  #expected?: { nl: number; type: string; end: number }

  constructor(cwd: string) {
    this.#repo = repoOf(cwd)
  }

  get root() {
    return this.#repo.root
  }

  async get(id: string, maxBytes: number): Promise<Buffer | undefined> {
    if (this.#dead || this.#checkDead || !/^[0-9a-f]+$/.test(id)) return undefined
    const info = await this.#check(id)
    if (!info || info.type !== 'blob' || info.size > maxBytes) return undefined
    return new Promise((done) => {
      const proc = this.#start()
      // Keep the event loop alive only while a blob request is pending.
      if (!this.#waiting.length) handle(proc.stdout).ref()
      this.#waiting.push(done)
      proc.stdin!.write(`${id}\n`)
    })
  }

  #check(id: string): Promise<{ type: string; size: number } | undefined> {
    return new Promise((done) => {
      const proc = this.#startCheck()
      if (!this.#checkWaiting.length) handle(proc.stdout).ref()
      this.#checkWaiting.push(done)
      proc.stdin!.write(`${id}\n`)
    })
  }

  #spawnGit(args: string[]): ChildProcess {
    const { root, gitDir } = this.#repo
    const proc = spawn('git', args, {
      cwd: root,
      env: gitDir ? { ...process.env, GIT_DIR: gitDir } : process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    proc.unref()
    handle(proc.stdin).unref()
    return proc
  }

  #startCheck(): ChildProcess {
    if (this.#checkProc) return this.#checkProc
    const proc = (this.#checkProc = this.#spawnGit(['cat-file', '--batch-check']))
    const end = () => {
      this.#checkDead = true
      for (const done of this.#checkWaiting.splice(0)) done(undefined)
    }
    proc.on('error', end).on('close', end)
    proc.stdin!.on('error', end)
    proc.stdout!.on('data', (chunk: Buffer) => this.#readCheck(chunk))
    return proc
  }

  #readCheck(chunk: Buffer) {
    this.#checkOut += chunk.toString('latin1')
    for (;;) {
      const nl = this.#checkOut.indexOf('\n')
      if (nl < 0) return
      const line = this.#checkOut.slice(0, nl)
      this.#checkOut = this.#checkOut.slice(nl + 1)
      const [, type, size] = line.split(' ')
      const info =
        type && size !== undefined && /^\d+$/.test(size)
          ? { type, size: Number(size) }
          : undefined
      this.#checkWaiting.shift()?.(info)
      if (!this.#checkWaiting.length) handle(this.#checkProc!.stdout).unref()
    }
  }

  #start(): ChildProcess {
    if (this.#proc) return this.#proc
    const proc = (this.#proc = this.#spawnGit(['cat-file', '--batch']))
    const end = () => {
      this.#dead = true
      for (const done of this.#waiting.splice(0)) done(undefined)
    }
    proc.on('error', end).on('close', end)
    proc.stdin!.on('error', end)
    proc.stdout!.on('data', (chunk: Buffer) => this.#read(chunk))
    return proc
  }

  /** Parses `git cat-file --batch` responses without quadratic Buffer.concat copies across chunks. */
  #read(chunk: Buffer) {
    this.#chunks.push(chunk)
    this.#buffered += chunk.length
    for (;;) {
      if (!this.#expected) {
        const joined =
          this.#chunks.length === 1
            ? this.#chunks[0]!
            : Buffer.concat(this.#chunks, this.#buffered)
        const nl = joined.indexOf(10)
        if (nl < 0) {
          this.#chunks = [joined]
          return
        }
        const [, type = '', size] = joined.toString('latin1', 0, nl).split(' ')
        const end = size === undefined ? nl : nl + 1 + Number(size)
        this.#chunks = [joined]
        this.#expected = { nl, type, end }
      }
      if (this.#buffered <= this.#expected.end) return
      const joined =
        this.#chunks.length === 1
          ? this.#chunks[0]!
          : Buffer.concat(this.#chunks, this.#buffered)
      const { nl, type, end } = this.#expected
      this.#expected = undefined
      const data = joined.subarray(nl + 1, end)
      const rest = joined.subarray(end + 1)
      this.#chunks = rest.length ? [rest] : []
      this.#buffered = rest.length
      this.#waiting.shift()?.(type === 'blob' ? data : undefined)
      if (!this.#waiting.length) handle(this.#proc!.stdout).unref()
    }
  }
}

/** Returns `id` unless it is missing or all zeros (absent side). */
const blobKey = (id: string | undefined) => (id && !/^0+$/.test(id) ? id : undefined)

const blobsIn = new Map<string, Blobs>()
const blobsAt = (cwd: string) =>
  blobsIn.get(cwd) ?? blobsIn.set(cwd, new Blobs(cwd)).get(cwd)!

/** Reads git blob `id` in the repository at `cwd` if it is at most `maxBytes`, or undefined. */
export const blob = (id: string | undefined, cwd: string, maxBytes = MAX_BYTES) => {
  const key = blobKey(id)
  return key ? blobsAt(cwd).get(key, maxBytes) : Promise.resolve(undefined)
}

/** Returns the repository root for `cwd` that patch paths are relative to. */
export const repoRoot = (cwd: string) => blobsAt(cwd).root

/** Reads `path` only if it is a regular file of at most 16 MB, avoiding blocking indefinitely on
 * FIFOs or device files. */
export function readRegular(path: string): Buffer | undefined {
  try {
    const s = statSync(path)
    return s.isFile() && s.size <= 16 * 1024 * 1024 ? readFileSync(path) : undefined
  } catch {
    return undefined
  }
}

/** Reads `relPath` under `root` only if it is a regular file within `root` (no `..` escape, no
 * symlinks, no FIFOs/devices) of at most `maxBytes`. */
export async function readContainedRegular(
  root: string,
  relPath: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  try {
    return await withContainedFile(root, relPath, 'read', async (fh) => {
      const { size } = await fh.stat()
      if (size > maxBytes) return undefined
      const buf = Buffer.allocUnsafe(size + 1)
      let total = 0
      while (total < buf.length) {
        // oxlint-disable-next-line no-await-in-loop -- bounded sequential read from open fd
        const { bytesRead } = await fh.read(buf, total, buf.length - total, null)
        if (bytesRead === 0) return buf.subarray(0, total)
        total += bytesRead
      }
      return undefined
    })
  } catch {
    return undefined
  }
}

/** Decodes `data` as UTF-8 text if it is non-binary and within MAX_BYTES and MAX_LINE. */
function text(data: Buffer | undefined): string | undefined {
  if (!data || data.length > MAX_BYTES || data.includes(0)) return undefined
  const s = data.toString('utf8')
  return s.split('\n').some((l) => l.length > MAX_LINE) ? undefined : s
}

/** Background whole-file highlighting queue for a view, ordered by visibility and distance from the
 * cursor. Folded files wait until they are opened. Binary files and files with no lexer are
 * skipped. */
export class Upgrades {
  #view: View
  #cwd: string
  #redraw: () => void
  /** Deduplicated SKEPSIS_TRACE timing callback. */
  #mark: (name: string) => void
  /** Whether the diff ends at the working copy and may fall back to disk reads. */
  #workingCopy: boolean
  /** Theme last used to highlight each file, so theme changes trigger re-highlighting. */
  #done = new WeakMap<FileDiff, ThemeName>()
  /** Cached file text promises keyed by blob ID so unchanged files survive refreshes. */
  #texts = new Map<string, Promise<string | undefined>>()
  /** Resolved entries from `#texts`, used for synchronous pre-draw upgrades. */
  #read = new Map<string, string | undefined>()
  #patch?: Patch
  #running?: Promise<void>

  constructor(
    view: View,
    cwd: string,
    redraw: () => void,
    mark: (name: string) => void = () => {},
    workingCopy = false,
  ) {
    this.#view = view
    this.#cwd = cwd
    this.#redraw = redraw
    this.#workingCopy = workingCopy
    const marked = new Set<string>()
    this.#mark = (name) => {
      if (!marked.has(name)) mark(name)
      marked.add(name)
    }
  }

  /** Starts the background upgrade loop unless it is running. Resolves when all eligible files are
   * done. */
  kick(): Promise<void> {
    return (this.#running ??= this.#loop().finally(() => (this.#running = undefined)))
  }

  async #loop() {
    for (let next = this.#next(); next; next = this.#next()) {
      if (!next.shown) this.#mark('upgraded-screen')
      // oxlint-disable-next-line no-await-in-loop -- one file at a time, nearest the screen first
      await this.#upgrade(next.file)
      // oxlint-disable-next-line no-await-in-loop -- input goes first between files
      await new Promise(setImmediate)
    }
    this.#mark('upgraded-screen')
    this.#mark('upgraded')
  }

  /** Picks the next unhighlighted file: visible on screen first, then nearest to the cursor. */
  #next(): { file: number; shown: boolean } | undefined {
    const { patch: p, screen: s } = this.#view
    if (p !== this.#patch) {
      const ids = new Set(p.files.flatMap((f) => [f.oldBlob, f.newBlob]))
      for (const id of this.#texts.keys())
        if (!ids.has(id)) {
          this.#texts.delete(id)
          this.#read.delete(id)
        }
      this.#patch = p
    }
    const shown = [...s.onScreen()].map(([i]) => i)
    const [top, bottom] = [shown[0] ?? 0, shown.at(-1) ?? 0]
    let best: { file: number; shown: boolean } | undefined
    let nearest = Infinity
    p.files.forEach((f, fi) => {
      if (this.#done.get(f) === theme || f.binary || !langOf(f.path) || s.foldedFiles[fi])
        return
      if (f.hunks.every((h) => s.foldedHunks[h])) return
      const [a, b] = s.files[fi]!
      const d =
        b >= top && a <= bottom
          ? -1
          : Math.min(Math.abs(a - s.cursor), Math.abs(b - s.cursor))
      if (d < nearest) [best, nearest] = [{ file: fi, shown: d < 0 }, d]
    })
    return best
  }

  async #upgrade(fi: number) {
    const p = this.#view.patch
    const f = p.files[fi]!
    this.#done.set(f, theme)
    if (f.hunks.some((h) => p.hunks[h]!.lines.some((l) => l.text.length > MAX_LINE))) return
    const [contents] = await Promise.all([
      Promise.all([
        this.#text(f.oldBlob),
        this.#text(f.newBlob, !f.deleted && this.#workingCopy ? f.path : undefined),
      ]),
      load([langOf(f.path)]),
    ])
    if (this.#view.patch !== p) return
    const changed = new Set(upgrade(p, fi, contents) ?? [])
    const v = this.#view
    if (
      changed.size &&
      [...v.screen.onScreen()].some(([i]) => changed.has(v.rows[i]!.hunk))
    )
      this.#redraw()
  }

  /** Synchronously upgrades file `fi` before drawing if its blobs are already cached from an
   * earlier patch, avoiding a flash of hunk-only colors. */
  now(fi: number) {
    const p = this.#view.patch
    const f = p.files[fi]!
    const ids = [f.oldBlob, f.newBlob].map(blobKey)
    if (this.#done.get(f) === theme || !ids.some(Boolean)) return
    if (!ids.every((id) => id === undefined || this.#read.has(id))) return
    const contents = ids.map((id) => id && this.#read.get(id)) as [
      string | undefined,
      string | undefined,
    ]
    if (upgrade(p, fi, contents)) this.#done.set(f, theme)
  }

  /** Loads a side's text from git by `blobId`, falling back to `path` on disk for working-tree
   * files (`upgrade` verifies hunk lines match before using it). */
  #text(blobId: string | undefined, path?: string): Promise<string | undefined> {
    const id = blobKey(blobId)
    let t = id && this.#texts.get(id)
    if (!t) {
      const root = blobsAt(this.#cwd).root
      const allowDisk = path !== undefined && !(blobId && /^0+$/.test(blobId))
      const disk = () =>
        allowDisk ? readContainedRegular(root, path, MAX_BYTES) : Promise.resolve(undefined)
      t = blob(id, this.#cwd, MAX_BYTES).then(async (data) => text(data ?? (await disk())))
      if (id) {
        this.#texts.set(id, t)
        void t.then((value) => this.#texts.has(id) && this.#read.set(id, value))
      }
    }
    return t
  }
}
