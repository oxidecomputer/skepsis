/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Syntax colors from Pierre Highlights, one hunk side at a time, with only the lexers of the
// languages in use loaded (each is a small WebAssembly module). The hunks on the first screen are
// colored before the first frame; the rest in slices of about 4 ms between input events.
// SKEPSIS_HIGHLIGHT=off turns colors off.
import { existsSync } from 'node:fs'
import type { Highlighter, Theme, createHighlighter } from '@pierre/highlights/core'
// Not in the package's exports, so imported by path.
import languages from '../node_modules/@pierre/highlights/dist/languages.js'
import type { Hunk, Line, Patch } from './patch.ts'
import { BOLD, ITALIC, UNDERLINE } from './grid.ts'
import { hex } from './theme.ts'

const off = process.env['SKEPSIS_HIGHLIGHT'] === 'off'
// Per-language lexer modules live in dist/lexers (copied by tsdown.config.ts) when bundled, or in
// node_modules when running from source.
const bundled = new URL('lexers/', import.meta.url)
const langsDir = existsSync(bundled)
  ? bundled
  : new URL('.', import.meta.resolve('@pierre/highlights/langs/rust'))
const ids = languages as Record<string, number>
const lexers = new Map<string, Promise<Highlighter | undefined>>()
const ready = new Map<string, Lexer>()
const langOfName = new Map<string, string | undefined>()
const moduleOfId = new Map<number, string | undefined>()

interface Lexer {
  h: Highlighter
  theme: unknown
}
const done = new WeakSet<Hunk>()
const colorOf = new Map<string, number>()

/** Exact filename-to-language overrides missing from Pierre's alias table: shell dotfiles,
 * lockfiles, and filenames from the table in @pierre/diffs, which the web UI uses, that have a
 * Pierre lexer. */
const NAMES: Record<string, string> = {
  '.zshrc': 'zsh',
  '.zshenv': 'zsh',
  '.zprofile': 'zsh',
  '.zlogin': 'zsh',
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.profile': 'bash',
  '.envrc': 'bash',
  'cargo.lock': 'toml',
  'uv.lock': 'toml',
  'poetry.lock': 'toml',
  'cmakelists.txt': 'cmake',
  commit_editmsg: 'git-commit',
  'git-rebase-todo': 'git-rebase',
  gnumakefile: 'makefile',
  buck: 'python',
  build: 'python',
  workspace: 'python',
  '.gitconfig': 'ini',
  gemfile: 'ruby',
  rakefile: 'ruby',
}

/** Resolves the Pierre language ID for `path` by filename or extension (e.g., `rs` for
 * `src/main.rs`, `tsx` for `App.tsx`). When a lexer module covers multiple dialects (such as JS,
 * JSX, TS, and TSX), this ID selects the dialect in `codeToTokens`. */
export function langOf(path: string): string | undefined {
  if (off) return undefined
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  if (!langOfName.has(name)) {
    const lang = Object.hasOwn(NAMES, name)
      ? NAMES[name]!
      : Object.hasOwn(ids, name)
        ? name
        : name.slice(name.lastIndexOf('.') + 1)
    langOfName.set(name, ids[lang] ? lang : undefined)
  }
  const lang = langOfName.get(name)
  return lang && moduleOf(lang) ? lang : undefined
}

/** Returns the lexer module filename for `lang`, if available in `langsDir`. */
function moduleOf(lang: string): string | undefined {
  const id = ids[lang]!
  if (!moduleOfId.has(id))
    moduleOfId.set(
      id,
      Object.keys(ids).find(
        (a) => ids[a] === id && existsSync(new URL(`${a}.js`, langsDir)),
      ),
    )
  return moduleOfId.get(id)
}

/** Loads the lexers for `langs`. */
export function load(langs: Iterable<string | undefined>): Promise<unknown> {
  const pending: Promise<unknown>[] = []
  for (const lang of langs) {
    const module = lang && moduleOf(lang)
    if (!module) continue
    let p = lexers.get(module)
    if (!p) {
      p = Promise.all([import(new URL(`${module}.js`, langsDir).href), pierre()])
        .then(async ([{ default: language }, { createHighlighter, theme }]) => {
          const h = await createHighlighter({ langs: [language], themes: [theme] })
          ready.set(module, { h, theme })
          return h
        })
        .catch(() => {
          // Mark the lexer unavailable so the pager does not keep retrying and redrawing.
          moduleOfId.set(ids[module]!, undefined)
          return undefined
        })
      lexers.set(module, p)
    }
    pending.push(p)
  }
  return Promise.all(pending)
}

/** Returns the lexer for `lang`, once it has loaded. */
const lexerOf = (lang: string | undefined) =>
  lang ? ready.get(moduleOf(lang)!) : undefined

/** The highlighter and its theme, imported on first use, or early with `pierre()` to load while
 * the patch is read. */
let core:
  | Promise<{
      createHighlighter: typeof createHighlighter
      theme: Theme
    }>
  | undefined
export const pierre = () =>
  (core ??= Promise.all([
    import('@pierre/highlights/core'),
    import('@pierre/highlights/themes/github-dark-default'),
  ]).then(([c, t]) => ({ createHighlighter: c.createHighlighter, theme: t.default })))
/** Maps Pierre `fontStyle` bitflags to Grid cell attributes. */
const FONT_STYLES = [
  [1, ITALIC],
  [2, BOLD],
  [4, UNDERLINE],
] as const

function tokenize({ h, theme }: Lexer, lang: string, lines: Line[]) {
  if (!lines.length) return
  const { tokens } = h.codeToTokens(lines.map((l) => l.text).join('\n'), {
    lang: lang as never,
    theme: theme as never,
  })
  tokens.forEach((line, i) => {
    if (!lines[i]) return
    const spans: number[] = []
    let at = 0
    for (const t of line) {
      at += t.content.length
      let c = t.color ? colorOf.get(t.color) : -1
      if (c === undefined) colorOf.set(t.color!, (c = hex(t.color!)))
      let attr = 0
      for (const [bit, a] of FONT_STYLES) if ((t.fontStyle ?? 0) & bit) attr |= a
      spans.push(at, c, attr)
    }
    lines[i].syntax = spans
  })
}

/** Highlights a fenced code block for language `fence`, returning per-line `Line.syntax` arrays if
 * its lexer is loaded. */
export function colorize(text: string, fence: string): number[][] | undefined {
  const lang = langOf(`x.${fence}`)
  const lexer = lexerOf(lang)
  if (!lexer) return undefined
  const lines = text
    .split('\n')
    .map((t) => ({ kind: 'ctx', text: t, old: 0, new: 0 }) as Line)
  tokenize(lexer, lang!, lines)
  return lines.map((l) => l.syntax ?? [])
}

/** Highlights both sides of hunk `h` if its lexer is loaded. Returns true when finished or when the
 * file has no lexer. */
export function highlightHunk(patch: Patch, h: Hunk): boolean {
  if (done.has(h)) return true
  const lang = langOf(patch.files[h.file]!.path)
  const lexer = lexerOf(lang)
  if (lang && !lexer) return false
  done.add(h)
  if (!lexer) return true
  tokenize(
    lexer,
    lang!,
    h.lines.filter((l) => l.kind === 'del' || l.kind === 'ctx'),
  )
  tokenize(
    lexer,
    lang!,
    h.lines.filter((l) => l.kind === 'add' || l.kind === 'ctx'),
  )
  return true
}

/** Highlights all hunks in ~4 ms slices, yielding to input between slices, then calls `onDone`. */
export async function highlightAll(patch: Patch, onDone: () => void) {
  await load(new Set(patch.files.map((f) => langOf(f.path))))
  let i = 0
  const step = () => {
    const end = performance.now() + 4
    while (i < patch.hunks.length && performance.now() < end)
      highlightHunk(patch, patch.hunks[i++]!)
    if (i < patch.hunks.length) setImmediate(step)
    else onDone()
  }
  step()
}
