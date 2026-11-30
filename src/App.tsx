/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueries,
  useMutation,
  useQueryClient,
  keepPreviousData,
} from '@tanstack/react-query'
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { CSSProperties, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { Tooltip } from '@base-ui/react/tooltip'
import { canUseWASM, parsePatchFiles, parseDiffFromFile } from '@pierre/diffs'
import { CodeView, WorkerPoolContextProvider } from '@pierre/diffs/react'
import type { CodeViewHandle } from '@pierre/diffs/react'
import { FileTree, useFileTree } from '@pierre/trees/react'
import { preparePresortedFileTreeInput } from '@pierre/trees'
import type { GitStatus, GitStatusEntry } from '@pierre/trees'
import DiffsHighlightWorker from '@pierre/diffs/worker/worker.js?worker'
import type {
  CodeViewDiffItem,
  CodeViewItem,
  CodeViewOptions,
  DiffLineAnnotation,
  FileDiffMetadata,
  HighlighterTypes,
  LineAnnotation,
  SelectedLineRange,
} from '@pierre/diffs'
import { THEME_MODES, TOKEN_HEADER } from '../shared/types.ts'
import { mergeDuplicateFiles } from './diffFiles.ts'
import { lineChanges, lineContext } from '../shared/lineContext.ts'
import type { CommentRequest } from '../shared/schemas.ts'
import type {
  DiffHashResponse,
  DiffResponse,
  ErrorResponse,
  FileContentsResponse,
  SendInput,
  ThemeMode,
  ThemeResponse,
  ViewedMap,
  FileHashes,
  WalkthroughResponse,
} from '../shared/types.ts'
import {
  parseWalkthrough,
  resolveWalkthrough,
  walkthroughOrder,
  type ResolvedWalkthrough,
} from '../shared/walkthrough.ts'
import { Markdown } from './Markdown.tsx'
import { Glide, jumpPart, layoutMargin } from './walkthroughLayout.ts'
import {
  BARE_REVIEW_CLOSE_PATTERN,
  BARE_REVIEW_OPEN_PATTERN,
  type CommentSyntax,
  type FileCommentSyntax,
  REVIEW_CLOSE_PATTERN,
  REVIEW_OPEN_PATTERN,
  reviewOpenTagLines,
  shortQuote,
} from '../shared/reviewComments.ts'
import { diffChanges, type FileChange } from './diffChanges.ts'
import { lineText as diffLineText, relocateLine } from './lineAnchor.ts'
import { closeLine, openLineAt, selectionAnchor, textRange } from './textSelection.ts'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // React Query's default of three retries, except for a missing token,
      // which no retry fixes.
      retry: (failures, error) => !isTokenError(error) && failures < 3,
    },
  },
})

// Always the dual theme: the highlighter tokenizes both up front and switching
// themes is purely a CSS flip (a single theme would retokenize on every
// toggle). Shared with the worker pool's highlighter, which is initialized
// separately.
const DIFF_THEME = { light: 'github-light-default', dark: 'github-dark-default' } as const

// Highlights (WASM lexers, beta in @pierre/diffs 1.6) rather than the default
// Shiki. It has fewer languages (about 80); the rest render as plain text, with
// no fallback to Shiki, since one highlighter serves the whole page. Like the
// theme, this has to reach both the CodeView options and the worker pool.
// canUseWASM also requires SIMD, which every current browser has.
/** The slot a comment box on part of a line shows in */
const INLINE_SLOT = 'comment-inline'

const HIGHLIGHTER: HighlighterTypes = canUseWASM() ? 'highlights' : 'shiki-js'

// How often the page asks /api/diff-hash whether the diff changed on disk.
// The e2e tests shorten it with ?poll-ms=.
const POLL_MS = Number(new URLSearchParams(window.location.search).get('poll-ms')) || 4000

// The /api/theme.js boot script in index.html stamps the stored theme
// preference onto <html> as data-theme before this bundle loads, so CSS pins
// color-scheme (and our light-dark() tokens resolve to the forced side)
// before first paint. Read it back as the initial client state; /api/theme
// is the source of truth from then on. The diff shadow roots don't inherit
// the page's color-scheme and are pinned separately via the CodeView
// themeType option.
const themeAttr = document.documentElement.dataset['theme']
const initialTheme: ThemeMode = (THEME_MODES as readonly (string | undefined)[]).includes(
  themeAttr,
)
  ? (themeAttr as ThemeMode)
  : 'system'

function applyTheme(theme: ThemeMode) {
  if (theme === 'system') delete document.documentElement.dataset['theme']
  else document.documentElement.dataset['theme'] = theme
}

// The OS preference, read in JS for the toggle's benefit. With no override
// stored, CSS follows the OS on its own; the button still needs to know which
// appearance is on screen to show the right icon and flip to the other one.
const darkQuery = '(prefers-color-scheme: dark)'

const systemDark = () => window.matchMedia(darkQuery).matches

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mql = window.matchMedia(query)
      mql.addEventListener('change', cb)
      return () => mql.removeEventListener('change', cb)
    },
    () => window.matchMedia(query).matches,
  )
}

// The server's per-run token, which every API request carries. It arrives in
// the `#token=` fragment of the URL skepsis opens; kept in localStorage, which
// is per origin (this host and port), so reloads and new tabs on the bare URL
// still work. Keyed by path too, for pages an application mounts at different
// paths on one origin. Dropped from the address bar so it isn't copied or
// bookmarked.
const TOKEN_KEY = `skepsis.token:${window.location.pathname}`
const token = ((): string | null => {
  const fromUrl = new URLSearchParams(window.location.hash.slice(1)).get('token')
  if (fromUrl) {
    try {
      localStorage.setItem(TOKEN_KEY, fromUrl)
    } catch {
      // Blocked storage: this tab still has it.
    }
    const { pathname, search } = window.location
    history.replaceState(history.state, '', pathname + search)
    return fromUrl
  }
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
})()

class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** The server turned the request away for lacking the run's token. */
const isTokenError = (error: unknown) => error instanceof ApiError && error.status === 401

/** `url` is relative (`api/diff`), so it resolves against the page's own URL,
 *  which works wherever an application mounts the page. */
async function apiFetch<T = unknown>(
  url: string,
  opts: { method: string; body?: unknown } = { method: 'GET' },
): Promise<T> {
  const headers: Record<string, string> = {}
  if (token) headers[TOKEN_HEADER] = token
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(url, {
    method: opts.method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ErrorResponse | null
    throw new ApiError(err?.error ?? `Request failed (${res.status})`, res.status)
  }
  return res.json() as Promise<T>
}

// Wide enough for split diffs
const wideQuery = '(min-width: 1060px)'
// Phone widths, where the file tree is a drawer over the diff instead of a
// sidebar beside it. The same width is the breakpoint in styles.css.
const narrowQuery = '(width < 700px)'

// Handlers take Ctrl wherever they take ⌘, so this only changes the labels.
// userAgentData is Chromium-only and not in lib.dom yet.
const isMac = /mac/i.test(
  (navigator as { userAgentData?: { platform: string } }).userAgentData?.platform ??
    navigator.platform,
)
const SEARCH_KEYS = isMac ? '⌘K' : 'Ctrl+K'
const FIND_KEYS = isMac ? '⌘F' : 'Ctrl+F'
const SUBMIT_KEYS = isMac ? '⌘⏎' : 'Ctrl+Enter'
const INLINE_KEYS = isMac ? '⌥⌘⏎' : 'Ctrl+Alt+Enter'

function useToast(duration = 1400) {
  const [toast, setToast] = useState<{
    content: React.ReactNode
    ms: number
    key: number
  } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const key = useRef(0)
  const showToast = useCallback(
    (content: React.ReactNode, ms = duration) => {
      clearTimeout(timer.current)
      setToast({ content, ms, key: ++key.current })
      timer.current = setTimeout(() => setToast(null), ms)
    },
    [duration],
  )
  return { toast, showToast }
}

// --- Review comment types and detection ---

type AnnotationMeta =
  | {
      type: 'review'
      startLine: number
      endLine: number
      file: string
      /** The lines the comment is on: the ones its open tag counts above it. */
      target: { start: number; end: number }
    }
  | { type: 'composing'; file: string }
  | { type: 'notice'; message: string }
  | { type: 'sent'; sent: SentComment }

/** A comment that went through --send. The page keeps these until reload, in
 *  the diff where they were written, so there's a record of what was sent. */
type SentComment = {
  id: number
  file: string
  side: Side
  lines: [number, number]
  quote: string | null
  text: string
}

/** A comment box opened by selecting text. `columns` is null when the
 *  selection covers whole lines, which makes it a comment on those lines. */
type SelectedText = {
  columns: [number, number] | null
  /** The text on the lines between the columns, for the marker and the
   *  header of a sent comment */
  quote: string
  /** The selection as the browser copies it, for ⌘C in an empty box */
  copy: string
}

/** The text of `side` from `columns[0]` of line `first` to `columns[1]` of
 *  line `last`. Lines the diff hides are left out. */
function quoteText(
  fileDiff: FileDiffMetadata,
  side: Side,
  first: number,
  last: number,
  [start, end]: [number, number],
): string {
  const lines: string[] = []
  for (let n = first; n <= last; n++) {
    const text = diffLineText(fileDiff, side, n)
    if (text === undefined) continue
    lines.push(text.slice(n === first ? start : 0, n === last ? end : undefined))
  }
  return lines.join('\n')
}

/** Walk the addition side of a diff and find <review>...</review> blocks.
 *  Bare-fallback files get bare tags on insert, so detection matches bare tag
 *  lines only in those files — in a normal file a bare tag line is real
 *  content, not a review comment. */
function detectReviewComments(
  fileDiff: FileDiffMetadata,
  fileName: string,
  bare: boolean,
): DiffLineAnnotation<AnnotationMeta>[] {
  const openPattern = bare ? BARE_REVIEW_OPEN_PATTERN : REVIEW_OPEN_PATTERN
  const closePattern = bare ? BARE_REVIEW_CLOSE_PATTERN : REVIEW_CLOSE_PATTERN
  const annotations: DiffLineAnnotation<AnnotationMeta>[] = []
  for (const hunk of fileDiff.hunks) {
    let openLine: number | null = null
    let lineCount = 1
    for (let i = 0; i < hunk.additionCount; i++) {
      const lineText = fileDiff.additionLines[hunk.additionLineIndex + i]
      if (!lineText) continue
      const absLine = hunk.additionStart + i
      if (openPattern.test(lineText)) {
        openLine = absLine
        lineCount = reviewOpenTagLines(lineText)
      } else if (closePattern.test(lineText) && openLine !== null) {
        annotations.push({
          side: 'additions',
          lineNumber: absLine,
          metadata: {
            type: 'review',
            startLine: openLine,
            endLine: absLine,
            file: fileName,
            target: { start: Math.max(1, openLine - lineCount), end: openLine - 1 },
          },
        })
        openLine = null
      }
    }
  }
  return annotations
}

// In split mode the diffs library renders pure adds ('new') and pure deletes
// ('deleted') as a single full-width column. We want them laid out like every
// other file — additions on the right, an empty deletions side on the left —
// and the column-dropping is the only thing the renderer keys off the type
// (we render our own headers), so coerce it before handing files to CodeView.
// Files without hunks keep their type so file-level annotations span the
// available width. Mutates in place to keep object identity stable.
function normalizeFileType(f: FileDiffMetadata): FileDiffMetadata {
  if (f.hunks.length > 0 && (f.type === 'new' || f.type === 'deleted')) f.type = 'change'
  return f
}

/** Whether two parses of a file's patch describe the same old and new
 *  content, by object ID. Without IDs (some renames and mode changes), no. */
function sameFileVersion(a: FileDiffMetadata, b: FileDiffMetadata): boolean {
  return (
    !!a.prevObjectId &&
    !!a.newObjectId &&
    a.prevObjectId === b.prevObjectId &&
    a.newObjectId === b.newObjectId &&
    a.prevName === b.prevName &&
    a.type === b.type &&
    a.mode === b.mode &&
    a.prevMode === b.prevMode
  )
}

// Hashes of the empty Git blob ("blob 0\0") in SHA-1 and SHA-256 repositories.
// No hunks can also mean a binary, rename-only, or mode-only change, so the
// content ID must confirm emptiness. Patch IDs may be abbreviated.
const EMPTY_BLOB_IDS = [
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]

function isEmptyFileDiff(file: FileDiffMetadata): boolean {
  const objectId = file.type === 'deleted' ? file.prevObjectId : file.newObjectId
  return (
    file.hunks.length === 0 &&
    objectId != null &&
    EMPTY_BLOB_IDS.some((id) => id.startsWith(objectId))
  )
}

// Hunkless diffs have no body, so the ones we can describe get a message in
// its place. Binary and mode-only changes have nothing useful to say yet.
function fileNotice(file: FileDiffMetadata): string | null {
  if (file.type === 'rename-pure') return 'File renamed without changes'
  if (isEmptyFileDiff(file)) return 'File is empty'
  return null
}

// The file tree's per-row status marker, from the diff's change type. Read
// before normalizeFileType erases new/deleted. Plain modifications get no
// marker: in a diff nearly every file is modified, and the tree colors a
// marked row's whole name in its status color, which would turn the tree
// blue. Only the exceptions (added, deleted, renamed) stand out.
const TREE_STATUS: Record<FileDiffMetadata['type'], GitStatus | null> = {
  change: null,
  new: 'added',
  deleted: 'deleted',
  'rename-pure': 'renamed',
  'rename-changed': 'renamed',
}

// Diff files are shown in file-tree order (directories before files at each
// level, then by name), so scrolling the diff walks the tree top to bottom.
// The tree gets the same list as presorted prepared input, which keeps input
// order and skips the library's own sort, so the two can't disagree.
function compareTreeOrder(a: string, b: string): number {
  const as = a.split('/')
  const bs = b.split('/')
  const n = Math.min(as.length, bs.length)
  for (let i = 0; i < n; i++) {
    const aDir = i < as.length - 1
    const bDir = i < bs.length - 1
    if (aDir !== bDir) return aDir ? -1 : 1
    if (as[i] !== bs[i]) return as[i]!.localeCompare(bs[i]!)
  }
  // Only reached when every component matched: a length mismatch would have
  // hit the dir/file check on the shorter path's last component.
  return 0
}

// Tree icons: the built-in minimal set plus a check (octicon check-16) for the
// viewed-file row decoration. The sprite is zero-sized because the library
// inserts a custom sheet as a rendered element, not hidden like its own. This
// is also what gets passed to setIcons() to re-render rows when viewed state
// changes: the decoration renderer is fixed at construction and the library
// has no invalidate call, but setIcons re-renders unconditionally.
const TREE_ICONS = {
  set: 'minimal',
  spriteSheet:
    '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true"><symbol id="skepsis-check" viewBox="0 0 16 16"><path fill="currentColor" d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></symbol></svg>',
} as const

// Shadow-root CSS the --trees-* hooks can't express: the search box sits
// flush against the top (the library only pads it horizontally, by
// --trees-padding-inline = 16px, so 12px reads as even with the sides), and
// the viewed check should read as done, not muted. The library sizes the
// decoration for truncatable text (flex-basis 0, shrinkable), so a long file
// name squeezes the check to nothing; it must keep its width.
const TREE_CSS = `
  [data-file-tree-search-container] {
    padding-top: 12px;
  }
  [data-item-section="decoration"] {
    color: var(--trees-git-added-color);
    flex: 1 0 auto;
  }
  /* iOS zooms the page in on focus of a text field under 16px. The width is
     narrowQuery's. */
  @media (width < 700px) {
    input {
      font-size: 16px;
    }
  }
`

// The sidebar open/closed preference. Per browser rather than in settings.json:
// it's a layout choice like window size, not a preference worth syncing.
const TREE_OPEN_KEY = 'skepsis.fileTreeOpen'
function loadTreeOpen(): boolean {
  try {
    return localStorage.getItem(TREE_OPEN_KEY) !== 'false'
  } catch {
    return true
  }
}
function saveTreeOpen(open: boolean) {
  try {
    localStorage.setItem(TREE_OPEN_KEY, String(open))
  } catch {
    // Private mode / blocked storage: the preference just doesn't persist.
  }
}

function getFileStats(fileDiff: FileDiffMetadata) {
  let additions = 0
  let deletions = 0
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines
    deletions += hunk.deletionLines
  }
  return { additions, deletions }
}

// --- Diff body styling ---

// Injected into every CodeView item's shadow root via the `unsafeCSS` option.
// Lines inside a <review> block get `data-review-comment` tagged onto them in
// `tagReviewLines` (called from CodeView's onPostRender), and this styles them.
const DIFF_CSS = `
  /* No gap between the last line and the card's bottom border. The split-wrap
     layout puts it on [data-diff], unified on [data-code]. Must match
     itemMetrics.paddingBottom in the CodeView options. */
  [data-diff], [data-code] { padding-bottom: 0; }
  /* File notice annotations are the whole body: omit the code gutter, split
     columns, and trailing code padding. Their own padding defines the row. */
  :host([data-file-notice]) {
    [data-diff], [data-code], [data-content] {
      display: block;
      padding: 0;
      border: 0;
    }
    [data-code] {
      overflow: visible;
      scrollbar-gutter: auto;
    }
    [data-gutter], [data-content-buffer] { display: none; }
    [data-line-annotation] { --diffs-annotation-bg: var(--diffs-bg); }
  }
  [data-review-comment] {
    --diffs-bg-addition: rgba(56, 139, 253, 0.14) !important;
    --diffs-addition-base: rgba(56, 139, 253, 0.85) !important;
    --diffs-fg-number-addition-override: var(--diffs-fg-number) !important;
  }
  [data-review-comment][data-line] *,
  [data-review-comment][data-no-newline] * {
    color: var(--diffs-fg) !important;
  }
  [data-review-comment] [data-gutter-utility-slot] { display: none !important; }
  /* A comment box on part of a line (see inlineBox) */
  /* Out to the row's edges, past the line's padding, like an annotation */
  slot[name="comment-inline"] { display: block; margin-inline: -2ch -1ch; }
  /* The text an open comment box is on (see markQuoteRef) */
  ::highlight(comment-quote) {
    background-color: rgba(56, 139, 253, 0.35);
  }
  /* The lines a review comment is on get blue numbers, and a bar down the
     gutter joins them to the comment (see railReviewLines). */
  [data-review-target][data-column-number] {
    color: rgba(56, 139, 253, 0.85) !important;
    font-weight: 600;
  }
  /* Not a ::before like the library's indicator bars: on a buffer row the
     ::before sets the gutter's width. */
  [data-gutter] > [data-review-rail] {
    box-shadow: inset 4px 0 0 rgba(56, 139, 253, 0.85);
  }
  /* The j/k cursor is the item's editor active line. Give it the look of a
     single selected line, which the library only computes for selections. */
  [data-line][data-editor-active-line] {
    --mix-selection-light: 82%;
    --mix-selection-dark: 75%;
  }
  [data-line], [data-column-number] {
    &[data-editor-active-line] {
      --diffs-computed-selected-line-bg: light-dark(
        color-mix(in lab, var(--diffs-computed-diff-line-bg) var(--mix-selection-light), var(--diffs-selection-mix-target)),
        color-mix(in lab, var(--diffs-computed-diff-line-bg) var(--mix-selection-dark), var(--diffs-selection-mix-target))
      );
    }
  }
  /* iOS zooms the page in on focus of a text field under 16px (search panel). */
  @media (width < 700px) {
    [data-input-box] input {
      font-size: 16px;
    }
  }
`

/* Without --send, the comment "+" only works on the additions side (comments
   are inserted after an addition/context line in the new file). Hide it on the
   deletions side — the whole left column in split mode, and change-deletion
   lines in unified mode — so it doesn't appear where clicking is a no-op.
   With --send, either side can be sent. */
const ADDITIONS_ONLY_CSS = `
  [data-deletions] [data-gutter-utility-slot],
  [data-line-type='change-deletion'] [data-gutter-utility-slot] {
    display: none !important;
  }
`

/**
 * Tag addition lines within review-block ranges with `data-review-comment`,
 * new-side lines a review comment is on with `data-review-target`, and the
 * gutter rows the bar joining them runs down with `data-review-rail`, so
 * DIFF_CSS can style them. `node` is the item's `diffs-container` element;
 * we re-derive tags from scratch each call so recycled (pooled) elements never
 * carry stale highlights from a previously-rendered file.
 */
function tagReviewLines(
  node: HTMLElement,
  ranges: Array<{ start: number; end: number }>,
  targets: Array<{ start: number; end: number }>,
): void {
  const sr = node.shadowRoot
  if (!sr) return
  const pre = sr.querySelector('pre')
  if (!pre) return

  for (const el of sr.querySelectorAll(
    '[data-review-comment], [data-review-target], [data-review-rail]',
  )) {
    el.removeAttribute('data-review-comment')
    el.removeAttribute('data-review-target')
    el.removeAttribute('data-review-rail')
  }
  if (ranges.length === 0) return

  const inRange = (n: number) => ranges.some((r) => n >= r.start && n <= r.end)
  const inTarget = (n: number) => targets.some((r) => n >= r.start && n <= r.end)

  for (const col of Array.from(pre.children)) {
    if (!(col instanceof HTMLElement) || !col.hasAttribute('data-code')) continue
    if (col.hasAttribute('data-deletions')) continue
    const gutter = col.querySelector('[data-gutter]')
    const content = col.querySelector('[data-content]')
    if (!gutter || !content) continue
    for (let i = 0; i < gutter.children.length && i < content.children.length; i++) {
      const g = gutter.children[i] as HTMLElement
      const c = content.children[i] as HTMLElement
      const type = g.getAttribute('data-line-type')
      if (type !== 'change-addition' && type !== 'context' && type !== 'context-expanded')
        continue
      const numAttr = g.getAttribute('data-column-number')
      if (!numAttr) continue
      const lineNum = parseInt(numAttr, 10)
      const attr =
        type === 'change-addition' && inRange(lineNum)
          ? 'data-review-comment'
          : inTarget(lineNum)
            ? 'data-review-target'
            : null
      if (attr) {
        g.setAttribute(attr, '')
        c.setAttribute(attr, '')
      }
    }
    railReviewLines(Array.from(gutter.children) as HTMLElement[])
  }
}

const isReviewTagged = (row: HTMLElement) =>
  row.hasAttribute('data-review-target') || row.hasAttribute('data-review-comment')
const isNewSideLine = (row: HTMLElement) =>
  row.hasAttribute('data-column-number') &&
  row.getAttribute('data-line-type') !== 'change-deletion'

/** Run the rail down a column's gutter rows: through the lines a comment is
 *  on, the comment itself, and its annotation row. It bridges rows with no
 *  new-side line (deletions, spacers, collapsed-line separators) between
 *  tagged rows, so the comment and its lines read as one block. */
function railReviewLines(rows: HTMLElement[]): void {
  let gap: HTMLElement[] | null = null // rows since the last tagged one
  for (const [i, row] of rows.entries()) {
    if (isReviewTagged(row)) {
      for (const g of gap ?? []) g.setAttribute('data-review-rail', '')
      row.setAttribute('data-review-rail', '')
      gap = []
    } else if (
      row.getAttribute('data-gutter-buffer') === 'annotation' &&
      rows[i - 1]?.hasAttribute('data-review-comment')
    ) {
      row.setAttribute('data-review-rail', '')
      gap = []
    } else if (isNewSideLine(row)) {
      gap = null
    } else {
      gap?.push(row)
    }
  }
}

/** Review-block ranges for an item's annotations, and the lines they're on
 *  (used by tagReviewLines). */
function reviewRanges(
  annotations: ReadonlyArray<{ metadata?: AnnotationMeta }> | undefined,
): {
  blocks: Array<{ start: number; end: number }>
  targets: Array<{ start: number; end: number }>
} {
  const reviews = (annotations ?? []).flatMap((a) =>
    a.metadata?.type === 'review' ? [a.metadata] : [],
  )
  return {
    blocks: reviews.map((r) => ({ start: r.startLine, end: r.endLine })),
    targets: reviews.map((r) => r.target),
  }
}

/** What the line cursor needs from a CodeView item's instance (FileDiff or File). */
type ActiveLineTarget = { setEditorActiveLine(lineNumber: number | null): void }

type ButtonProps = {
  variant?: 'primary' | 'secondary' | 'ghost'
  onClick: () => void
  disabled?: boolean
  title?: string
  children: React.ReactNode
}

function Button({
  variant = 'secondary',
  onClick,
  disabled,
  title,
  children,
}: ButtonProps) {
  return (
    <button
      type="button"
      className={`btn btn-${variant}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {children}
    </button>
  )
}

type Side = 'additions' | 'deletions'

/** Where to show a sent comment on `line`: that line while the diff shows it,
 *  else the nearest line it does show, so an edit that moves the hunk (as the
 *  agent's answer often will) doesn't take the comment off the page. Null
 *  when the side has no lines at all. */
function nearestLine(fileDiff: FileDiffMetadata, side: Side, line: number): number | null {
  if (!fileDiff.isPartial) {
    const lines = side === 'additions' ? fileDiff.additionLines : fileDiff.deletionLines
    return lines.length ? Math.min(Math.max(line, 1), lines.length) : null
  }
  let best: number | null = null
  for (const h of fileDiff.hunks) {
    const start = side === 'additions' ? h.additionStart : h.deletionStart
    const count = side === 'additions' ? h.additionCount : h.deletionCount
    if (!count) continue
    const n = Math.min(Math.max(line, start), start + count - 1)
    if (best === null || Math.abs(n - line) < Math.abs(best - line)) best = n
  }
  return best
}

/** Whether lines `first` to `line` of `side` overlap a review block, where a
 *  comment would nest in it. */
const insideReview = (
  item: CodeViewItem<AnnotationMeta>,
  side: Side,
  first: number,
  line: number,
) =>
  side === 'additions' &&
  (item.annotations ?? []).some(
    (a) =>
      a.metadata?.type === 'review' &&
      first <= a.metadata.endLine &&
      line >= a.metadata.startLine,
  )

/** The blob ID of a side of a file as the page shows it. git writes a side
 *  with no blob (an added file's old side) as all zeros, and a pure rename
 *  has no IDs at all. */
function sideBlob(fileDiff: FileDiffMetadata, side: Side): string | null {
  const id = side === 'deletions' ? fileDiff.prevObjectId : fileDiff.newObjectId
  return id && !/^0+$/.test(id) ? id : null
}

// --- Comment form ---

const marker = ({ prefix, suffix }: CommentSyntax) =>
  suffix ? `${prefix} ${suffix}` : prefix

function CommentForm({
  copy,
  initialText,
  onTextChange,
  onSubmit,
  onSend,
  inlineUnavailable,
  onCancel,
  submitting,
  error,
  syntax,
}: {
  /** The text ⌘C copies while the box is empty: the selection that opened
   *  the box, which focusing the box took away */
  copy: string | null
  /** The draft to start from. The form remounts when the diff refetches, so
   *  the parent keeps the text and hands it back. */
  initialText: string
  onTextChange: (text: string) => void
  /** Write a `<review>` marker into the file */
  onSubmit: (text: string) => void
  /** With --send: send to the command. Then the submit keys send and the
   *  inline keys write a marker. */
  onSend?: (text: string) => void
  /** Why a marker can't be written here, if it can't */
  inlineUnavailable: string | null
  onCancel: () => void
  submitting: boolean
  error: string | null
  /** Comment syntax the inserted tags will use. Empty prefix: the format has
   *  no comment syntax; null: unrecognized file type. Both insert bare. */
  syntax: FileCommentSyntax
}) {
  const [text, setText] = useState(initialText)
  // useEffect instead of a function ref because the function ref didn't
  // actually focus the textarea on open.
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])

  const run = (action: ((text: string) => void) | undefined) => {
    const body = text.trim()
    if (action && body && !submitting) action(body)
  }
  // Without --send, a marker is the only thing the box can do, and the box
  // only opens where it can.
  const inline = inlineUnavailable ? undefined : onSubmit

  return (
    <div className="comment-form" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          onTextChange(e.target.value)
        }}
        onKeyDown={(e) => {
          if (copy && !text.trim() && e.key === 'c' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            void navigator.clipboard.writeText(copy)
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            run(onSend ? (e.altKey ? inline : onSend) : onSubmit)
          }
          if (e.key === 'Escape') onCancel()
        }}
        placeholder={`Leave a review comment... (${
          onSend ? `${SUBMIT_KEYS} sends` : `${SUBMIT_KEYS} to submit`
        })`}
        rows={3}
        disabled={submitting}
      />
      <div className="comment-form-actions">
        <div className="comment-form-note">
          {/* The marker only matters to an inline comment, so where there
              can't be one, the note says why instead. */}
          {inlineUnavailable ? (
            inlineUnavailable
          ) : syntax === null ? (
            <>Comment marker: none (file type not recognized)</>
          ) : 'sections' in syntax ? (
            <>
              Comment marker:{' '}
              {Object.entries(syntax.sections).map(([where, s], i) => (
                <Fragment key={where}>
                  {i > 0 && ', '}
                  <code>{marker(s)}</code> in {where}
                </Fragment>
              ))}
            </>
          ) : syntax.prefix === '' ? (
            <>Comment marker: none (plain text)</>
          ) : (
            <>
              Comment marker: <code>{marker(syntax)}</code>
            </>
          )}
        </div>
        {error && <div className="comment-form-error">{error}</div>}
        <div className="comment-form-buttons">
          <Button variant="ghost" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          {onSend ? (
            <>
              <Button
                disabled={!text.trim() || submitting || !inline}
                onClick={() => run(inline)}
                title={`Write the comment into the file as a review marker (${INLINE_KEYS})`}
              >
                Comment
              </Button>
              <Button
                variant="primary"
                disabled={!text.trim() || submitting}
                onClick={() => run(onSend)}
                title={`Send the comment to the --send command (${SUBMIT_KEYS})`}
              >
                Send
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              disabled={!text.trim() || submitting}
              onClick={() => run(onSubmit)}
            >
              Comment
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

/* Tooltip for the header buttons, portaled to document.body so it paints over
   the diff bodies — a CSS ::after tooltip on the buttons is trapped one
   stacking context below them and interleaves with the code text. `children`
   is the trigger button itself (Base UI merges its hover/focus handlers onto
   it). Replaces the native `title`, whose ~1s delay felt sluggish. */
function Tip({
  text,
  closeOnClick,
  children,
}: {
  text: React.ReactNode
  closeOnClick?: boolean
  children: ReactElement
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger delay={150} closeOnClick={closeOnClick} render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner className="tooltip-positioner" side="bottom" sideOffset={6}>
          <Tooltip.Popup className="tooltip-popup">{text}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

// --- File header (rendered into each CodeView item's custom-header slot) ---

// GitHub-style copy/check glyphs for the filename copy button (16x16 octicons).
function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z"
      />
      <path
        fill="currentColor"
        d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"
      />
    </svg>
  )
}

/** Marks a walkthrough group or file that has review comments, with the
 *  count in its label */
function CommentMark({ count }: { count: number }) {
  if (count === 0) return null
  const label = `${count} comment${count === 1 ? '' : 's'}`
  return (
    <span className="wt-comments" role="img" title={label} aria-label={label}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path
          fill="currentColor"
          d="M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"
        />
      </svg>
    </span>
  )
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"
      />
    </svg>
  )
}

// Outward-pointing chevrons (the diffs library's own expand-all glyph) for the
// expand-all-lines button.
function ExpandAllIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M11.47 9.47a.75.75 0 1 1 1.06 1.06l-4 4a.75.75 0 0 1-1.06 0l-4-4a.75.75 0 1 1 1.06-1.06L8 12.94zM7.526 1.418a.75.75 0 0 1 1.004.052l4 4a.75.75 0 1 1-1.06 1.06L8 3.06 4.53 6.53a.75.75 0 1 1-1.06-1.06l4-4z"
      />
    </svg>
  )
}

// Sun/moon octicons for the theme toggle, one per resolved appearance.
function SunIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 12a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-1.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm5.657-8.157a.75.75 0 0 1 0 1.061l-1.061 1.06a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l1.06-1.06a.75.75 0 0 1 1.06 0Zm-9.193 9.193a.75.75 0 0 1 0 1.06l-1.06 1.061a.75.75 0 1 1-1.061-1.06l1.06-1.061a.75.75 0 0 1 1.061 0ZM8 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0V.75A.75.75 0 0 1 8 0ZM3 8a.75.75 0 0 1-.75.75H.75a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 3 8Zm13 0a.75.75 0 0 1-.75.75h-1.5a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 16 8Zm-8 5a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 8 13Zm3.536-1.464a.75.75 0 0 1 1.06 0l1.061 1.06a.75.75 0 0 1-1.06 1.061l-1.061-1.06a.75.75 0 0 1 0-1.061ZM2.343 2.343a.75.75 0 0 1 1.061 0l1.06 1.061a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-1.06-1.06a.75.75 0 0 1 0-1.06Z"
      />
    </svg>
  )
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M9.598 1.591a.749.749 0 0 1 .785-.175 7.001 7.001 0 1 1-8.967 8.967.75.75 0 0 1 .961-.96 5.5 5.5 0 0 0 7.046-7.046.75.75 0 0 1 .175-.786Zm1.616 1.945a7 7 0 0 1-7.678 7.678 5.499 5.499 0 1 0 7.678-7.678Z"
      />
    </svg>
  )
}

function HelpIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M6.5 6a1.5 1.5 0 0 1 3 0c0 1-1.5 1.25-1.5 2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11" r=".75" fill="currentColor" />
    </svg>
  )
}

function FileHeader({
  fileDiff,
  isViewed,
  isStale,
  generated,
  collapsed,
  focused,
  showExpand,
  expandDisabledReason,
  expanded,
  onToggleCollapse,
  onToggleViewed,
  onToggleExpand,
}: {
  fileDiff: FileDiffMetadata
  isViewed: boolean
  isStale: boolean
  generated: boolean
  collapsed: boolean
  focused: boolean
  showExpand: boolean
  // Non-null when the expand button is shown but can't act; used as its tooltip.
  expandDisabledReason: string | null
  expanded: boolean
  onToggleCollapse: () => void
  onToggleViewed: () => void
  onToggleExpand: () => void
}) {
  const { additions, deletions } = getFileStats(fileDiff)
  const [copied, setCopied] = useState(false)
  return (
    <div
      className={'file-header' + (focused ? ' focused' : '')}
      onPointerDown={(e) => {
        // Firefox keeps old selections when clicking user-select: none.
        // Clear them before this gesture so only a new drag blocks collapse.
        if (e.button === 0 && !e.shiftKey) window.getSelection()?.removeAllRanges()
      }}
      onClick={() => {
        const selection = window.getSelection()
        // Dragging across the filename also produces a click; keep the text
        // selected instead of treating that click as a collapse toggle.
        if (selection && !selection.isCollapsed) return
        onToggleCollapse()
      }}
    >
      <span className={'collapse-chevron' + (collapsed ? ' collapsed' : '')}>
        {'\u25B6'}
      </span>
      <span className="file-header-name">
        {/* The path gets its own element so a narrow layout can truncate
            from the start (see styles.css) */}
        <span className="file-header-path">
          {fileDiff.prevName != null && fileDiff.prevName !== fileDiff.name && (
            <span className="file-header-prev-name">{fileDiff.prevName} → </span>
          )}
          {fileDiff.name}
        </span>
      </span>
      {/* closeOnClick={false} so the tooltip stays up and flips to "Copied!". */}
      <Tip text={copied ? 'Copied!' : 'Copy file name to clipboard'} closeOnClick={false}>
        <button
          type="button"
          className={'copy-name-button' + (copied ? ' copied' : '')}
          aria-label="Copy file name to clipboard"
          onClick={(e) => {
            e.stopPropagation()
            void navigator.clipboard.writeText(fileDiff.name).then(() => {
              setCopied(true)
              // Hold the check long enough that attention moves on before it
              // cross-fades back to the clipboard.
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {/* Both glyphs stay mounted and cross-fade so the swap back to the
              clipboard isn't an abrupt cut. */}
          <span className="copy-icon-stack">
            <CopyIcon />
            <CheckIcon />
          </span>
        </button>
      </Tip>
      {generated && <span className="generated-label">Generated</span>}
      {showExpand && (
        <Tip
          text={
            expandDisabledReason ??
            (expanded ? 'Collapse expanded lines' : 'Expand all lines')
          }
        >
          <button
            type="button"
            className={
              'expand-all-button' +
              (expanded ? ' expanded' : '') +
              (expandDisabledReason ? ' disabled' : '')
            }
            aria-label={expanded ? 'Collapse expanded lines' : 'Expand all lines'}
            aria-disabled={expandDisabledReason !== null}
            onClick={(e) => {
              e.stopPropagation()
              if (expandDisabledReason) return
              onToggleExpand()
            }}
          >
            <ExpandAllIcon />
          </button>
        </Tip>
      )}
      <LineCounts
        className="file-header-stats"
        additions={additions}
        deletions={deletions}
      />
      <button
        type="button"
        className={
          'viewed-button' + (isStale ? ' stale' : '') + (isViewed ? ' checked' : '')
        }
        onClick={(e) => {
          e.stopPropagation()
          onToggleViewed()
        }}
      >
        <input
          type="checkbox"
          className={'viewed-checkbox' + (isStale ? ' stale' : '')}
          checked={isViewed}
          readOnly
          tabIndex={-1}
        />
        {isStale ? 'Changed' : 'Viewed'}
      </button>
    </div>
  )
}

// Sidebar octicons for the file tree toggle: a two-pane frame with a chevron
// in the main pane pointing the way the sidebar will go.
function SidebarIcon({ open }: { open: boolean }) {
  const frame =
    'M1.75 0h12.5C15.216 0 16 .784 16 1.75v12.5A1.75 1.75 0 0 1 14.25 16H1.75A1.75 1.75 0 0 1 0 14.25V1.75C0 .784.784 0 1.75 0ZM1.5 1.75v12.5c0 .138.112.25.25.25H4.5v-13H1.75a.25.25 0 0 0-.25.25ZM6 14.5h8.25a.25.25 0 0 0 .25-.25V1.75a.25.25 0 0 0-.25-.25H6Z'
  const chevron = open
    ? 'M11.28 5.22a.75.75 0 0 1 0 1.06L9.56 8l1.72 1.72a.75.75 0 1 1-1.06 1.06l-2.25-2.25a.75.75 0 0 1 0-1.06l2.25-2.25a.75.75 0 0 1 1.06 0Z'
    : 'M8.72 5.22a.75.75 0 0 1 1.06 0l2.25 2.25a.75.75 0 0 1 0 1.06l-2.25 2.25a.75.75 0 1 1-1.06-1.06L10.44 8 8.72 6.28a.75.75 0 0 1 0-1.06Z'
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path fill="currentColor" d={frame} />
      <path fill="currentColor" d={chevron} />
    </svg>
  )
}

// The file tree sidebar (@pierre/trees). Selection is two-way: clicking a row
// scrolls the diff to that file, and the focused file (which tracks scroll)
// is mirrored back as the selected row.
function FileTreePanel({
  paths,
  gitStatus,
  viewed,
  focusedFile,
  onSelectFile,
}: {
  paths: string[]
  gitStatus: GitStatusEntry[]
  // Files whose current content is marked viewed; shown with a check.
  viewed: ReadonlySet<string>
  focusedFile: string | null
  onSelectFile: (path: string) => void
}) {
  // The listener fires synchronously for programmatic selection too; this
  // marks those so mirroring the focused file into the tree doesn't scroll
  // the diff back to it.
  const syncingRef = useRef(false)
  const onSelectFileRef = useRef(onSelectFile)
  onSelectFileRef.current = onSelectFile
  const viewedRef = useRef(viewed)
  // Presorted prepared input keeps the caller's order; see compareTreeOrder.
  const preparedInput = useMemo(() => preparePresortedFileTreeInput(paths), [paths])
  const { model } = useFileTree({
    preparedInput,
    gitStatus,
    initialExpansion: 'open',
    flattenEmptyDirectories: true,
    stickyFolders: true,
    search: true,
    density: 'compact',
    icons: TREE_ICONS,
    unsafeCSS: TREE_CSS,
    renderRowDecoration: ({ item }) =>
      item.kind === 'file' && viewedRef.current.has(item.path)
        ? { icon: { name: 'skepsis-check', width: 14, height: 14 }, title: 'Viewed' }
        : null,
    onSelectionChange: (selected) => {
      if (syncingRef.current || selected.length !== 1) return
      const path = selected[0]!
      // Directory rows select too; only files are diff items.
      if (model.getItem(path)?.isDirectory()) return
      onSelectFileRef.current(path)
    },
  })

  // useFileTree consumes paths/gitStatus once; later diffs (a refetch after a
  // comment lands) go through the model.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    model.resetPaths({ preparedInput })
    model.setGitStatus(gitStatus)
  }, [model, preparedInput, gitStatus])

  useEffect(() => {
    viewedRef.current = viewed
    model.setIcons(TREE_ICONS) // re-render rows (see TREE_ICONS)
  }, [model, viewed])

  useEffect(() => {
    if (!focusedFile || !model.getItem(focusedFile)) return
    syncingRef.current = true
    try {
      for (const p of model.getSelectedPaths()) {
        if (p !== focusedFile) model.getItem(p)?.deselect()
      }
      model.getItem(focusedFile)?.select()
    } finally {
      syncingRef.current = false
    }
    model.scrollToPath(focusedFile, { focus: false, offset: 'nearest' })
    // `paths` re-runs this after a refetch: the early return above skips a
    // focused file the tree doesn't have yet, and new paths are when it can
    // appear. (resetPaths itself keeps selections for paths that survive.)
  }, [model, focusedFile, paths])

  return <FileTree className="file-tree" model={model} />
}

// --- Walkthrough sidebar ---

/** Which sidebar shows when there is a walkthrough. Kept per browser, like
 *  the tree's open state. */
type SidebarMode = 'walkthrough' | 'files'
const SIDEBAR_MODE_KEY = 'skepsis.sidebarMode'
function loadSidebarMode(): SidebarMode {
  try {
    return localStorage.getItem(SIDEBAR_MODE_KEY) === 'files' ? 'files' : 'walkthrough'
  } catch {
    return 'walkthrough'
  }
}
function saveSidebarMode(mode: SidebarMode) {
  try {
    localStorage.setItem(SIDEBAR_MODE_KEY, mode)
  } catch {
    // private mode or blocked storage: the choice lasts for this page only
  }
}

interface DisplayGroup {
  title: string
  body: string
  files: string[]
  key: string
  /** 1-based position, or 0 for the files the walkthrough leaves out */
  number: number
}

/** The groups to show: the walkthrough's, then one for the files it leaves
 *  out. */
function displayGroups(walkthrough: ResolvedWalkthrough | null): DisplayGroup[] {
  if (!walkthrough) return []
  const gs = walkthrough.groups.map((g, i) => ({ ...g, key: `g${i}`, number: i + 1 }))
  if (walkthrough.uncovered.length)
    gs.push({
      title: 'Not in the walkthrough',
      body: '',
      files: walkthrough.uncovered,
      key: 'uncovered',
      number: 0,
    })
  return gs
}

/** Space between the banner and the first file */
const MARGIN_GAP = 12
/** Space between margin cards, and between them and the margin's ends */
const CARD_GAP = 6
/** How long a walkthrough card takes to glide to a new place */
const GLIDE_MS = 250

/** Scrolls the diff for a wheel over the walkthrough, which has no scrolling
 *  of its own, unless the wheel is over a card that can scroll that way
 *  itself (one taller than the view). */
function forwardWheel(e: WheelEvent, scroller: HTMLElement) {
  if (e.ctrlKey) return // pinch zoom
  const card = (e.target as Element).closest?.('.wt-card')
  if (card && card.scrollHeight > card.clientHeight) {
    const canScroll =
      e.deltaY < 0
        ? card.scrollTop > 0
        : card.scrollTop + card.clientHeight < card.scrollHeight
    if (canScroll) return
  }
  e.preventDefault()
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.clientHeight : 1
  scroller.scrollBy({ top: e.deltaY * unit, left: 0, behavior: 'instant' })
}

type FileStats = ReadonlyMap<string, { additions: number; deletions: number }>
/** How many review comments each file has, written in or sent */
type CommentCounts = ReadonlyMap<string, number>

const groupComments = (files: readonly string[], comments: CommentCounts) =>
  files.reduce((n, f) => n + (comments.get(f) ?? 0), 0)

/** A group's files: a checkbox that marks each viewed, its path, which
 *  focuses it, and its line counts. */
function WalkthroughFiles({
  files,
  viewed,
  stats,
  comments,
  focusedFile,
  onSelectFile,
  onToggleViewed,
}: {
  files: readonly string[]
  viewed: ReadonlySet<string>
  stats: FileStats
  comments: CommentCounts
  focusedFile: string | null
  onSelectFile: (path: string) => void
  onToggleViewed: (path: string) => void
}) {
  return (
    <ul className="wt-files">
      {files.map((f) => {
        const slash = f.lastIndexOf('/')
        const st = stats.get(f)
        return (
          <li
            key={f}
            className={
              'wt-file' +
              (f === focusedFile ? ' focused' : '') +
              (viewed.has(f) ? ' viewed' : '')
            }
          >
            <input
              type="checkbox"
              className="wt-viewed"
              checked={viewed.has(f)}
              aria-label={`Viewed ${f}`}
              title={viewed.has(f) ? 'Mark unviewed' : 'Mark viewed'}
              onChange={() => onToggleViewed(f)}
            />
            <button
              type="button"
              className="wt-file-name"
              title={f}
              onClick={() => onSelectFile(f)}
            >
              <span className="wt-file-path">
                <span className="wt-file-dir">{f.slice(0, slash + 1)}</span>
                {f.slice(slash + 1)}
              </span>
              {st && (
                <span className="wt-file-stats">
                  {st.additions > 0 && <span className="add">+{st.additions}</span>}
                  {st.deletions > 0 && <span className="del">−{st.deletions}</span>}
                </span>
              )}
              <CommentMark count={comments.get(f) ?? 0} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** What WalkthroughMargin's last layout put where, so the next can tell a
 *  jump from a scroll, and each card's easing out of its jumps */
interface MarginState {
  scrollTop: number
  active: number
  targets: Map<string, number>
  glides: Map<string, Glide>
  frame: number
  /** How far down the banner reaches into the margin */
  inset: number
}

/** Moves the cards to their targets plus whatever's left of their glides,
 *  and keeps doing so each frame until the glides end */
function paintCards(
  root: HTMLElement,
  cards: ReadonlyMap<string, HTMLElement>,
  st: MarginState,
) {
  cancelAnimationFrame(st.frame)
  const now = performance.now()
  let moving = false
  for (const [key, target] of st.targets) {
    const card = cards.get(key)
    const glide = st.glides.get(key)
    if (!card) continue
    const y = target + (glide?.at(now) ?? 0)
    moving ||= !!glide?.moving
    // Off screen, a card is hidden so that nothing can focus it. So is one
    // that would poke up into the banner, when there are too many to fit
    // below it.
    const offScreen =
      y + card.offsetHeight < 0 ||
      y > root.clientHeight ||
      (st.inset > 0 && y < st.inset - 1)
    card.style.visibility = offScreen ? 'hidden' : ''
    card.style.transform = `translateY(${y}px)`
  }
  if (moving) st.frame = requestAnimationFrame(() => paintCards(root, cards, st))
}

/**
 * The walkthrough as notes in a margin beside the diff, scrolling with it.
 * The active group (the focused file's) shows its prose, and the rest are
 * one-line rows, so every group is a click away. Each card sits level with
 * its group's first file where it can, and otherwise stacks at the top or
 * bottom of the margin (see layoutMargin).
 *
 * Positions come from CodeView's layout (getTopForItem), in the diff's scroll
 * coordinates, and are set on the cards directly rather than through React
 * state, since they change on every scroll frame.
 *
 * This can't be CSS (position: sticky, say): the cards follow files in
 * another element's scroll, CodeView virtualizes those files so most aren't
 * in the DOM to anchor to, and each one that is sits in its own shadow root.
 * CSS does what doesn't depend on the files: cards opening and closing, and
 * their colors and padding.
 */
function WalkthroughMargin({
  walkthrough,
  viewed,
  stats,
  comments,
  focusedFile,
  items,
  getTop,
  isJumping,
  onSelectFile,
  onToggleViewed,
}: {
  walkthrough: ResolvedWalkthrough | null
  viewed: ReadonlySet<string>
  stats: FileStats
  comments: CommentCounts
  focusedFile: string | null
  /** The diff's items, which the layout follows */
  items: readonly CodeViewDiffItem<AnnotationMeta>[]
  getTop: (id: string) => number | undefined
  /** Whether the diff is scrolling because the page moved it (n/p, a click)
   *  rather than the user, so that the cards glide rather than jump */
  isJumping: () => boolean
  onSelectFile: (path: string) => void
  onToggleViewed: (path: string) => void
}) {
  const groups = useMemo(
    () => displayGroups(walkthrough).filter((g) => g.files.length > 0),
    [walkthrough],
  )
  const activeKey = groups.find(
    (g) => focusedFile != null && g.files.includes(focusedFile),
  )?.key
  const rootRef = useRef<HTMLElement>(null)
  const cardsRef = useRef(new Map<string, HTMLElement>())
  const getTopRef = useRef(getTop)
  getTopRef.current = getTop
  const firstItemRef = useRef(items[0]?.id)
  firstItemRef.current = items[0]?.id
  const isJumpingRef = useRef(isJumping)
  isJumpingRef.current = isJumping
  const last = useRef<MarginState>({
    scrollTop: 0,
    active: -1,
    targets: new Map(),
    glides: new Map(),
    frame: 0,
    inset: 0,
  })

  const scroller = useCallback(
    () =>
      rootRef.current?.parentElement?.querySelector<HTMLElement>('.codeview-root') ?? null,
    [],
  )

  const activeIndex = groups.findIndex((g) => g.key === activeKey)
  const layout = useCallback(() => {
    const sc = scroller()
    const root = rootRef.current
    if (!sc || !root) return
    const cards = groups.map((g) => cardsRef.current.get(g.key))
    // The banner spans the margin above the first file, so while any of it
    // shows, the cards are laid out in the room below it
    const first = firstItemRef.current
    const firstTop = first === undefined ? undefined : getTopRef.current(first)
    const inset =
      firstTop === undefined ? 0 : Math.max(0, firstTop - sc.scrollTop - MARGIN_GAP)
    root.style.setProperty('--wt-inset', `${inset}px`)
    const ys = layoutMargin(
      cards.map((card, i) => {
        const top = getTopRef.current(groups[i]!.files[0]!)
        return {
          natural: top === undefined ? null : top - sc.scrollTop - inset,
          height: card?.offsetHeight ?? 0,
        }
      }),
      activeIndex,
      root.clientHeight - inset,
      CARD_GAP,
    ).map((y) => y + inset)
    const st = last.current
    st.inset = inset
    const now = performance.now()
    const scrolled = sc.scrollTop - st.scrollTop
    const cause =
      activeIndex !== st.active ||
      isJumpingRef.current() ||
      Math.abs(scrolled) > root.clientHeight / 2
        ? 'jump'
        : 'scroll'
    const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches
    const targets = new Map<string, number>()
    groups.forEach((g, i) => {
      const prev = st.targets.get(g.key)
      targets.set(g.key, ys[i]!)
      let glide = st.glides.get(g.key)
      if (!glide) st.glides.set(g.key, (glide = new Glide(GLIDE_MS)))
      // Start from where it was, less what the scroll explains
      if (prev !== undefined && animate)
        glide.add(-jumpPart(prev, ys[i]!, scrolled, cause), now)
    })
    for (const key of st.glides.keys()) if (!targets.has(key)) st.glides.delete(key)
    st.targets = targets
    st.scrollTop = sc.scrollTop
    st.active = activeIndex
    paintCards(root, cardsRef.current, st)
  }, [groups, activeIndex, scroller])

  // Lay out after every render (items change on collapse, expand, and
  // refetch), on scroll, and whenever the diff's content or a card resizes:
  // CodeView measures files after it renders them, which moves the ones
  // below without a scroll.
  useLayoutEffect(() => {
    layout()
  })
  useEffect(() => {
    const sc = scroller()
    const root = rootRef.current
    if (!sc || !root) return
    const frame = { id: 0 }
    const schedule = () => {
      cancelAnimationFrame(frame.id)
      frame.id = requestAnimationFrame(layout)
    }
    sc.addEventListener('scroll', layout, { passive: true })
    const ro = new ResizeObserver(schedule)
    if (sc.firstElementChild) ro.observe(sc.firstElementChild)
    ro.observe(sc)
    for (const card of cardsRef.current.values()) ro.observe(card)
    const onWheel = (e: WheelEvent) => forwardWheel(e, sc)
    root.addEventListener('wheel', onWheel, { passive: false })
    const st = last.current
    return () => {
      cancelAnimationFrame(frame.id)
      cancelAnimationFrame(st.frame)
      sc.removeEventListener('scroll', layout)
      ro.disconnect()
      root.removeEventListener('wheel', onWheel)
    }
  }, [layout, scroller, items])

  return (
    <aside className="walkthrough-margin" ref={rootRef} aria-label="Walkthrough">
      {groups.map((g) => {
        const done = g.files.filter((f) => viewed.has(f)).length
        return (
          <section
            key={g.key}
            data-group={g.key}
            ref={(el) => {
              if (el) cardsRef.current.set(g.key, el)
              else cardsRef.current.delete(g.key)
            }}
            className={
              'wt-card' +
              (g.key === activeKey ? ' active' : '') +
              (g.number === 0 ? ' wt-uncovered' : '')
            }
          >
            <h3>
              <button
                type="button"
                className="wt-group-title"
                onClick={() => onSelectFile(g.files[0]!)}
              >
                {g.number > 0 && <span className="wt-number">{g.number}</span>}
                <span className="wt-title-text">{g.title}</span>
              </button>
              <CommentMark count={groupComments(g.files, comments)} />
              <span
                className={'wt-count' + (done === g.files.length ? ' done' : '')}
                title={`${done} of ${g.files.length} files viewed`}
              >
                {done}/{g.files.length}
              </span>
            </h3>
            {/* Rendered for every card, so that opening and closing can
                animate: CSS shrinks an inactive card's body to nothing and
                then hides it */}
            <div className="wt-card-body">
              <div className="wt-card-body-clip">
                <div className="wt-card-body-content">
                  {g.body && (
                    <div className="wt-prose">
                      <Markdown source={g.body} />
                    </div>
                  )}
                  {g.number === 0 && (
                    <p className="wt-uncovered-note">
                      {g.files.length === 1 ? 'This file isn’t' : 'These files aren’t'} in
                      any group.
                    </p>
                  )}
                  <WalkthroughFiles
                    files={g.files}
                    viewed={viewed}
                    stats={stats}
                    comments={comments}
                    focusedFile={focusedFile}
                    onSelectFile={onSelectFile}
                    onToggleViewed={onToggleViewed}
                  />
                </div>
              </div>
            </div>
          </section>
        )
      })}
    </aside>
  )
}

/** The walkthrough's title, file, problems, and introduction, which head
 *  both the banner and the panel */
function WalkthroughSummary({
  path,
  walkthrough,
  error,
}: {
  path: string
  walkthrough: ResolvedWalkthrough | null
  error: string | null
}) {
  return (
    <>
      <header className="wt-header">
        <h2>{walkthrough?.title ?? 'Walkthrough'}</h2>
        {/* An absolute path is outside the repo, where only its name helps */}
        <code className="wt-path" title={path}>
          {path.startsWith('/') ? path.slice(path.lastIndexOf('/') + 1) : path}
        </code>
      </header>
      {error && <div className="wt-notice">{error}</div>}
      {walkthrough && walkthrough.problems.length > 0 && (
        <details className="wt-problems">
          <summary>
            {walkthrough.problems.length} problem
            {walkthrough.problems.length === 1 ? '' : 's'} in the walkthrough
          </summary>
          <ul>
            {walkthrough.problems.map((p) => (
              <li key={`${p.line}:${p.message}`}>
                <span className="wt-problem-line">line {p.line}</span> {p.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      {walkthrough?.intro && (
        <div className="wt-prose wt-intro">
          <Markdown source={walkthrough.intro} />
        </div>
      )}
    </>
  )
}

/**
 * The walkthrough's title, introduction, and problems, across the top of the
 * diff and the margin. CodeView has no items other than files, so this sits
 * over the empty CodeView header that leaves room for it above the first
 * file (the height reported through onHeight) and moves with the diff's
 * scroll.
 */
function WalkthroughBanner({
  path,
  walkthrough,
  error,
  onHeight,
}: {
  path: string
  walkthrough: ResolvedWalkthrough | null
  error: string | null
  onHeight: (height: number) => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const bannerRef = useRef<HTMLDivElement>(null)
  const onHeightRef = useRef(onHeight)
  onHeightRef.current = onHeight
  useEffect(() => {
    const root = rootRef.current
    const banner = bannerRef.current
    const sc = root?.parentElement?.querySelector<HTMLElement>('.codeview-root')
    if (!root || !banner || !sc) return
    const follow = () => {
      banner.style.transform = `translateY(${-sc.scrollTop}px)`
    }
    follow()
    sc.addEventListener('scroll', follow, { passive: true })
    const ro = new ResizeObserver(() =>
      onHeightRef.current(Math.ceil(banner.offsetHeight) + MARGIN_GAP),
    )
    ro.observe(banner)
    const onWheel = (e: WheelEvent) => forwardWheel(e, sc)
    banner.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      sc.removeEventListener('scroll', follow)
      ro.disconnect()
      banner.removeEventListener('wheel', onWheel)
      onHeightRef.current(0)
    }
  }, [])

  return (
    <div className="wt-banner-clip" ref={rootRef}>
      <div className="wt-banner" ref={bannerRef}>
        <WalkthroughSummary path={path} walkthrough={walkthrough} error={error} />
      </div>
    </div>
  )
}

/** The walkthrough's groups, in order, plus the files it leaves out. The
 *  group holding the focused file is highlighted and kept in view. On a phone,
 *  where there's no room for the margin, this is the walkthrough. */
function WalkthroughPanel({
  path,
  walkthrough,
  error,
  viewed,
  stats,
  comments,
  focusedFile,
  onSelectFile,
  onToggleViewed,
}: {
  path: string
  walkthrough: ResolvedWalkthrough | null
  error: string | null
  viewed: ReadonlySet<string>
  stats: FileStats
  comments: CommentCounts
  focusedFile: string | null
  onSelectFile: (path: string) => void
  onToggleViewed: (path: string) => void
}) {
  const groups = useMemo(() => displayGroups(walkthrough), [walkthrough])
  const active = groups.find((g) => focusedFile != null && g.files.includes(focusedFile))
  const activeKey = active?.key
  const rootRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!activeKey) return
    const el = rootRef.current?.querySelector(`[data-group="${activeKey}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeKey])

  return (
    <aside className="walkthrough-panel" ref={rootRef} aria-label="Walkthrough">
      <WalkthroughSummary path={path} walkthrough={walkthrough} error={error} />
      {groups.map((g) => {
        const done = g.files.filter((f) => viewed.has(f)).length
        return (
          <section
            key={g.key}
            data-group={g.key}
            className={
              'wt-group' +
              (g.key === activeKey ? ' active' : '') +
              (g.number === 0 ? ' wt-uncovered' : '')
            }
          >
            <h3>
              <button
                type="button"
                className="wt-group-title"
                disabled={g.files.length === 0}
                onClick={() => g.files[0] && onSelectFile(g.files[0])}
              >
                {g.number > 0 && <span className="wt-number">{g.number}</span>}
                <span className="wt-title-text">{g.title}</span>
              </button>
              <CommentMark count={groupComments(g.files, comments)} />
              {g.files.length > 0 && (
                <span
                  className={'wt-count' + (done === g.files.length ? ' done' : '')}
                  title={`${done} of ${g.files.length} files viewed`}
                >
                  {done}/{g.files.length}
                </span>
              )}
            </h3>
            {g.body && (
              <div className="wt-prose">
                <Markdown source={g.body} />
              </div>
            )}
            <WalkthroughFiles
              files={g.files}
              viewed={viewed}
              stats={stats}
              comments={comments}
              focusedFile={focusedFile}
              onSelectFile={onSelectFile}
              onToggleViewed={onToggleViewed}
            />
          </section>
        )
      })}
    </aside>
  )
}

// The file tree's search box, or null when the tree is hidden. The box is
// always rendered; reach into the (open) shadow root for it.
function treeSearchInput(): HTMLInputElement | null {
  return document.querySelector('.file-tree')?.shadowRoot?.querySelector('input') ?? null
}

// Focus the file tree's search box. The library's own focus logic only fires
// on its closed→open transition, so focus directly. Returns false when the
// tree is hidden.
function focusTreeSearch(): boolean {
  const input = treeSearchInput()
  if (!input) return false
  input.focus()
  return true
}

function ProgressBar({
  treeOpen,
  onToggleTree,
  sidebarMode,
  onToggleSidebarMode,
  command,
  fileHashes,
  viewed,
  onUnviewAll,
  resolvedTheme,
  onToggleTheme,
  onShowHelp,
}: {
  treeOpen: boolean
  onToggleTree: () => void
  /** Null without a walkthrough, when there's nothing to switch between */
  sidebarMode: SidebarMode | null
  onToggleSidebarMode: () => void
  command: string
  fileHashes: FileHashes
  viewed: ViewedMap
  onUnviewAll: () => void
  resolvedTheme: 'light' | 'dark'
  onToggleTheme: () => void
  onShowHelp: () => void
}) {
  const total = Object.keys(fileHashes).length
  const viewedCount = Object.entries(fileHashes).filter(
    ([file, hash]) => viewed[file] === hash,
  ).length

  if (total === 0) return null

  const otherTheme = resolvedTheme === 'dark' ? 'light' : 'dark'
  const treeLabel = treeOpen ? 'Hide file tree' : 'Show file tree'

  return (
    <div className="progress-bar">
      <Tip
        text={
          <>
            {treeLabel} <kbd>b</kbd>
          </>
        }
      >
        <button
          type="button"
          className="icon-button"
          aria-label={treeLabel}
          aria-expanded={treeOpen}
          onClick={onToggleTree}
        >
          <SidebarIcon open={treeOpen} />
        </button>
      </Tip>
      {sidebarMode && (
        <Tip
          text={
            <>
              {sidebarMode === 'walkthrough'
                ? 'Show the file tree, in path order'
                : 'Show the walkthrough, in its order'}{' '}
              <kbd>w</kbd>
            </>
          }
        >
          <button
            type="button"
            className={'sidebar-mode-button' + (sidebarMode === 'walkthrough' ? ' on' : '')}
            aria-pressed={sidebarMode === 'walkthrough'}
            onClick={onToggleSidebarMode}
          >
            Walkthrough
          </button>
        </Tip>
      )}
      {/* title gives a native tooltip when the command is ellipsized */}
      <code className="diff-command" title={command}>
        {command}
      </code>
      <div className="progress-track">
        <div
          className="progress-fill"
          style={{ width: `${(viewedCount / total) * 100}%` }}
        />
      </div>
      <span className="progress-count">
        {viewedCount}/{total} <span className="progress-files">files </span>viewed
      </span>
      <Tip text="Mark all files unviewed">
        <button
          type="button"
          className={'unview-all-button' + (viewedCount === 0 ? ' disabled' : '')}
          aria-disabled={viewedCount === 0}
          onClick={() => {
            if (viewedCount > 0) onUnviewAll()
          }}
        >
          Clear
        </button>
      </Tip>
      {/* Two states in the UI over three in the model: the icon is the
          appearance currently on screen and pressing it flips to the other
          one. See toggleTheme for how that gets back to following the OS
          without an explicit third state. */}
      <Tip
        text={
          <>
            Switch to {otherTheme} mode <kbd>t</kbd>
          </>
        }
      >
        <button
          type="button"
          className="icon-button"
          aria-label={`Switch to ${otherTheme} mode`}
          onClick={onToggleTheme}
        >
          {resolvedTheme === 'light' ? <SunIcon /> : <MoonIcon />}
        </button>
      </Tip>
      <Tip
        text={
          <>
            Keyboard shortcuts <kbd>?</kbd>
          </>
        }
      >
        <button
          type="button"
          className="icon-button"
          aria-label="Keyboard shortcuts"
          aria-haspopup="dialog"
          onClick={onShowHelp}
        >
          <HelpIcon />
        </button>
      </Tip>
    </div>
  )
}

function Modal({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])

  return (
    <dialog
      ref={ref}
      className="help-modal"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) ref.current?.close()
      }}
    >
      {children}
    </dialog>
  )
}

/** Keys, description, and whether the entry is only for --send */
const SHORTCUTS: [string, string, 'send'?][] = [
  ['j / k', 'Next / previous line'],
  ['n / p', 'Next / previous file'],
  ['v', 'Toggle viewed'],
  ['e / E', 'Toggle collapse file / all files'],
  ['s', 'Toggle split mode (responsive / unified)'],
  ['t', 'Toggle light / dark'],
  ['b', 'Toggle file tree'],
  ['w', 'Switch between walkthrough and file tree'],
  ['[ / ]', 'Previous / next walkthrough group'],
  [SEARCH_KEYS, 'Search files'],
  [FIND_KEYS, 'Find in diff'],
  ['c', 'Comment on line'],
  [SUBMIT_KEYS, 'Send the comment to the --send command', 'send'],
  [INLINE_KEYS, 'Comment in the file (review marker)', 'send'],
  ['r', 'Refresh after the diff changes on disk'],
  ['Esc', 'Close / cancel'],
  ['?', 'Toggle this help'],
]

function HelpModal({ onClose, send }: { onClose: () => void; send: boolean }) {
  return (
    <Modal onClose={onClose}>
      <h3>Keyboard Shortcuts</h3>
      <table>
        <tbody>
          {SHORTCUTS.filter(([, , only]) => !only || send).map(([keys, desc]) => (
            <tr key={keys}>
              <td>
                {keys.split(' / ').map((k, i) => (
                  <span key={k}>
                    {i > 0 && ' / '}
                    <kbd>{k}</kbd>
                  </span>
                ))}
              </td>
              <td>{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  )
}

function CommentsModal({
  onClose,
  vcs,
  interdiff,
}: {
  onClose: () => void
  vcs: 'jj' | 'git'
  interdiff: boolean
}) {
  if (interdiff)
    return (
      <Modal onClose={onClose}>
        <p>
          Comments work by inserting lines into files in <code>@</code>. An interdiff can
          include a <code>JJ-COMMIT-DESCRIPTION</code> pseudo-file with no matching file on
          disk, so comments are off for interdiffs, even ones that end at <code>@</code>.
        </p>
        <p>
          To comment on an interdiff, use Send, which pipes comments to the command given
          with <code>--send</code>.
        </p>
      </Modal>
    )
  return (
    <Modal onClose={onClose}>
      <p>
        Comments work by inserting lines into the code. This can only work if the{' '}
        {vcs === 'jj' ? (
          <>
            revset includes <code>@</code>
          </>
        ) : (
          'commit range includes the working copy'
        )}
        . Otherwise, the inserted lines will land in{' '}
        {vcs === 'jj' ? <code>@</code> : 'the working copy'} but not in the diff being
        viewed.
      </p>
      {vcs === 'jj' ? (
        <p>
          The easiest way to get a diff with comments enabled is to run with the{' '}
          <code>-f</code> flag to get a diff that starts at some revision and ends at{' '}
          <code>@</code>.
        </p>
      ) : (
        <p>
          The easiest way to get a diff with comments enabled is to run with <code>-f</code>{' '}
          only (no <code>-t</code>), so the diff goes from a commit to the working tree.
        </p>
      )}
    </Modal>
  )
}

function CommentsDisabledBanner({
  onLearnMore,
  vcs,
  send,
  interdiff,
}: {
  onLearnMore: () => void
  vcs: 'jj' | 'git'
  send: boolean
  interdiff: boolean
}) {
  return (
    <div className="comments-disabled-banner">
      {send ? (
        'Inline comments are off for this diff, but Send still works.'
      ) : interdiff ? (
        'Comments are disabled for interdiffs.'
      ) : vcs === 'jj' ? (
        <>
          Comments are disabled because the revset does not include <code>@</code>.
        </>
      ) : (
        'Comments are disabled because the commit range does not end at the working copy.'
      )}{' '}
      <a
        href="#"
        onClick={(e) => {
          e.preventDefault()
          onLearnMore()
        }}
      >
        Learn more
      </a>
    </div>
  )
}

const CHANGE_LABELS = {
  added: 'new in diff',
  removed: 'gone from diff',
  base: 'base changed',
} as const

/** Floats on the header bar while the diff on disk differs from the one on
 *  screen, listing the files that changed. `changes` is null until the newer
 *  diff has loaded. */
function DiffChangedToast({
  changes,
  onRefresh,
}: {
  changes: FileChange[] | null
  onRefresh: () => void
}) {
  const list = changes?.length ? changes : null
  let additions = 0
  let deletions = 0
  for (const c of list ?? []) {
    additions += c.additions
    deletions += c.deletions
  }
  return (
    <div className="diff-changed-toast" role="status">
      <div className="diff-changed-row">
        <span className="diff-changed-summary">
          The diff changed on disk
          {list && (
            <>
              <span className="diff-changed-count">
                {list.length} {list.length === 1 ? 'file' : 'files'}
              </span>
              <LineCounts additions={additions} deletions={deletions} />
            </>
          )}
        </span>
        <button type="button" className="btn btn-tinted" onClick={onRefresh}>
          Refresh <kbd>r</kbd>
        </button>
      </div>
      {list && (
        <ul className="diff-changed-files">
          {list.map((c) => (
            <li key={c.name}>
              <span className="diff-changed-name">{c.name}</span>
              {c.status !== 'changed' && (
                <span className="diff-changed-status">{CHANGE_LABELS[c.status]}</span>
              )}
              <LineCounts additions={c.additions} deletions={c.deletions} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** +/- line counts; zeros are left out. */
function LineCounts({
  additions,
  deletions,
  className,
}: {
  additions: number
  deletions: number
  className?: string
}) {
  return (
    <span className={className ? `line-counts ${className}` : 'line-counts'}>
      {additions > 0 && <span className="stat-add">+{additions}</span>}
      {deletions > 0 && <span className="stat-del">-{deletions}</span>}
    </span>
  )
}

type SplitMode = 'responsive' | 'unified'
const SPLIT_CYCLE: SplitMode[] = ['responsive', 'unified']

/** The file pinned to the top of the viewport: the last item whose top edge is
 *  at or above the scroll offset (4px slop so a header sitting flush still
 *  counts). Returns null only when there are no items. */
function topFileName(
  inst: { getTopForItem(id: string): number | undefined },
  scrollTop: number,
  items: readonly CodeViewDiffItem<AnnotationMeta>[],
): string | null {
  let name = items[0]?.id ?? null
  for (const item of items) {
    const top = inst.getTopForItem(item.id)
    if (top == null) continue
    if (top <= scrollTop + 4) name = item.id
    else break
  }
  return name
}

function DiffView() {
  const isWide = useMediaQuery(wideQuery)
  const isNarrow = useMediaQuery(narrowQuery)
  const [splitMode, setSplitMode] = useState<SplitMode>('responsive')
  const diffStyle: 'split' | 'unified' =
    splitMode === 'responsive' && isWide ? 'split' : 'unified'
  const { toast, showToast } = useToast()
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  // The stored sidebar preference applies at wider widths. On a phone the tree
  // is a drawer that starts closed on every load, and opening it there leaves
  // the preference alone.
  const [sidebarOpen, setSidebarOpen] = useState(loadTreeOpen)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const treeOpen = isNarrow ? drawerOpen : sidebarOpen
  // The only writer of either, so every sidebar change is persisted.
  const setTreeOpen = useCallback(
    (open: boolean) => {
      if (isNarrow) return setDrawerOpen(open)
      saveTreeOpen(open)
      setSidebarOpen(open)
    },
    [isNarrow],
  )
  const toggleTree = useCallback(() => setTreeOpen(!treeOpen), [setTreeOpen, treeOpen])
  const [sidebarModeState, setSidebarModeState] = useState(loadSidebarMode)
  // Height of the walkthrough banner, which CodeView leaves room for
  const [bannerHeight, setBannerHeight] = useState(0)
  // The room is an empty CodeView header rather than layout.paddingTop.
  // CodeView works out which files to render from the scroll position less
  // the header's height but not the padding's, so padding shrinks what it
  // renders above the view; with too little there, its sticky container
  // pushes the files up and a file jumped to lands under the top edge.
  const renderBannerRoom = useCallback(
    () => <div className="wt-banner-room" style={{ height: bannerHeight }} />,
    [bannerHeight],
  )
  // Set when Cmd/Ctrl+K had to open the sidebar first; the search box gets
  // focus once the tree has rendered.
  const focusSearchOnOpen = useRef(false)
  useEffect(() => {
    if (!treeOpen || !focusSearchOnOpen.current) return
    focusSearchOnOpen.current = false
    requestAnimationFrame(() => focusTreeSearch())
  }, [treeOpen, sidebarModeState])
  // Files the user expanded via the header's expand-all-lines button: these are
  // re-parsed with whole-file context so every collapsed region is revealed.
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({})
  // The comment box the user opened: the lines it covers, first to `line`,
  // and their side (deletions only with --send), with the file's diff it was
  // placed in. It opens under `line`. What's shown is `composing`, below,
  // which follows the lines into a refetched diff. Opened from a text
  // selection, it also has the selection.
  const [composingState, setComposing] = useState<{
    file: string
    side: Side
    first: number
    line: number
    diff: FileDiffMetadata
    text?: SelectedText
    /** Counts opens, so a box reopened in place starts over */
    opened: number
  } | null>(null)
  const [sent, setSent] = useState<SentComment[]>([])
  const sentId = useRef(0)
  // The open comment box's text. A refetched diff remounts the box, and it
  // starts again from this.
  const draftRef = useRef('')
  const seededFromInitialLoad = useRef(false)
  const qc = useQueryClient()
  const { data, error, errorUpdatedAt, isLoading } = useQuery({
    queryKey: ['diff'],
    queryFn: async () => {
      const diff = await apiFetch<DiffResponse>('api/diff')
      // The last poll's hash can predate the page's own writes (a comment),
      // which would raise the banner until the next poll, and a poll still in
      // flight can land after this with the old hash. This diff is at least
      // as fresh as either, so it stands in for both.
      await qc.cancelQueries({ queryKey: ['diff-hash'] })
      qc.setQueryData<DiffHashResponse>(['diff-hash'], { hash: diff.patchHash })
      return diff
    },
    // Coming back to the tab refetches the hash below, which raises the
    // banner. Swapping the diff in place would change it under the reader.
    refetchOnWindowFocus: false,
    // The server is local, so a failure is jj or git failing, which a retry
    // rarely fixes. Retrying would only hold off the error for several seconds.
    retry: false,
  })

  // Ask whether the diff changed while the page is visible (React Query skips
  // the interval while the document is hidden, and refetches as soon as it's
  // visible again). This only raises the banner; the diff itself waits for
  // Refresh.
  const { data: hashData } = useQuery({
    queryKey: ['diff-hash'],
    queryFn: () => apiFetch<DiffHashResponse>('api/diff-hash'),
    enabled: data?.poll === true,
    refetchInterval: POLL_MS,
  })
  const diffChanged = !!data && !!hashData && hashData.hash !== data.patchHash
  const refreshDiff = useCallback(() => qc.invalidateQueries({ queryKey: ['diff'] }), [qc])
  // The newer diff, fetched on the side so the toast can say what changed
  // without replacing the one on screen.
  const { data: nextDiff } = useQuery({
    queryKey: ['diff-preview', hashData?.hash],
    queryFn: () => apiFetch<DiffResponse>('api/diff'),
    enabled: diffChanged,
    // Each new hash is a new key. Keep listing the last preview's files
    // until the new one loads, rather than emptying the list in between.
    placeholderData: keepPreviousData,
  })

  // A refetch that fails (Refresh, or the one after a comment) keeps the diff
  // already on screen, so say so in a toast instead of replacing the page.
  // The banner stays up if the diff changed, and Refresh tries again.
  const reportedErrorAt = useRef(0)
  useEffect(() => {
    if (!error || !data || errorUpdatedAt === reportedErrorAt.current) return
    reportedErrorAt.current = errorUpdatedAt
    showToast(`Couldn't reload the diff: ${error.message}`, 6000)
  }, [error, data, errorUpdatedAt, showToast])

  const repo = data?.repo
  const revset = data?.revset
  useEffect(() => {
    if (repo && revset) document.title = `skepsis | ${repo} | ${revset}`
  }, [repo, revset])

  // Seed collapse state. Viewed files start collapsed on the first fetch.
  // Generated files start collapsed whenever they first appear, so one a
  // later fetch brings in is collapsed too, but one the user opened stays open.
  useEffect(() => {
    if (!data) return
    const firstLoad = !seededFromInitialLoad.current
    seededFromInitialLoad.current = true
    const generated = new Set(data.generated)
    setCollapsed((prev) => {
      const seeded = Object.entries(data.fileHashes).filter(
        ([file, hash]) =>
          !(file in prev) &&
          (generated.has(file) || (firstLoad && data.viewed[file] === hash)),
      )
      if (seeded.length === 0) return prev
      return { ...prev, ...Object.fromEntries(seeded.map(([file]) => [file, true])) }
    })
  }, [data])

  // Server-persisted so the preference survives the per-run ephemeral port (a
  // fresh browser origin every run, which defeats web storage) and reaches
  // other running instances. initialData comes from the data-theme attribute
  // the server stamped into the HTML; the default refetchOnWindowFocus
  // re-applies the stored value when a stale tab regains focus — the only
  // moment cross-instance staleness is observable.
  const { data: themeData } = useQuery({
    queryKey: ['theme'],
    queryFn: () => apiFetch<ThemeResponse>('api/theme'),
    initialData: { theme: initialTheme },
  })
  const theme = themeData.theme

  const themeMutation = useMutation({
    mutationFn: (next: ThemeMode) =>
      apiFetch('api/theme', { method: 'POST', body: { theme: next } }),
    // Write the cache up front so the toggle doesn't fight a stale entry.
    onMutate: (next) => qc.setQueryData(['theme'], { theme: next } satisfies ThemeResponse),
  })
  const mutateTheme = themeMutation.mutate

  // Two-state toggle over the three-state model, per
  // https://lea.verou.me/blog/2026/dark-mode-toggles/: flip to the opposite
  // of what's on screen, and when that lands on what the OS already says,
  // store 'system' rather than pinning the same value. So the press after an
  // override returns to following the OS, with no third state in the UI.
  //
  // The OS preference is consulted here and only here — on user interaction.
  // Reacting to an OS change by clearing a matching override would unpin the
  // preference of anyone whose desktop switches on a schedule.
  //
  // Shared by the header button and the t shortcut, which toasts the return
  // value. Reads the current mode from the query cache rather than closing
  // over `theme`: the theme switch re-renders every CodeView item, so a
  // second press during that render would otherwise see a stale mode.
  const toggleTheme = useCallback(() => {
    const cur = qc.getQueryData<ThemeResponse>(['theme'])?.theme ?? 'system'
    const curDark = cur === 'system' ? systemDark() : cur === 'dark'
    const nextDark = !curDark
    const resolved = nextDark ? 'dark' : 'light'
    const stored: ThemeMode = nextDark === systemDark() ? 'system' : resolved
    mutateTheme(stored)
    return { stored, resolved }
  }, [qc, mutateTheme])

  // What's actually on screen: the override if there is one, else the OS
  // preference, which the hook keeps live so the icon tracks an OS change.
  const systemIsDark = useMediaQuery(darkQuery)
  const resolvedTheme = theme === 'system' ? (systemIsDark ? 'dark' : 'light') : theme

  useEffect(() => applyTheme(theme), [theme])

  const markMutation = useMutation({
    mutationFn: ({ file, hash, mark }: { file: string; hash: string; mark: boolean }) =>
      apiFetch('api/viewed', {
        method: mark ? 'POST' : 'DELETE',
        body: { file, hash },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['diff'] }),
  })

  const unviewAllMutation = useMutation({
    mutationFn: (files: { file: string; hash: string }[]) =>
      apiFetch('api/viewed-all', { method: 'DELETE', body: { files } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['diff'] }),
  })

  const commentMutation = useMutation({
    mutationFn: (body: CommentRequest) => apiFetch('api/comment', { method: 'POST', body }),
    onSuccess: () => setComposing(null),
    onSettled: () => qc.invalidateQueries({ queryKey: ['diff'] }),
  })

  // --send. The box stays open with its draft and the error when a send
  // fails; when one goes through, the box gives way to the sent comment.
  const sendMutation = useMutation({
    // `quote` is for the sent comment to show
    mutationFn: ({ quote: _, ...body }: SendInput & { quote: string | null }) =>
      apiFetch('api/send', { method: 'POST', body }),
    onSuccess: (_, { file, side, lines, quote, text }) => {
      setComposing(null)
      // The page only sends from a line, so these are always set
      if (file && side && lines)
        setSent((prev) => [
          ...prev,
          { id: ++sentId.current, file, side, lines, quote, text },
        ])
    },
  })

  const resolveMutation = useMutation({
    mutationFn: ({ file, line }: { file: string; line: number }) =>
      apiFetch('api/comment', {
        method: 'DELETE',
        body: { file, line },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['diff'] }),
  })

  // Memoize patch parsing so it doesn't re-run on viewed state changes. These
  // are "partial" diffs (no full-file context), used for initial paint and as
  // the fallback when full contents aren't available. A file swapped for
  // a symlink, or the reverse, parses as two entries sharing one name.
  // CodeView needs one item per id, so the merge helper folds them into
  // a single entry first.
  const patch = data?.patch
  // The last parse of each file. A refetch reuses it for a file whose content
  // hasn't changed, so the file keeps its identity: the open comment box stays
  // put (it can't relocate onto lines revealed by expansion, which a fresh
  // partial parse lacks) and the library keeps the file's expanded hunks.
  // Mutated during render, like versionsRef below: the same patch always
  // yields the same reuse.
  const parsedFilesRef = useRef(new Map<string, FileDiffMetadata>())
  const { patchFiles, treePaths, treeStatus } = useMemo(() => {
    if (!patch) return { patchFiles: [], treePaths: [], treeStatus: [] }
    const parsed = mergeDuplicateFiles(
      parsePatchFiles(patch).flatMap((p) => p.files),
    ).toSorted((a, b) => compareTreeOrder(a.name, b.name))
    const status: GitStatusEntry[] = parsed.flatMap((f) => {
      const s = TREE_STATUS[f.type]
      return s ? [{ path: f.name, status: s }] : []
    })
    const files = parsed.map((f) => {
      const file = normalizeFileType(f)
      const prev = parsedFilesRef.current.get(file.name)
      return prev && sameFileVersion(prev, file) ? prev : file
    })
    parsedFilesRef.current = new Map(files.map((f) => [f.name, f]))
    return {
      patchFiles: files,
      treePaths: parsed.map((f) => f.name),
      treeStatus: status,
    }
  }, [patch])
  const nextPatch = nextDiff?.patch
  const changes = useMemo(() => {
    if (nextPatch === undefined) return null
    const parse = (p: string) =>
      mergeDuplicateFiles(parsePatchFiles(p).flatMap((x) => x.files))
    return diffChanges(parse(patch ?? ''), parse(nextPatch)).toSorted((a, b) =>
      compareTreeOrder(a.name, b.name),
    )
  }, [patch, nextPatch])

  // Hunk expansion needs "non-partial" diffs built from full file contents: the
  // library reads revealed lines straight out of the full content arrays. It
  // fetches them itself through the `loadDiffFiles` option below, on the first
  // click of an expand control — so a file the user never expands never pays
  // for the fetch or the full-file tokenization. The cost is that an unexpanded
  // file stays a partial diff, and Shiki tokenizes only its patch lines: inside
  // a construct the patch truncates (a JSON object, a block comment) colors can
  // differ from the full-file result until the file is expanded.
  const expandable = data?.expandable ?? false

  // The fetch behind `loadDiffFiles`. Routed through react-query's cache (keyed
  // by content hash, same key as the expand-all queries below) so the two
  // expansion paths share one request per file version.
  const fetchContents = useCallback(
    (file: FileDiffMetadata) => {
      const params = new URLSearchParams({ path: file.name })
      if (file.prevName) params.set('oldPath', file.prevName)
      return qc.fetchQuery({
        queryKey: ['file-contents', file.name, data?.fileHashes[file.name]] as const,
        queryFn: () => apiFetch<FileContentsResponse>(`api/file-contents?${params}`),
        staleTime: Infinity,
      })
    },
    [qc, data],
  )
  // Held in a ref so the CodeView options object (which re-renders every item
  // when its identity changes) doesn't depend on the current file hashes.
  const fetchContentsRef = useRef(fetchContents)
  fetchContentsRef.current = fetchContents

  // The header's expand-all-lines button needs the whole file as a single hunk,
  // which the library's incremental expansion can't produce — so those files
  // still get fetched here and re-parsed at whole-file context. Only files the
  // user actually expanded are fetched.
  const contentQueries = useQueries({
    queries: patchFiles.map((f) => {
      const hash = data?.fileHashes[f.name]
      const params = new URLSearchParams({ path: f.name })
      if (f.prevName) params.set('oldPath', f.prevName)
      return {
        queryKey: ['file-contents', f.name, hash] as const,
        queryFn: () => apiFetch<FileContentsResponse>(`api/file-contents?${params}`),
        enabled: expandable && f.hunks.length > 0 && (expandedFiles[f.name] ?? false),
        staleTime: Infinity,
      }
    }),
  })

  // Map of loaded contents by file name, and the files whose contents are
  // still loading. contentQueries is a fresh array each render, so this
  // recomputes often, but it's just a small map build.
  const { contentsByFile, loadingContents } = useMemo(() => {
    const map = new Map<string, FileContentsResponse>()
    const loading = new Set<string>()
    patchFiles.forEach((f, i) => {
      const q = contentQueries[i]
      if (q?.data) map.set(f.name, q.data)
      else if (q?.isFetching) loading.add(f.name)
    })
    return { contentsByFile: map, loadingContents: loading }
  }, [patchFiles, contentQueries])

  // Re-parse expand-all files at whole-file context; everything else keeps its
  // patch parse (which the library hydrates in place as needed).
  // parseDiffFromFile (jsdiff) is cached per file+content so it doesn't re-run
  // on unrelated renders.
  const parsedCacheRef = useRef(
    new Map<string, { old: string | null; new: string | null; diff: FileDiffMetadata }>(),
  )
  const files = useMemo(() => {
    return patchFiles.map((f) => {
      if (!(expandedFiles[f.name] ?? false)) return f
      const c = contentsByFile.get(f.name)
      const cached = parsedCacheRef.current.get(f.name)
      // Until an edited file's new contents load, keep showing the old version
      // whole, rather than its partial patch: the comment box relocates from
      // whole file to whole file, instead of losing a line the patch omits.
      if (!c && cached && loadingContents.has(f.name)) return cached.diff
      if (!c || (c.oldContents == null && c.newContents == null)) return f
      if (cached && cached.old === c.oldContents && cached.new === c.newContents) {
        return cached.diff
      }
      // Whole-file context so the entire file renders as one hunk.
      const diff = {
        ...normalizeFileType(
          parseDiffFromFile(
            { name: f.prevName ?? f.name, contents: c.oldContents ?? '' },
            { name: f.name, contents: c.newContents ?? '' },
            { context: Number.MAX_SAFE_INTEGER },
          ),
        ),
        // parseDiffFromFile has no object IDs to give; relocateLine compares them.
        prevObjectId: f.prevObjectId,
        newObjectId: f.newObjectId,
      }
      parsedCacheRef.current.set(f.name, {
        old: c.oldContents,
        new: c.newContents,
        diff,
      })
      return diff
    })
  }, [patchFiles, contentsByFile, loadingContents, expandedFiles])

  // Navigable lines per file for the j/k cursor: addition-side line numbers
  // (context + additions; deletions are skipped), derived from hunk metadata
  // rather than the DOM.
  const fileLines = useMemo(() => {
    const map = new Map<string, number[]>()
    for (const f of files) {
      const lines: number[] = []
      for (const h of f.hunks) {
        for (let i = 0; i < h.additionCount; i++) lines.push(h.additionStart + i)
      }
      map.set(f.name, lines)
    }
    return map
  }, [files])

  const openComposer = useCallback(
    (file: string, side: Side, first: number, line: number, text?: SelectedText) => {
      const diff = files.find((f) => f.name === file)
      if (!diff) return
      commentMutation.reset()
      sendMutation.reset()
      draftRef.current = ''
      setComposing((prev) => ({
        file,
        side,
        first,
        line,
        diff,
        text,
        opened: (prev?.opened ?? 0) + 1,
      }))
    },
    [files, commentMutation, sendMutation],
  )
  // A refetched diff can move the open comment box's line, or drop it. The
  // box follows the line, and closes when it can't be placed: an open box
  // blocks most shortcuts, and a box on the wrong line would write its
  // comment there.
  const composing = useMemo(() => {
    if (!composingState) return null
    const { file, side, first, line, diff } = composingState
    const fileDiff = files.find((f) => f.name === file)
    if (!fileDiff) return null
    if (fileDiff === diff) return composingState
    const moved = relocateLine(diff, fileDiff, side, line)
    const movedFirst = first === line ? moved : relocateLine(diff, fileDiff, side, first)
    if (moved === null || movedFirst === null) return null
    // relocateLine only moves a line whose text is unchanged, so the
    // selection's columns still hold
    return { ...composingState, first: movedFirst, line: moved, diff: fileDiff }
  }, [composingState, files])
  // Commit the move or the close in the same render, so the box never shows
  // in its old place. A closed box's draft goes in a toast, since the box
  // can't come back.
  const [closedDraft, setClosedDraft] = useState<{ text: string } | null>(null)
  if (composingState && composing !== composingState) {
    setComposing(composing)
    if (!composing && draftRef.current.trim()) setClosedDraft({ text: draftRef.current })
  }
  useEffect(() => {
    if (!closedDraft) return
    showToast(
      <>
        Comment box closed: its line changed or left the diff
        <Button onClick={() => void navigator.clipboard.writeText(closedDraft.text)}>
          Copy draft
        </Button>
      </>,
      15_000,
    )
  }, [closedDraft, showToast])
  // Cancel and submit clear the draft, so reopening the same line starts empty.
  useEffect(() => {
    if (!composingState) draftRef.current = ''
  }, [composingState])
  const composingRef = useRef(composing)
  composingRef.current = composing

  // j/k line cursor: a (file, line) position on the additions side. Drawn
  // through each item's editor active line (see instancesRef below) so cursor
  // moves don't bump item versions. Ref-mirrored for the key handler.
  const [cursor, setCursor] = useState<{ file: string; line: number } | null>(null)
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor

  // Derive optimistic viewed state from pending mutations
  const viewed = useMemo(() => {
    const base = { ...data?.viewed }
    if (markMutation.isPending && markMutation.variables) {
      const { file, hash, mark } = markMutation.variables
      if (mark) base[file] = hash
      else delete base[file]
    }
    if (unviewAllMutation.isPending && unviewAllMutation.variables) {
      for (const { file } of unviewAllMutation.variables) delete base[file]
    }
    return base
  }, [
    data,
    markMutation.isPending,
    markMutation.variables,
    unviewAllMutation.isPending,
    unviewAllMutation.variables,
  ])
  // Files whose viewed hash matches their current content, for the tree.
  const viewedFiles = useMemo(() => {
    const set = new Set<string>()
    if (!data) return set
    for (const [file, hash] of Object.entries(data.fileHashes)) {
      if (viewed[file] === hash) set.add(file)
    }
    return set
  }, [data, viewed])

  // The walkthrough is fetched on its own and polled, so an agent can write
  // or rewrite it while the page is open. It changes no code, so it's swapped
  // in directly rather than waiting for Refresh as the diff does.
  const walkthroughPath = data?.walkthrough ?? null
  const { data: walkthroughData, error: walkthroughError } = useQuery({
    queryKey: ['walkthrough'],
    queryFn: () => apiFetch<WalkthroughResponse>('api/walkthrough'),
    enabled: walkthroughPath != null,
    refetchInterval: data?.poll ? POLL_MS : false,
    retry: false,
  })
  const walkthrough = useMemo(() => {
    if (!walkthroughData) return null
    return resolveWalkthrough(
      parseWalkthrough(walkthroughData.source),
      patchFiles.map((f) => ({ path: f.name, oldPath: f.prevName })),
    )
  }, [walkthroughData, patchFiles])
  const sidebarMode: SidebarMode | null = walkthroughPath == null ? null : sidebarModeState
  const toggleSidebarMode = useCallback(() => {
    if (walkthroughPath == null) return
    const next = sidebarModeState === 'walkthrough' ? 'files' : 'walkthrough'
    saveSidebarMode(next)
    setSidebarModeState(next)
    // Switching is a request to see the other sidebar, so open it
    setTreeOpen(true)
  }, [walkthroughPath, sidebarModeState, setTreeOpen])
  // In walkthrough mode the diff follows the walkthrough's order, so n/p and
  // scrolling go through it group by group.
  const fileOrder = useMemo(
    () =>
      sidebarMode === 'walkthrough' && walkthrough ? walkthroughOrder(walkthrough) : null,
    [sidebarMode, walkthrough],
  )
  const fileStats = useMemo(
    () => new Map(patchFiles.map((f) => [f.name, getFileStats(f)])),
    [patchFiles],
  )

  const commentsEnabled = data?.commentsEnabled ?? false
  const send = data?.send ?? false

  const [showHelp, setShowHelp] = useState(false)
  const [showCommentsInfo, setShowCommentsInfo] = useState(false)
  const codeViewRef = useRef<CodeViewHandle<AnnotationMeta, undefined>>(null)
  const getItemTop = useCallback(
    (id: string) => codeViewRef.current?.getInstance()?.getTopForItem(id),
    [],
  )
  // Clicking the gutter "+" leaves a line selection behind, and the library
  // pins the "+" to a selection. Clear it once the comment box closes, or the
  // "+" stops following the pointer.
  useEffect(() => {
    if (!composingState) codeViewRef.current?.getInstance()?.setSelectedLines(null)
  }, [composingState])
  // Latest scroll offset, tracked for file navigation (n/p). Kept in a ref so
  // scrolling doesn't trigger re-renders; the key handler reads it on demand.
  const scrollTopRef = useRef(0)

  // The focused file: the target of the file-scoped shortcuts (n/p, j/k, e, v)
  // and the header highlight. Stepped directly by n/p — on an all-collapsed
  // diff the scroll may not move at all, so focus can't be derived from scroll
  // position alone — and re-synced to the top-of-viewport file when the user
  // scrolls. A ref mirrors the state so the window-level key handler reads the
  // live value without re-subscribing on every scroll.
  const [focusedFile, setFocusedFile] = useState<string | null>(null)
  const focusedFileRef = useRef<string | null>(null)
  const setFocused = useCallback((name: string | null) => {
    focusedFileRef.current = name
    setFocusedFile(name)
  }, [])

  // Programmatic scrolls (n/p, j/k, collapse re-anchoring) must not re-derive
  // focus from intermediate scroll positions — n/p already set it. Mark before
  // issuing a scrollTo; onScroll skips focus sync while marked, and the mark
  // expires shortly after scrolling settles (or immediately if no scroll
  // event ever fires) so user scrolls sync focus again.
  const programmaticScrollRef = useRef(false)
  const scrollSettleTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollRef.current = true
    clearTimeout(scrollSettleTimer.current)
    scrollSettleTimer.current = setTimeout(() => {
      programmaticScrollRef.current = false
    }, 200)
  }, [])
  const isProgrammaticScroll = useCallback(() => programmaticScrollRef.current, [])

  // Mirror items in a ref so onScroll can stay identity-stable.
  const itemsRef = useRef<readonly CodeViewDiffItem<AnnotationMeta>[]>([])
  const onScroll = useCallback(
    (scrollTop: number, viewer: { getTopForItem(id: string): number | undefined }) => {
      scrollTopRef.current = scrollTop
      if (programmaticScrollRef.current) {
        markProgrammaticScroll() // push the expiry out while frames keep coming
        return
      }
      setFocused(topFileName(viewer, scrollTop, itemsRef.current))
    },
    [setFocused, markProgrammaticScroll],
  )

  // Build the CodeView item list. CodeView only re-renders an item when its
  // `version` changes, so we bump version whenever any rendered input for a
  // file changes: the fileDiff object itself (expand-all swaps in a whole-file
  // re-parse), its content hash (which also covers review annotations, since
  // those are derived from diff content), the composing-form line, or its
  // collapsed state. diffStyle is deliberately not in the key: an `options`
  // change makes the library re-render every item on its own. Neither is
  // isPartial: loadDiffFiles hydration flips it by mutating the fileDiff in
  // place, and the library re-renders the item itself when it does.
  //
  // The map is mutated during render, which is safe here: writes are
  // idempotent per key and versions only increase, so a StrictMode double
  // render or a discarded concurrent render can't produce an inconsistent
  // version for a given key.
  const versionsRef = useRef(
    new Map<string, { key: string; fileDiff: FileDiffMetadata; version: number }>(),
  )
  const items = useMemo<CodeViewDiffItem<AnnotationMeta>[]>(() => {
    if (!data) return []
    const list = files.map((fileDiff, i) => {
      const name = fileDiff.name
      // The worker pool caches highlighted output by cacheKey, which the
      // library defaults to the file name. A refetched diff with new content
      // under the same name (e.g. right after a comment is written or
      // resolved) would then render the stale highlight until reload. Key on
      // the content hash, and separate the patch parse from the whole-file
      // expand-all parse since they hold different lines for the same hash.
      // Set it only once per object: loadDiffFiles hydrates a patch diff in
      // place and gives it its own `:hydrated` key, and putting the patch key
      // back would pair the hydrated lines with the patch-only highlight.
      // The inputs never change for a given object anyway, since a new patch
      // or hash means a new parse.
      const hash = data.fileHashes[name] ?? ''
      fileDiff.cacheKey ??= `${name}|${hash}|${fileDiff === patchFiles[i] ? 'patch' : 'full'}`
      const syntax = data.commentSyntaxes[name]
      const annotations = commentsEnabled
        ? detectReviewComments(
            fileDiff,
            name,
            !syntax || (!('sections' in syntax) && syntax.prefix === ''),
          )
        : []
      const notice = fileNotice(fileDiff)
      if (notice) {
        annotations.push({
          side: fileDiff.type === 'deleted' ? 'deletions' : 'additions',
          lineNumber: 0,
          metadata: { type: 'notice', message: notice },
        })
      }
      // Sent comments go before the box, so a follow-up on the same line
      // opens under what was already sent.
      const sentHere: string[] = []
      for (const s of sent) {
        if (s.file !== name) continue
        const line = nearestLine(fileDiff, s.side, s.lines[1])
        if (line === null) continue
        annotations.push({
          side: s.side,
          lineNumber: line,
          metadata: { type: 'sent', sent: s },
        })
        sentHere.push(`${s.id}@${line}`)
      }
      // A box on part of a line goes inside the line instead (see inlineBox)
      const composingHere = composing?.file === name && !composing.text?.columns
      if (composingHere) {
        annotations.push({
          side: composing.side,
          lineNumber: composing.line,
          metadata: { type: 'composing', file: name },
        })
      }
      const isCollapsed = collapsed[name] ?? false
      const composingLine = composingHere ? `${composing.side}${composing.line}` : -1
      const key = `${data.fileHashes[name] ?? ''}|${composingLine}|${sentHere.join(',')}|${isCollapsed ? 1 : 0}`
      const prev = versionsRef.current.get(name)
      const changed = !prev || prev.key !== key || prev.fileDiff !== fileDiff
      const version = changed ? (prev?.version ?? 0) + 1 : prev.version
      if (changed) versionsRef.current.set(name, { key, fileDiff, version })
      return {
        id: name,
        type: 'diff',
        fileDiff,
        annotations,
        collapsed: isCollapsed,
        version,
      } satisfies CodeViewDiffItem<AnnotationMeta>
    })
    if (!fileOrder) return list
    const at = (id: string) => fileOrder.get(id) ?? Infinity
    return list.toSorted((a, b) => at(a.id) - at(b.id))
  }, [files, patchFiles, data, composing, sent, collapsed, commentsEnabled, fileOrder])
  itemsRef.current = items
  const commentCounts = useMemo(
    () =>
      new Map(
        items.map((it) => [
          it.id,
          (it.annotations ?? []).filter(
            (a) => a.metadata?.type === 'review' || a.metadata?.type === 'sent',
          ).length,
        ]),
      ),
    [items],
  )

  // The header highlight falls back to the first file before any focus exists
  // or when the focused file is no longer in the diff (e.g. removed by a
  // refetch) — matching currentIndex()'s fallback so the highlight always
  // agrees with the file the shortcuts act on.
  const effectiveFocused =
    focusedFile != null && items.some((it) => it.id === focusedFile)
      ? focusedFile
      : (items[0]?.id ?? null)

  // CodeView's controlled setItems path doesn't scroll-anchor across layout
  // changes, so collapsing the file pinned to the top of the viewport leaves
  // scrollTop pointing at whatever content slid up into its place. Before
  // toggling collapse on a file whose top is at or above the viewport top,
  // record it here; after the items rebuild, re-anchor its header to the top.
  const pendingAnchorRef = useRef<string | null>(null)
  const anchorIfTopFile = useCallback((name: string) => {
    const top = codeViewRef.current?.getInstance()?.getTopForItem(name)
    if (top != null && top <= scrollTopRef.current + 4) {
      pendingAnchorRef.current = name
    }
  }, [])

  // Marks a file viewed, collapsing it, or unviewed, opening it: the file
  // header's checkbox, v, and the walkthrough's checkboxes
  const toggleViewed = useCallback(
    (name: string) => {
      const hash = data?.fileHashes[name]
      if (!hash) return
      const mark = viewed[name] !== hash
      anchorIfTopFile(name)
      setCollapsed((prev) => ({ ...prev, [name]: mark }))
      markMutation.mutate({ file: name, hash, mark })
    },
    [data, viewed, anchorIfTopFile, markMutation],
  )

  // Scroll a file's header to the top of the viewport. CodeView's scrollTo
  // marks the target settled on the first frame, before the newly rendered
  // target file has been measured; when the measurement changes the layout,
  // its scroll anchoring keeps the *previous* top file in place and the jump
  // is silently undone (a tree click or n/p that "does nothing"). Re-check
  // for a few frames and re-issue while the header isn't where it should be.
  // Bounded, so a clamped target (the last file can't reach the top) just
  // gives up quietly.
  //
  // Only the most recent target's loop may re-issue. Held-down n/p starts a
  // new loop every repeat, and scrollTo only queues a render for the next
  // frame, so an older loop would read the newer target's position as drift
  // and scroll back to its own file; the newer loop then undoes that, and the
  // two alternate until the older one runs out of frames. The ref holds the
  // in-flight target and clears when its loop ends.
  const anchorTargetRef = useRef<string | null>(null)
  const scrollItemToStart = useCallback(
    (id: string) => {
      const handle = codeViewRef.current
      if (!handle) return
      anchorTargetRef.current = id
      markProgrammaticScroll()
      handle.scrollTo({ type: 'item', id, align: 'start' })
      let frames = 0
      const done = () => {
        if (anchorTargetRef.current === id) anchorTargetRef.current = null
      }
      const check = () => {
        if (anchorTargetRef.current !== id) return // superseded
        const inst = codeViewRef.current?.getInstance()
        if (!inst || ++frames > 8) return done()
        const top = inst.getTopForItem(id)
        if (top == null) return done()
        if (Math.abs(top - inst.getScrollTop()) > 1) {
          markProgrammaticScroll()
          codeViewRef.current?.scrollTo({ type: 'item', id, align: 'start' })
        }
        requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    },
    [markProgrammaticScroll],
  )

  // A click in the file tree: same move as n/p minus the line cursor. The
  // drawer would cover the file, so it closes.
  const onTreeSelect = useCallback(
    (path: string) => {
      if (!itemsRef.current.some((it) => it.id === path)) return
      setFocused(path)
      scrollItemToStart(path)
      setDrawerOpen(false)
    },
    [setFocused, scrollItemToStart],
  )

  useLayoutEffect(() => {
    const name = pendingAnchorRef.current
    if (!name) return
    pendingAnchorRef.current = null
    markProgrammaticScroll()
    codeViewRef.current?.scrollTo({
      type: 'item',
      id: name,
      align: 'start',
      behavior: 'instant',
    })
  }, [items, markProgrammaticScroll])

  // The cursor is drawn as each item's editor active line rather than as a
  // line selection, because the library pins the gutter "+" to a selection and
  // stops moving it on hover. Mounted instances are tracked from onPostRender,
  // which also re-applies the cursor when an element is (re)mounted or pooled.
  const instancesRef = useRef(new Map<string, ActiveLineTarget>())
  useEffect(() => {
    for (const [file, instance] of instancesRef.current) {
      instance.setEditorActiveLine(cursor?.file === file ? cursor.line : null)
    }
  }, [cursor])

  const renderCustomHeader = useCallback(
    (item: CodeViewItem<AnnotationMeta>) => {
      if (item.type !== 'diff') return null
      const name = item.id
      const hash = data?.fileHashes[name]
      const viewedHash = viewed[name]
      const isViewed = hash != null && viewedHash === hash
      const isStale = viewedHash != null && hash != null && viewedHash !== hash
      const isCollapsed = collapsed[name] ?? false
      // Show the expand control for any text diff (files with hunks); binary /
      // pure-rename diffs have no lines to expand. When the diff range can't
      // serve full contents at all, leave it visible but disabled with a tooltip
      // explaining why, rather than letting it silently vanish. A collapsed file
      // isn't disabled: expanding it also opens it (see onToggleExpand).
      const showExpand = item.fileDiff.hunks.length > 0
      const expandDisabledReason = expandable
        ? null
        : data?.interdiff
          ? "Line expansion isn't available for interdiffs"
          : "Line expansion isn't available for this diff range"
      return (
        <FileHeader
          fileDiff={item.fileDiff}
          isViewed={isViewed}
          isStale={isStale}
          generated={data?.generated.includes(name) ?? false}
          collapsed={isCollapsed}
          focused={name === effectiveFocused}
          showExpand={showExpand}
          expandDisabledReason={expandDisabledReason}
          expanded={expandedFiles[name] ?? false}
          onToggleCollapse={() => {
            anchorIfTopFile(name)
            setCollapsed((prev) => ({ ...prev, [name]: !isCollapsed }))
          }}
          onToggleViewed={() => toggleViewed(name)}
          onToggleExpand={() => {
            anchorIfTopFile(name)
            const willExpand = !(expandedFiles[name] ?? false)
            setExpandedFiles((prev) => ({ ...prev, [name]: willExpand }))
            // Expanding a collapsed file also opens it — otherwise the revealed
            // lines would sit behind a hidden body.
            if (willExpand && isCollapsed) {
              setCollapsed((prev) => ({ ...prev, [name]: false }))
            }
          }}
        />
      )
    },
    [
      data,
      viewed,
      collapsed,
      expandable,
      expandedFiles,
      toggleViewed,
      anchorIfTopFile,
      effectiveFocused,
    ],
  )

  // The open comment box, for the annotation under its last line or, on
  // part of a line, inside the line (see inlineBox). `fileDiff` is the item's, which
  // has any lines expanded since the box opened.
  const renderComposer = useCallback(
    (fileDiff: FileDiffMetadata | null) => {
      if (!composing) return null
      const { file, side, first, line, text: selected } = composing
      const columns = selected?.columns ?? null
      return (
        <CommentForm
          key={composing.opened}
          copy={selected?.copy ?? null}
          initialText={draftRef.current}
          onTextChange={(text) => {
            draftRef.current = text
          }}
          onSubmit={(text) => {
            const diff = composingRef.current?.diff
            const lineText = diff && diffLineText(diff, 'additions', line)
            if (lineText === undefined) return
            commentMutation.mutate({
              file,
              afterLine: line,
              lineText,
              text,
              lineCount: line - first + 1,
              quote: (columns && selected?.quote) || undefined,
            })
          }}
          onSend={
            data?.send
              ? (text) =>
                  sendMutation.mutate({
                    file,
                    side,
                    lines: [first, line],
                    columns,
                    quote: columns && selected ? selected.quote : null,
                    code: fileDiff && lineContext(fileDiff, side, first, line),
                    changes: fileDiff && lineChanges(fileDiff, side, first, line),
                    blob: fileDiff && sideBlob(fileDiff, side),
                    text,
                  })
              : undefined
          }
          inlineUnavailable={
            !commentsEnabled
              ? 'Inline comments need the diff to end at the working copy'
              : side === 'deletions'
                ? 'Inline comments go on the new side of the diff'
                : null
          }
          onCancel={() => setComposing(null)}
          submitting={
            (commentMutation.isPending && commentMutation.variables?.file === file) ||
            sendMutation.isPending
          }
          error={
            commentMutation.variables?.file === file && commentMutation.error
              ? commentMutation.error.message
              : (sendMutation.error?.message ?? null)
          }
          syntax={data?.commentSyntaxes[file] ?? null}
        />
      )
    },
    [commentMutation, sendMutation, data, composing, commentsEnabled],
  )

  const renderAnnotation = useCallback(
    (
      annotation: LineAnnotation<AnnotationMeta> | DiffLineAnnotation<AnnotationMeta>,
      _fileOrDiff: unknown,
      item: CodeViewItem<AnnotationMeta>,
    ) => {
      const meta = annotation.metadata
      if (!meta) return null
      if (meta.type === 'notice') {
        return <div className="file-notice">{meta.message}</div>
      }
      const file = item.id
      if (meta.type === 'review') {
        return (
          <div className="review-annotation">
            <span className="review-annotation-lines">
              {meta.target.start === meta.target.end
                ? `Line ${meta.target.start}`
                : `Lines ${meta.target.start}–${meta.target.end}`}
            </span>
            <Button onClick={() => resolveMutation.mutate({ file, line: meta.startLine })}>
              Resolve comment
            </Button>
          </div>
        )
      }
      if (meta.type === 'sent') {
        const { id, quote, text } = meta.sent
        return (
          <div className="sent-comment">
            <div className="sent-comment-head">
              <span className="sent-comment-label">Sent</span>
              {quote && <span className="comment-quote">{shortQuote(quote, 120)}</span>}
              <button
                type="button"
                className="sent-comment-dismiss"
                aria-label="Dismiss"
                title="Dismiss"
                onClick={() => setSent((prev) => prev.filter((s) => s.id !== id))}
              >
                ×
              </button>
            </div>
            <div className="sent-comment-text">{text}</div>
          </div>
        )
      }
      if (meta.type === 'composing')
        return renderComposer(item.type === 'diff' ? item.fileDiff : null)
      return null
    },
    [resolveMutation, renderComposer],
  )

  // Gutter-utility click (start a comment). Routed through a ref so the
  // CodeView options object can stay stable across renders.
  const gutterClickRef = useRef<
    (range: SelectedLineRange, item: CodeViewItem<AnnotationMeta>) => void
  >(() => {})
  // With --send either side can be sent; otherwise only an inline marker
  // on the additions side is possible.
  const canComment = (side: Side) => send || (commentsEnabled && side === 'additions')
  gutterClickRef.current = (range, item) => {
    const side = range.side ?? 'additions'
    if (!canComment(side)) return
    // A drag from one side to the other has no single numbering, so it
    // covers only the line it ended on. Otherwise the box opens under the
    // last line, as on GitHub.
    const crossSide = range.endSide != null && range.endSide !== side
    const first = crossSide ? range.end : Math.min(range.start, range.end)
    const line = crossSide ? range.end : Math.max(range.start, range.end)
    const lineSide = crossSide ? range.endSide! : side
    if (insideReview(item, lineSide, first, line)) return
    openComposer(item.id, lineSide, first, line)
  }

  // Which item each rendered diff host shows, for text selections in it
  const hostFiles = useRef(new WeakMap<Element, string>())
  const hostOf = (file: string) =>
    [...document.querySelectorAll('diffs-container')].find(
      (h) => hostFiles.current.get(h) === file,
    )

  // Selecting text in the diff opens the comment box on it, unless the open
  // box has a draft. A click in the code closes an empty box.
  const selectionUp = (e: MouseEvent) => {
    if (e.button !== 0) return
    const path = e.composedPath()
    const inPath = (selector: string) =>
      path.some((n) => n instanceof Element && n.matches(selector))
    if (inPath('.comment-form, [data-gutter]')) return
    const empty = !draftRef.current.trim()
    const anchor = selectionAnchor([...document.querySelectorAll('diffs-container')])
    if (!anchor) {
      if (composingRef.current && empty && inPath('[data-line]')) setComposing(null)
      return
    }
    if (composingRef.current && !empty) return
    const file = hostFiles.current.get(anchor.host)
    const item = items.find((it) => it.id === file)
    const lastText = item && diffLineText(item.fileDiff, anchor.side, anchor.last)
    if (!file || !item || lastText === undefined) return
    const { side, first, last } = anchor
    if (!canComment(side)) return
    const columns: [number, number] = [
      anchor.columns[0],
      Math.min(anchor.columns[1], lastText.length),
    ]
    const whole = columns[0] === 0 && columns[1] === lastText.length
    if (!whole && first === last && columns[0] >= columns[1]) return
    if (insideReview(item, side, first, last)) return
    openComposer(file, side, first, last, {
      columns: whole ? null : columns,
      quote: quoteText(item.fileDiff, side, first, last, columns),
      copy: window.getSelection()?.toString() ?? '',
    })
    // Whole lines look as they do from the gutter "+"; part of a line has its
    // own highlight, so lines selected before are unmarked
    codeViewRef.current
      ?.getInstance()
      ?.setSelectedLines(
        whole ? { id: file, range: { start: first, end: last, side } } : null,
      )
  }
  const selectionUpRef = useRef<(e: MouseEvent) => void>(() => {})
  selectionUpRef.current = (e) => {
    selectionUp(e)
    // A triple-click took the box out of its line (selectionDownRef). If it
    // didn't open another box, the box goes back.
    if (composingRef.current?.text?.columns && !inlineBox.assignedSlot)
      markQuoteRef.current()
  }
  // A triple-click selects a paragraph, which the box the double-click
  // opened inside the line splits in two. With nothing written in it yet,
  // the box goes before the browser picks the paragraph.
  const selectionDownRef = useRef<(e: MouseEvent) => void>(() => {})
  selectionDownRef.current = (e) => {
    if (e.detail < 3 || !composingRef.current?.text?.columns || draftRef.current.trim())
      return
    if (e.composedPath().some((n) => n instanceof Element && n.matches('.comment-form')))
      return
    for (const h of document.querySelectorAll('diffs-container')) {
      if (h.shadowRoot) closeLine(h.shadowRoot, INLINE_SLOT)
    }
  }
  useEffect(() => {
    if (!send && !commentsEnabled) return
    const onMouseDown = (e: MouseEvent) => selectionDownRef.current(e)
    const onMouseUp = (e: MouseEvent) => selectionUpRef.current(e)
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('mouseup', onMouseUp)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('mouseup', onMouseUp)
    }
  }, [send, commentsEnabled])

  // A box on part of a line shows inside the line, after the screen row the
  // text ends on: it's slotted into the item host, into a slot put in the
  // line (openLineAt). The host and line change as items rerender, so this
  // one element moves between them.
  const [inlineBox] = useState(() => {
    const div = document.createElement('div')
    div.slot = INLINE_SLOT
    div.className = 'comment-inline'
    return div
  })

  // Focusing the box clears the browser's selection, so a highlight keeps the
  // text it's on marked. Rerun when the box moves and when the host rerenders.
  const markQuoteRef = useRef(() => {})
  markQuoteRef.current = () => {
    const c = composingRef.current
    const columns = c?.text?.columns
    const host = c && columns ? hostOf(c.file) : undefined
    const range = (host && textRange(host, c!.side, c!.first, c!.line, columns!)) || null
    for (const h of document.querySelectorAll('diffs-container')) {
      if (h.shadowRoot && h !== host) closeLine(h.shadowRoot, INLINE_SLOT)
    }
    if (host?.shadowRoot && range) {
      if (inlineBox.parentElement !== host) host.append(inlineBox)
      openLineAt(host.shadowRoot, range, INLINE_SLOT)
    } else inlineBox.remove()
    if (!('highlights' in CSS)) return
    if (range) CSS.highlights.set('comment-quote', new Highlight(range))
    else CSS.highlights.delete('comment-quote')
  }
  // Before the box focuses its textarea (a passive effect), which it can only
  // do once it's in the line
  useLayoutEffect(() => markQuoteRef.current(), [composing])

  const options = useMemo<CodeViewOptions<AnnotationMeta, undefined>>(
    () => ({
      // themeType pins the shadow roots' color-scheme — they don't inherit the
      // page's value ('system' leaves their :host default of `light dark`,
      // following the OS).
      theme: DIFF_THEME,
      themeType: theme,
      preferredHighlighter: HIGHLIGHTER,
      diffStyle,
      // The library lays out collapsed files (and unmeasured estimates) from
      // these metrics rather than the DOM. Its diffHeaderHeight default (44)
      // is for its own header; ours renders at 40px (.file-header: 28px
      // controls + 2*5px padding + 2*1px borders). With the wrong value,
      // computed scroll height overshoots actual content by 4px per collapsed
      // file, and the sticky container's bottom-clamp turns that into a
      // visible downward shift of all content whenever the diff fits the
      // viewport (e.g. everything collapsed) — content then "jumps" on any
      // fits/overflows transition. paddingBottom 0 matches DIFF_CSS, which
      // drops the gap below the last line.
      itemMetrics: { diffHeaderHeight: 40, paddingBottom: 0 },
      diffIndicators: 'classic',
      hunkSeparators: 'line-info-basic',
      overflow: 'wrap',
      // NOTE: do not set disableFileHeader. The custom header (renderCustomHeader)
      // is portaled into a <slot name="custom-header-slot"> that the library only
      // emits inside its header region — and disableFileHeader removes that region
      // entirely, so the slot never exists and the portal has nowhere to land.
      stickyHeaders: true,
      // paddingTop 0 (default 8): the first file header sits at the scroll
      // edge, where the sticky header pins anyway, so the file tree sidebar's
      // top border lines up with it whether or not the diff is scrolled.
      // gap 12 (default 8) separates file cards; 8 read as too tight.
      // paddingBottom is the library's 8 plus the 16 that used to be the
      // scroller's CSS padding (see .codeview-root in styles.css). The
      // walkthrough banner's room is the CodeView header, not paddingTop
      // (see renderBannerRoom).
      layout: { paddingTop: 0, paddingBottom: 24, gap: MARGIN_GAP },
      // We bind Cmd/Ctrl+F globally on window so it works before the diff is
      // focused and from the file tree or a comment box.
      searchOptions: { disableShortcuts: true },
      // Find opens a collapsed file when jumping to a match inside it; mirror
      // that into React state so the header chevron and later renders agree.
      onItemCollapsedChange: (_item, nextItem) => {
        const next = nextItem.collapsed ?? false
        setCollapsed((prev) =>
          (prev[nextItem.id] ?? false) === next ? prev : { ...prev, [nextItem.id]: next },
        )
      },
      enableGutterUtility: commentsEnabled || send,
      // Hydrates a partial diff with full file contents on the first expand
      // click, then re-renders the item itself. Setting it is also what makes
      // the library draw expand controls on partial diffs at all, so leave it
      // off when the diff range can't serve contents.
      loadDiffFiles: expandable
        ? async (fileDiff) => {
            const c = await fetchContentsRef.current(fileDiff)
            return {
              oldFile: {
                name: fileDiff.prevName ?? fileDiff.name,
                contents: c.oldContents ?? '',
              },
              newFile: { name: fileDiff.name, contents: c.newContents ?? '' },
            }
          }
        : undefined,
      unsafeCSS: send ? DIFF_CSS : DIFF_CSS + ADDITIONS_ONLY_CSS,
      onGutterUtilityClick: (range, context) => gutterClickRef.current(range, context.item),
      // Re-tag review-comment lines whenever an item (re)renders. Runs per item
      // and re-derives tags from scratch, so pooled/recycled elements never keep
      // stale highlights from a previously-rendered file.
      onPostRender: (node, instance, phase, context) => {
        const id = context.item.id
        const instances = instancesRef.current
        if (phase === 'unmount') {
          if (instances.get(id) === instance) instances.delete(id)
          hostFiles.current.delete(node)
          return
        }
        hostFiles.current.set(node, id)
        // A pooled instance may still be listed under the file it drew before.
        for (const [file, other] of instances) {
          if (other === instance && file !== id) instances.delete(file)
        }
        instances.set(id, instance)
        const cur = cursorRef.current
        instance.setEditorActiveLine(cur?.file === id ? cur.line : null)
        node.toggleAttribute(
          'data-file-notice',
          context.item.type === 'diff' && fileNotice(context.item.fileDiff) != null,
        )
        const { blocks, targets } = reviewRanges(context.item.annotations)
        tagReviewLines(node, blocks, targets)
        if (composingRef.current?.file === id) markQuoteRef.current()
      },
    }),
    [theme, diffStyle, commentsEnabled, send, expandable],
  )

  // Keyboard shortcuts. File navigation (n/p) and the focused-file actions
  // (e/v) operate on the focused file (header highlight); the j/k line cursor
  // moves through it and on into the next expanded file, and c comments on
  // the cursor line.
  useEffect(() => {
    // Index of the focused file (0 before any focus exists, matching the
    // effectiveFocused fallback).
    function currentIndex(): number {
      const idx = items.findIndex((it) => it.id === focusedFileRef.current)
      return idx < 0 ? 0 : idx
    }

    // Per-item virtualized instance, only available while the item is rendered.
    function renderedInstance(id: string) {
      const inst = codeViewRef.current?.getInstance()
      const rendered = inst?.getRenderedItems().find((r) => r.id === id)
      return rendered?.type === 'diff' ? rendered.instance : undefined
    }

    // Height of the sticky file header, which occludes the top of the viewport.
    function headerHeight(): number {
      return document.querySelector('.file-header')?.getBoundingClientRect().height ?? 0
    }

    // Is the line fully visible (below the sticky header, above the bottom)?
    function isLineVisible(file: string, line: number): boolean {
      const inst = codeViewRef.current?.getInstance()
      const itemTop = inst?.getTopForItem(file)
      const pos = renderedInstance(file)?.getLinePosition(line, 'additions')
      if (inst == null || itemTop == null || pos == null) return false
      const absTop = itemTop + pos.top
      const st = scrollTopRef.current
      return absTop >= st + headerHeight() && absTop + pos.height <= st + inst.getHeight()
    }

    // Lines the j/k cursor can land on: none while the file is collapsed.
    function cursorLines(file: string): number[] {
      return (collapsed[file] ?? false) ? [] : (fileLines.get(file) ?? [])
    }

    // The cursor stop after (or before) `line` in items[i], in document order.
    // Past either end of a file, or out of one with no stops, it continues
    // into the nearest file that has some.
    function step(start: number, line: number, down: boolean) {
      for (let i = start; i >= 0 && i < items.length; i += down ? 1 : -1) {
        const lines = cursorLines(items[i]!.id)
        // Every line of the files after the first counts.
        const from = i === start ? line : down ? -Infinity : Infinity
        const next = down ? lines.find((l) => l > from) : lines.findLast((l) => l < from)
        if (next != null) return { file: items[i]!.id, line: next }
      }
    }

    // First cursor line of `file` at or below the viewport top, or null.
    function firstVisibleLine(file: string): number | null {
      const lines = cursorLines(file)
      const inst = codeViewRef.current?.getInstance()
      const itemTop = inst?.getTopForItem(file)
      const ri = renderedInstance(file)
      if (!lines.length || inst == null || itemTop == null || ri == null) return null
      const viewTop = scrollTopRef.current + headerHeight() - itemTop
      // Lines are in layout order: binary search for the first one below viewTop.
      let lo = 0
      let hi = lines.length - 1
      let ans = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        const pos = ri.getLinePosition(lines[mid]!, 'additions')
        if (pos == null) return null
        if (pos.top >= viewTop) {
          ans = mid
          hi = mid - 1
        } else {
          lo = mid + 1
        }
      }
      return ans >= 0 ? lines[ans]! : null
    }

    function handler(e: KeyboardEvent) {
      // Cmd/Ctrl+K: focus the file search, opening the sidebar if it's
      // hidden. Checked before the input guard so it works from a comment box.
      if (e.key === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        if (!focusTreeSearch()) {
          focusSearchOnOpen.current = true
          // The search box is the file tree's, so leave the walkthrough
          if (sidebarMode === 'walkthrough') toggleSidebarMode()
          else setTreeOpen(true)
        }
        return
      }
      // Cmd/Ctrl+F: find across the diff (searchOptions.disableShortcuts turns
      // off CodeView's root-scoped listener so this one owns it everywhere).
      if (
        !e.defaultPrevented &&
        (e.key === 'f' || e.key === 'F') &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        !showHelp &&
        !showCommentsInfo &&
        codeViewRef.current
      ) {
        e.preventDefault()
        codeViewRef.current.openSearch()
        return
      }
      // Cmd/Ctrl+G / Cmd/Ctrl+Shift+G: step matches while search is open and
      // focus is outside .codeview-root (inside, CodeView handles it first).
      if (
        !e.defaultPrevented &&
        (e.key === 'g' || e.key === 'G') &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !showHelp &&
        !showCommentsInfo &&
        codeViewRef.current?.isSearchOpen()
      ) {
        e.preventDefault()
        codeViewRef.current.navigateSearch(e.shiftKey ? 'previous' : 'next')
        return
      }
      // Events from the tree's shadow root are retargeted to its host.
      // A checkbox (the walkthrough's viewed boxes) takes no typing, so
      // shortcuts still work once one is clicked.
      const origin = e.composedPath()[0]
      if (
        origin instanceof HTMLTextAreaElement ||
        (origin instanceof HTMLInputElement && origin.type !== 'checkbox')
      )
        return
      if (e.ctrlKey || e.metaKey || e.altKey) return

      switch (e.key) {
        case 'n':
        case 'p': {
          if (showHelp || composing || items.length === 0) break
          e.preventDefault()
          const inst = codeViewRef.current?.getInstance()
          if (!inst) break
          const cur = currentIndex()
          let target: number
          if (e.key === 'n') {
            if (cur === items.length - 1) break // already at the last file
            target = cur + 1
          } else {
            const curId = items[cur]!.id
            const curTop = inst.getTopForItem(curId) ?? 0
            // If scrolled into the body of the current file, snap to its top
            // first; otherwise step to the previous file. A scroll to the
            // current file's top that hasn't rendered yet (held-down p) counts
            // as already there, or every repeat would re-target the same file.
            const inBody =
              anchorTargetRef.current !== curId && scrollTopRef.current > curTop + 4
            target = inBody ? cur : Math.max(cur - 1, 0)
          }
          const targetId = items[target]!.id
          // Move focus immediately rather than waiting for the scroll-driven
          // sync, which may never fire (all-collapsed diffs don't scroll).
          setFocused(targetId)
          scrollItemToStart(targetId)
          const lines = fileLines.get(targetId)
          setCursor(lines?.length ? { file: targetId, line: lines[0]! } : null)
          break
        }
        case '[':
        case ']': {
          // Previous / next walkthrough group, by its first file. [ goes to
          // the start of the current group first, as p does for a file.
          if (showHelp || composing || sidebarMode !== 'walkthrough' || !walkthrough) break
          e.preventDefault()
          const groups = displayGroups(walkthrough).filter((g) => g.files.length > 0)
          const curId = items[currentIndex()]?.id
          const cur = groups.findIndex((g) => curId != null && g.files.includes(curId))
          const target =
            e.key === ']'
              ? groups[cur + 1]
              : cur > 0 && groups[cur]!.files[0] === curId
                ? groups[cur - 1]
                : groups[Math.max(cur, 0)]
          if (target) onTreeSelect(target.files[0]!)
          break
        }
        case 'j':
        case 'k': {
          if (showHelp || composing || items.length === 0) break
          e.preventDefault()
          const down = e.key === 'j'
          const cur = cursorRef.current
          let next: { file: string; line: number } | undefined
          if (cur && isLineVisible(cur.file, cur.line)) {
            next = step(
              items.findIndex((it) => it.id === cur.file),
              cur.line,
              down,
            )
          } else {
            // Cursor offscreen or not placed yet: snap to the focused file's
            // first visible line instead of moving. With none (collapsed, or
            // scrolled past them), step out of the file.
            const i = currentIndex()
            const file = items[i]!.id
            const line = firstVisibleLine(file)
            next = line != null ? { file, line } : step(i, Infinity, down)
          }
          if (!next) break
          setFocused(next.file)
          setCursor(next)
          anchorTargetRef.current = null // a line scroll supersedes a running re-anchor loop
          markProgrammaticScroll()
          codeViewRef.current?.scrollTo({
            type: 'line',
            id: next.file,
            lineNumber: next.line,
            side: 'additions',
            align: 'nearest',
            behavior: 'instant',
          })
          break
        }
        case 'c': {
          if (!(commentsEnabled || send) || showHelp || composing) break
          e.preventDefault()
          const cur = cursorRef.current
          if (!cur || (collapsed[cur.file] ?? false)) break
          // Same guard as gutter clicks: no comments inside an existing review block.
          const item = items.find((i) => i.id === cur.file)
          if (item && insideReview(item, 'additions', cur.line, cur.line)) break
          openComposer(cur.file, 'additions', cur.line, cur.line)
          break
        }
        case 'e': {
          if (showHelp || composing || items.length === 0) break
          e.preventDefault()
          const name = items[currentIndex()]!.id
          anchorIfTopFile(name)
          setCollapsed((prev) => ({ ...prev, [name]: !(prev[name] ?? false) }))
          break
        }
        case 'v': {
          if (showHelp || composing || items.length === 0) break
          e.preventDefault()
          toggleViewed(items[currentIndex()]!.id)
          break
        }
        case '?':
          e.preventDefault()
          setShowHelp((v) => !v)
          break
        case 'r':
          if (showHelp || !diffChanged) break
          e.preventDefault()
          void refreshDiff()
          break
        case 'Escape':
          if (showHelp) {
            e.preventDefault()
            setShowHelp(false)
          } else if (showCommentsInfo) {
            e.preventDefault()
            setShowCommentsInfo(false)
          } else if (composing) {
            e.preventDefault()
            setComposing(null)
          } else if (isNarrow && treeOpen) {
            e.preventDefault()
            setTreeOpen(false)
          } else if (codeViewRef.current?.isSearchOpen()) {
            e.preventDefault()
            codeViewRef.current.closeSearch()
          }
          break
        case 'b': {
          if (showHelp || composing) break
          e.preventDefault()
          toggleTree()
          break
        }
        case 'w': {
          if (showHelp || composing || sidebarMode === null) break
          e.preventDefault()
          toggleSidebarMode()
          break
        }
        case 's': {
          if (showHelp || composing) break
          e.preventDefault()
          setSplitMode((prev) => {
            const next = SPLIT_CYCLE[(SPLIT_CYCLE.indexOf(prev) + 1) % SPLIT_CYCLE.length]!
            showToast(
              <>
                Split mode: <code>{next}</code>
              </>,
            )
            return next
          })
          break
        }
        case 'E': {
          if (showHelp || composing) break
          e.preventDefault()
          // If any file is expanded, collapse all; otherwise expand all
          const anyExpanded = files.some((f) => !(collapsed[f.name] ?? false))
          if (items.length > 0) anchorIfTopFile(items[currentIndex()]!.id)
          setCollapsed(Object.fromEntries(files.map((f) => [f.name, anyExpanded])))
          break
        }
        case 't': {
          if (showHelp || composing) break
          e.preventDefault()
          const { stored, resolved } = toggleTheme()
          showToast(
            <>
              Theme: <code>{resolved}</code>
              {stored === 'system' ? ' (following system)' : null}
            </>,
          )
          break
        }
      }
    }

    // Capture-phase intercepts that must run ahead of @pierre/trees and
    // @pierre/diffs listeners.
    function captureKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.keyCode === 229) return
      const path = e.composedPath()
      // Escape in the tree's search box: the tree's own handler closes the
      // search but stops propagation and leaves the (now empty) input focused,
      // where every diff shortcut is swallowed. Hand focus back to the diff.
      if (e.key === 'Escape' && path[0] === treeSearchInput()) {
        document
          .querySelector<HTMLElement>('.codeview-root')
          ?.focus({ preventScroll: true })
        return
      }
      // Escape inside a comment box: CodeView's capture listener on
      // .codeview-root would otherwise close an open find panel first and stop
      // propagation before the comment form sees Escape.
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        composing &&
        path.some((n) => n instanceof Element && n.matches('.comment-form'))
      ) {
        e.preventDefault()
        e.stopPropagation()
        setComposing(null)
        return
      }
      // A second Cmd/Ctrl+F while focus is already in CodeView's find input
      // hands off to native browser find. Stopping propagation (without
      // preventDefault) keeps SearchPanelWidget's input handler from swallowing
      // it, and closing CodeView's panel avoids stacking two find bars.
      if (
        !e.defaultPrevented &&
        (e.key === 'f' || e.key === 'F') &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        path[0] instanceof HTMLInputElement &&
        'search' in path[0].dataset &&
        path.some((n) => n instanceof Element && n.matches('[data-search-panel]'))
      ) {
        e.stopPropagation()
        codeViewRef.current?.closeSearch()
      }
    }
    window.addEventListener('keydown', captureKeyDown, true)
    window.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', captureKeyDown, true)
      window.removeEventListener('keydown', handler)
    }
  }, [
    showHelp,
    showCommentsInfo,
    composing,
    files,
    collapsed,
    showToast,
    items,
    data,
    viewed,
    markMutation,
    anchorIfTopFile,
    toggleViewed,
    fileLines,
    commentsEnabled,
    openComposer,
    setFocused,
    markProgrammaticScroll,
    scrollItemToStart,
    isNarrow,
    treeOpen,
    setTreeOpen,
    toggleTree,
    sidebarMode,
    toggleSidebarMode,
    walkthrough,
    onTreeSelect,
    toggleTheme,
    diffChanged,
    refreshDiff,
    send,
    sendMutation,
  ])

  // Error before loading: on a failed fetch react-query settles with `data`
  // undefined, so a loading-first guard would show "Loading..." forever.
  if (isTokenError(error))
    return (
      <div className="error-panel" role="alert">
        <h1>No valid access token</h1>
        <p>
          Open the URL skepsis printed at startup, with the <code>#token=</code> fragment.
          Once a browser has opened it, the fragment can be left off for the rest of that
          run.
        </p>
      </div>
    )
  if (error && !data)
    return <pre style={{ color: 'red', padding: 20 }}>{String(error)}</pre>
  if (isLoading || !data) return <div className="empty-diff">Loading...</div>
  if (data.error) return <pre style={{ color: 'red', padding: 20 }}>{data.error}</pre>
  if (!patch)
    return (
      <>
        {diffChanged && (
          <div className="header-row diff-changed-standalone">
            <DiffChangedToast changes={changes} onRefresh={refreshDiff} />
          </div>
        )}
        <div className="empty-diff">
          <code>{data.revset}</code> is empty
        </div>
      </>
    )

  const { fileHashes } = data

  return (
    <>
      {!data.commentsEnabled && (
        <CommentsDisabledBanner
          vcs={data.vcs}
          send={data.send}
          interdiff={data.interdiff}
          onLearnMore={() => setShowCommentsInfo(true)}
        />
      )}
      <div className="diff-container">
        {/* Wrapper is the positioning context for the toast, which floats
            centered over the header bar without participating in its flex row
            (the bar's two sides can meet on narrow viewports). */}
        <div className="header-row">
          <ProgressBar
            treeOpen={treeOpen}
            onToggleTree={toggleTree}
            sidebarMode={sidebarMode}
            onToggleSidebarMode={toggleSidebarMode}
            command={data.revset}
            fileHashes={fileHashes}
            viewed={viewed}
            resolvedTheme={resolvedTheme}
            onToggleTheme={toggleTheme}
            onShowHelp={() => setShowHelp(true)}
            onUnviewAll={() => {
              const entries = Object.entries(viewed).map(([file, hash]) => ({ file, hash }))
              if (entries.length === 0) return
              // Mirror single-file unview, which also opens the file.
              setCollapsed((prev) => {
                const next = { ...prev }
                for (const { file } of entries) next[file] = false
                return next
              })
              unviewAllMutation.mutate(entries)
            }}
          />
          {toast && (
            <div
              className="toast"
              key={toast.key}
              style={{ animationDuration: `${toast.ms}ms` }}
            >
              {toast.content}
            </div>
          )}
          {diffChanged && <DiffChangedToast changes={changes} onRefresh={refreshDiff} />}
        </div>
        {showHelp && <HelpModal send={data.send} onClose={() => setShowHelp(false)} />}
        {showCommentsInfo && (
          <CommentsModal
            vcs={data.vcs}
            interdiff={data.interdiff}
            onClose={() => setShowCommentsInfo(false)}
          />
        )}
        <div
          className="diff-body"
          // The diff library reads its tab width from this property, which
          // inherits into each item's shadow root.
          style={{ '--diffs-tab-size': String(data.tabSize) } as CSSProperties}
          onPointerDownCapture={(e) => {
            if (e.button !== 0 || !(e.target instanceof Element)) return
            const diff = e.target.closest<HTMLElement>('.codeview-root')
            // Work around @pierre/trees reclaiming focus when search blurs.
            // A native click can trigger the search-close render before focusout
            // releases the tree's focus ownership. Calling focus() here completes
            // the transfer synchronously, before that render can reclaim focus.
            if (diff && !diff.contains(document.activeElement)) {
              diff.focus({ preventScroll: true })
            }
          }}
        >
          {treeOpen && sidebarMode === 'walkthrough' && !isNarrow && (
            <WalkthroughMargin
              walkthrough={walkthrough}
              viewed={viewedFiles}
              focusedFile={effectiveFocused}
              items={items}
              getTop={getItemTop}
              isJumping={isProgrammaticScroll}
              stats={fileStats}
              comments={commentCounts}
              onSelectFile={onTreeSelect}
              onToggleViewed={toggleViewed}
            />
          )}
          {treeOpen && sidebarMode === 'walkthrough' && isNarrow && (
            <WalkthroughPanel
              path={walkthroughPath!}
              walkthrough={walkthrough}
              error={walkthroughError ? walkthroughError.message : null}
              viewed={viewedFiles}
              stats={fileStats}
              comments={commentCounts}
              focusedFile={effectiveFocused}
              onSelectFile={onTreeSelect}
              onToggleViewed={toggleViewed}
            />
          )}
          {treeOpen && sidebarMode !== 'walkthrough' && (
            <FileTreePanel
              paths={treePaths}
              gitStatus={treeStatus}
              viewed={viewedFiles}
              focusedFile={effectiveFocused}
              onSelectFile={onTreeSelect}
            />
          )}
          {/* Under the drawer: dims the diff, and a tap on it closes the drawer */}
          {isNarrow && treeOpen && (
            <div className="file-tree-backdrop" onClick={() => setTreeOpen(false)} />
          )}
          <CodeView
            ref={codeViewRef}
            className="codeview-root"
            items={items}
            options={options}
            onScroll={onScroll}
            renderCustomHeader={renderCustomHeader}
            renderAnnotation={renderAnnotation}
            renderCodeViewHeader={renderBannerRoom}
          />
          {treeOpen && sidebarMode === 'walkthrough' && !isNarrow && (
            <WalkthroughBanner
              path={walkthroughPath!}
              walkthrough={walkthrough}
              error={walkthroughError ? walkthroughError.message : null}
              onHeight={setBannerHeight}
            />
          )}
          {composing?.text?.columns &&
            createPortal(
              renderComposer(
                items.find((it) => it.id === composing.file)?.fileDiff ?? null,
              ),
              inlineBox,
            )}
        </div>
      </div>
    </>
  )
}

// Shiki highlights on a worker pool. On the main thread it froze the page for
// about 700 ms loading a 10k-line file, because TextMate tokenization has to
// walk a file from the top. Highlights runs on the main thread: it's fast
// enough that a worker round trip costs more than the highlighting, and a
// pool delayed the first colored screen by 20-30 ms with no less blocking.
// The pool's highlighter is initialized separately from the CodeView options,
// so it needs the same theme pair and highlighter — miss the theme and the
// workers hand back tokens in the library's default theme.
const poolOptions = {
  workerFactory: () => new DiffsHighlightWorker(),
  poolSize: 2,
}
const highlighterOptions = { theme: DIFF_THEME, preferredHighlighter: HIGHLIGHTER }

export function App() {
  const app = (
    <Tooltip.Provider>
      <DiffView />
    </Tooltip.Provider>
  )
  return (
    <QueryClientProvider client={queryClient}>
      {HIGHLIGHTER === 'highlights' ? (
        app
      ) : (
        <WorkerPoolContextProvider
          poolOptions={poolOptions}
          highlighterOptions={highlighterOptions}
        >
          {app}
        </WorkerPoolContextProvider>
      )}
    </QueryClientProvider>
  )
}
