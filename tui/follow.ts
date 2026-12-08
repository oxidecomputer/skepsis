/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Re-runs the diff or reads the patch again for manual refresh (`r`), and for periodic polling while
// the diff ends at the working copy or is a patch file (matching the web UI). A refresh replaces the patch in place and reloads marks; a poll only
// displays a change notice until the user presses `r`.
import { getDiff, normalizeJjRenames, patchHash } from '../core/diff.ts'
import { getGeneratedFiles } from '../core/generated.ts'
import type { DiffSource } from '../shared/types.ts'
import { type App, changedFiles } from './app.ts'
import { PatchMarks } from './marks.ts'
import { parsePatch } from './patch.ts'
import { parseDisplayPatch } from './payload.ts'

export class Follow {
  #app: App
  #source: DiffSource
  #cwd: string
  #tabSize: number
  /** Hash of the patch shown (`#hash`) and of the last polled output (`#polled`). */
  #hash: string
  #polled: string
  #queue: Promise<unknown> = Promise.resolve()
  #checking?: Promise<void>

  /** `shown` is the text of the patch shown, from `source` or stdin. */
  constructor(app: App, source: DiffSource, cwd: string, tabSize: number, shown: string) {
    this.#app = app
    this.#source = source
    this.#cwd = cwd
    this.#tabSize = tabSize
    // Normalize jj renames like getDiff so a piped diff hashes identically.
    this.#hash = this.#polled = patchHash(
      source.vcs === 'jj' ? normalizeJjRenames(shown) : shown,
    )
  }

  /** Re-runs the diff and updates the view if the patch changed, returning whether it changed.
   * Queued behind any in-flight run so the displayed diff reflects the latest state. */
  refresh(): Promise<boolean> {
    const run = this.#queue.then(() => this.#run(true))
    this.#queue = run.catch(() => {})
    return run
  }

  /** Runs the diff. Applies the new patch when `apply` is true, or else updates the change
   * notice. */
  async #run(apply: boolean): Promise<boolean> {
    const { patch: text } = await getDiff(this.#source, this.#cwd)
    const hash = patchHash(text)
    if (hash === this.#hash || !apply) {
      // Only notify the app when the polled hash differs from the previous poll.
      const changed = hash !== this.#hash
      if (hash !== this.#polled)
        this.#app.changed(changed ? parsePatch(text, this.#tabSize) : undefined)
      this.#polled = hash
      return false
    }
    const patch = await parseDisplayPatch(
      text,
      this.#tabSize,
      this.#cwd,
      this.#app.view.canWrite,
    )
    if (!changedFiles(this.#app.view.patch, patch).length) {
      this.#hash = this.#polled = hash
      this.#app.changed(undefined)
      return false
    }
    this.#hash = this.#polled = hash
    const [marks, generated] = await Promise.all([
      PatchMarks.load(
        patch,
        this.#cwd,
        this.#source.vcs !== null && this.#source.interdiff,
      ).catch(() => undefined),
      getGeneratedFiles(
        this.#cwd,
        patch.files.map((f) => f.path),
      ).catch(() => []),
    ])
    this.#app.update(patch, marks, generated)
    return true
  }

  /** Polls for diff changes, coalescing overlapping polls. Errors (such as during a rebase) are
   * ignored. */
  check(): Promise<void> {
    // Queue only a new poll. A poll that callers join is already queued, and a refresh can be
    // queued after it.
    if (!this.#checking)
      this.#queue = this.#checking = this.#queue
        .then(() => this.#run(false))
        .then(
          () => {},
          () => {},
        )
        .finally(() => (this.#checking = undefined))
    return this.#checking
  }

  /** Calls `check` every `ms` milliseconds. */
  poll(ms: number) {
    setInterval(() => void this.check(), ms).unref()
  }
}
