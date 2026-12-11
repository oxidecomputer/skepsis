/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/**
 * The library entry: serve the review page for a diff or a patch from
 * another Node server, under a prefix of its choosing. See "Embedding" in the
 * README.
 */

import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { buildApp } from './server/app.ts'
import type { App } from './server/app.ts'
import { buildDiffSource, detectVcs, repoRoot } from './core/diffSource.ts'
import { callSend } from './core/send.ts'
import type { SendFunction, SendPayload } from './core/send.ts'
import type { DiffSource, SplitMode } from './shared/types.ts'

export type { App, SendFunction, SendPayload }

interface CommonOptions {
  /** Called with each comment the page sends. A throw or rejection fails the
   *  send with the error's message. When it is unset or null, the page has
   *  no Send button */
  send?: SendFunction | null
  /** How long skepsis waits for `send`. Default 10 s */
  sendTimeoutMs?: number
  /** Default true: API requests need `token`, and /api/send needs a loopback
   *  Host and a matching Origin. False when the host application checks
   *  requests before they get here */
  guard?: boolean
  /** Have the page check for changes to the diff while it's open. Default
   *  true. A `patch` string can't change, so the page never checks one */
  poll?: boolean
  /** Tab width in columns. Default 2 */
  tabSize?: number
  /** The split mode the page starts in, as the CLI's --split-mode takes it.
   *  Default 'responsive': split on wide windows, unified on narrow ones */
  splitMode?: SplitMode
}

/** A diff that skepsis runs jj or git for */
export interface DiffOptions extends CommonOptions {
  /** The root of a jj workspace or git worktree, as an absolute path. jj or
   *  git runs here, and comments are written to files under it */
  cwd: string
  /** Default: jj when `cwd` is in a jj repository, else git */
  vcs?: 'jj' | 'git'
  /** The diff to show, as the CLI's -r takes it. With none of `revisions`,
   *  `from`, and `to`, the diff is the CLI's default */
  revisions?: string
  /** The CLI's -f */
  from?: string
  /** The CLI's -t */
  to?: string
  /** The CLI's --interdiff (jj only) */
  interdiff?: boolean
  /** Limit the diff to these paths, relative to `cwd` */
  files?: string[]
  patch?: undefined
  label?: undefined
}

/** A patch shown in place of running jj or git */
export interface PatchOptions extends CommonOptions {
  /** The directory the patch's paths are relative to, as an absolute path.
   *  It needn't be in a repository. It's sent as the send payload's `root`,
   *  and viewed state is kept for it */
  cwd: string
  /** A unified diff, or a function that returns the current one, which is
   *  called again each time the page checks for changes */
  patch: string | (() => string | Promise<string>)
  /** Shown where the diff command is, and sent as the send payload's
   *  `diff.command`. Default "patch" */
  label?: string
}

export type AppOptions = DiffOptions | PatchOptions

/** Every option, for reading them after the types have done their checking */
type LooseOptions = Omit<DiffOptions, 'patch' | 'label'> &
  Partial<Pick<PatchOptions, 'patch' | 'label'>>

/** The page and its API for one diff. Rejects if `cwd` isn't a repository's
 *  root, on a combination of options the CLI refuses, or if the diff command
 *  fails or the patch isn't a unified diff, which it checks once to find out */
export async function createApp(opts: AppOptions): Promise<App> {
  const {
    cwd,
    patch,
    label,
    send,
    sendTimeoutMs,
    guard,
    poll,
    tabSize,
    splitMode,
    ...flags
  } = opts as LooseOptions
  let diffSource: DiffSource
  if (patch !== undefined) {
    const given = Object.entries(flags).flatMap(([key, value]) =>
      value === undefined ? [] : [key],
    )
    if (given.length) throw new Error(`patch can't be combined with ${given.join(', ')}`)
    if (!isAbsolute(cwd)) throw new Error(`cwd must be an absolute path, not ${cwd}`)
    diffSource =
      typeof patch === 'string'
        ? { vcs: null, label: label ?? 'patch', once: true, read: () => patch }
        : { vcs: null, label: label ?? 'patch', read: patch }
  } else {
    if (label !== undefined) throw new Error('label is only for a patch')
    const vcs = flags.vcs ?? detectVcs(cwd)
    // Diff paths are relative to the root but files are read and written
    // relative to cwd, so anywhere below the root the two disagree
    const root = repoRoot(cwd, vcs)
    if (realpathSync(root) !== realpathSync(cwd)) {
      throw new Error(`cwd must be the root of the ${vcs} repository (${root}), not ${cwd}`)
    }
    diffSource = buildDiffSource({ ...flags, cwd, vcs })
  }
  return buildApp({
    diffSource,
    cwd,
    guard,
    poll,
    tabSize,
    splitMode,
    send: send && ((payload) => callSend(send, payload, sendTimeoutMs)),
  })
}
