/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Viewed state for a patch's files and hunks, backed by core/marks.ts. Loaded after the first frame
// so disk reads never delay initial rendering.
import { extractFileHashes, normalizeJjRenames } from '../core/diff.ts'
import { Marks, type MarkedFile } from '../core/marks.ts'
import { hunkKeysForFile, type Patch } from './patch.ts'

export class PatchMarks {
  /** Whether each file and each hunk of the patch is viewed. */
  files: boolean[] = []
  hunks: boolean[] = []
  #patch: Patch
  #marked: MarkedFile[]
  #store: Marks

  private constructor(patch: Patch, marked: MarkedFile[], store: Marks) {
    this.#patch = patch
    this.#marked = marked
    this.#store = store
    this.#update()
  }

  /** Loads the viewed marks kept in `cwd` for `patch`. File keys are the ones the web UI gives
   * them, derived from the patch as the server would serve it (via normalizeJjRenames and
   * extractFileHashes), whose file names match parsePatch's. */
  static async load(patch: Patch, cwd: string, interdiff = false): Promise<PatchMarks> {
    const hashes = extractFileHashes(normalizeJjRenames(patch.text), interdiff)
    const marked = patch.files.map((f): MarkedFile => {
      // The web UI keys a file by its new blob, and a file that `git log -p` repeats by its last
      // entry's. Here each entry uses its own newBlob so `v` marks only that entry.
      const hash = (!interdiff && f.newBlob) || hashes[f.path]
      return {
        key: hash === undefined ? undefined : { path: f.path, hash },
        hunks: hunkKeysForFile(patch, f),
      }
    })
    return new PatchMarks(patch, marked, await Marks.load(cwd))
  }

  /** Maps viewed state from `before` onto this replacement patch, matching files by path and hunks
   * by hunk key. */
  viewedIn(before: PatchMarks): { files: boolean[]; hunks: boolean[] } {
    const files = new Set(
      before.#patch.files.filter((_, i) => before.files[i]).map((f) => f.path),
    )
    const hunks = new Set(
      before.#marked.flatMap((f, i) =>
        f.hunks.filter((_, j) => before.hunks[before.#patch.files[i]!.hunks[j]!]),
      ),
    )
    return {
      files: this.#patch.files.map((f) => files.has(f.path)),
      hunks: this.#patch.hunks.map((h) =>
        hunks.has(this.#marked[h.file]!.hunks[h.indexInFile]!),
      ),
    }
  }

  #update() {
    const store = this.#store
    this.files = this.#marked.map((f) => store.fileViewed(f))
    this.hunks = this.#patch.hunks.map((h) =>
      store.hunkViewed(this.#marked[h.file]!, h.indexInFile),
    )
  }

  /** Toggles hunk `h`'s viewed mark and returns its new viewed state. */
  async toggleHunk(h: number): Promise<boolean> {
    const f = this.#patch.hunks[h]!.file
    try {
      return await this.#store.toggleHunk(
        this.#marked[f]!,
        this.#patch.hunks[h]!.indexInFile,
      )
    } finally {
      this.#update()
    }
  }

  /** Marks file `f` viewed, or unmarks it and its hunks. Returns its new viewed state. */
  async toggleFile(f: number): Promise<boolean> {
    try {
      return await this.#store.toggleFile(this.#marked[f]!)
    } finally {
      this.#update()
    }
  }
}
