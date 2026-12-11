/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// This file has no run-time imports, so importing a type or constant from it
// loads nothing else. The zod request schemas are in schemas.ts.

import type { FileCommentSyntax } from './reviewComments.ts'

/** The header every API request carries the per-run token in. The page gets
 *  the token from the `#token=` fragment of the URL skepsis prints and opens. */
export const TOKEN_HEADER = 'X-Skepsis-Token'

// --- UI types ---

/** Color scheme. 'system' follows the OS preference in the page and the
 *  terminal's background in the TUI; 'light' and 'dark' force it (e.g. light
 *  diffs on a dark desktop). One list drives the API schema, the toggle, and
 *  the client's data-theme validation. */
export const THEME_MODES = ['light', 'dark', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

export interface ThemeResponse {
  theme: ThemeMode
}

/** How the page lays out the diff: 'responsive' is split when the window is
 *  wide enough and unified otherwise. The page starts in the one it's given
 *  (the CLI's --split-mode or the library's `splitMode`), and `s` cycles
 *  through them in this order. */
export const SPLIT_MODES = ['responsive', 'unified'] as const
export type SplitMode = (typeof SPLIT_MODES)[number]
export const DEFAULT_SPLIT_MODE: SplitMode = 'responsive'

/** Loopback host names. --send requires --host to be one of them, and /api/send
 *  rejects requests with any other Host header. */
export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Tab width in columns, and also the default in @pierre/diffs */
export const DEFAULT_TAB_SIZE = 2

// --- VCS types ---

/**
 * Concrete revisions at the two ends of the diff, used to fetch full file
 * contents for hunk expansion. `null` when the diff args can't be resolved to
 * concrete endpoints (exotic revsets) — expansion is disabled in that case.
 * The right side is `'workingCopy'` when the diff ends at the working tree
 * (git only; in jj the working copy is the real revision `@`).
 */
export type DiffEndpoints = {
  left: string
  right: { rev: string } | 'workingCopy'
} | null

export type DiffArgs = ({ vcs: 'jj'; args: string[] } | { vcs: 'git'; args: string[] }) & {
  /** Run `jj interdiff` rather than `jj diff` (the CLI only allows it with jj) */
  interdiff?: boolean
  /** Whether the diff ends at the working copy, which review comments need */
  toWorkingCopy: boolean
  files: string[]
  endpoints: DiffEndpoints
  /** Args to show in the UI/log command string in place of `args`, for when
   *  the executed args (e.g., a resolved sha) are less readable than the
   *  user-facing form. */
  displayArgs?: string[]
}

/** A patch the caller supplies, shown in place of running jj or git. `vcs`
 *  is null to tell it apart from DiffArgs. */
export interface PatchSource {
  vcs: null
  /** The patch as it is now. Called for each run of the diff, so polling
   *  picks up a patch that changes */
  read: () => string | Promise<string>
  /** Set when `read` gives the same text every time, as for stdin, so there
   *  is nothing to refresh or poll for */
  once?: boolean
  /** Shown where the diff command is shown, and sent as `diff.command` */
  label: string
}

/** What the page or the TUI shows: a jj or git diff, or a patch */
export type DiffSource = DiffArgs | PatchSource

// --- Comments for --send ---

/** Consecutive lines of one side of a file, from line `lines[0]` to `lines[1]` */
export interface CodeRun {
  lines: [number, number]
  text: string
}

/** Contiguous run of removed and added lines, with each side's [first, last]
 *  line numbers (null when empty, such as a pure addition) and a unified
 *  diff. */
export interface LineChange {
  deletions: [number, number] | null
  additions: [number, number] | null
  diff: string
}

/** Comment input produced by the web UI or the TUI for --send. core/send.ts
 *  adds the diff metadata when building the full payload. */
export interface SendInput {
  file: string | null
  side: 'additions' | 'deletions' | null
  /** 1-based and inclusive, in `side`'s numbering */
  lines: [number, number] | null
  /** Set when the comment is on selected text rather than whole lines: where
   *  the text starts in line `lines[0]` and ends (exclusive) in `lines[1]`,
   *  0-based, in UTF-16 code units */
  columns: [number, number] | null
  /** An excerpt of `side`: the lines commented on and a little around them,
   *  as runs of consecutive lines. More than one where the diff hid lines in
   *  between. */
  code: CodeRun[] | null
  /** Changes overlapping the commented lines on `side`. Each diff holds the
   *  full change, or up to 12 lines per side starting two lines before the
   *  first commented line (with `…` for omitted lines). Null for context-only
   *  selections. */
  changes: LineChange[] | null
  /** The blob ID of `side`'s version of the file as the page showed it, the
   *  version `lines` number. Null where the diff has none, such as an added
   *  file's old side or a pure rename. */
  blob: string | null
  text: string
}

// --- Response types (checked via satisfies on the server) ---

export type ViewedMap = Record<string, string>
export type FileHashes = Record<string, string>

export interface DiffResponse {
  patch: string
  revset: string
  /** The name of the directory skepsis runs in, for the page title */
  repo: string
  /** The absolute path of that directory */
  cwd: string
  /** What produced the patch, which decides how the page explains what it
   *  doesn't offer: an interdiff or a patch has no inline comments or hunk
   *  expansion */
  source: 'jj' | 'git' | 'interdiff' | 'patch'
  commentsEnabled: boolean
  /** Whether diff endpoints resolved, so /api/file-contents can serve full
   *  file contents for hunk expansion. */
  expandable: boolean
  fileHashes: FileHashes
  /** Hash of `patch`, compared against /api/diff-hash to notice changes. */
  patchHash: string
  /** Whether the page should poll /api/diff-hash (off with --no-poll). */
  poll: boolean
  /** Whether --send is set, so the comment box can send */
  send: boolean
  /** Tab width in columns, from --tab-size or SKEPSIS_TAB_SIZE */
  tabSize: number
  /** The split mode the page starts in, from --split-mode or SKEPSIS_SPLIT_MODE */
  splitMode: SplitMode
  viewed: ViewedMap
  /** Per-file comment syntax, shown in the comment form. An empty prefix
   *  means the format has no comment syntax (e.g. plain text); null means the
   *  file type wasn't recognized. Both get bare review tags on insert.
   *  Sections mean it depends on the line. Always empty when comments are
   *  disabled. */
  commentSyntaxes: Record<string, FileCommentSyntax>
  /** Files the page starts collapsed (see core/generated.ts) */
  generated: string[]
  error?: string
}

/** Full file contents at each diff endpoint. A side is `null` when the file
 *  does not exist there (added → old null; deleted → new null) or could not be
 *  read (treated as non-expandable by the client). */
export interface FileContentsResponse {
  oldContents: string | null
  newContents: string | null
}

export interface ErrorResponse {
  error: string
}

export interface OkResponse {
  ok: true
}

export interface DiffHashResponse {
  hash: string
}
