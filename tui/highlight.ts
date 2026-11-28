/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Syntax highlighting via Pierre Highlights, loading only the WASM lexer modules needed for
// languages present in the diff. Hunks are first highlighted in isolation (initial viewport before
// the first frame, the rest in ~4 ms slices between input events), then re-highlighted from full
// old/new file contents (read by wholeFile.ts) so hunks starting inside multi-line strings or
// comments get accurate colors. Set SKEPSIS_HIGHLIGHT=off to disable.
import { existsSync } from 'node:fs'
import type {
  Highlighter,
  Theme,
  ThemedToken,
  createHighlighter,
} from '@pierre/highlights/core'
// Not in the package's exports, so imported by path.
import languages from '../node_modules/@pierre/highlights/dist/languages.js'
import { expandTabs, type Hunk, type Line, type Patch, type Side } from './patch.ts'
import { BOLD, ITALIC, UNDERLINE } from './grid.ts'
import { hex, theme, type ThemeName } from './theme.ts'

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
  themes: Record<ThemeName, Theme>
}
/** Theme last used to highlight each hunk, so theme switches re-highlight it. */
const done = new WeakMap<Hunk, ThemeName>()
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
        .then(async ([{ default: language }, { createHighlighter, themes }]) => {
          const h = await createHighlighter({
            langs: [language],
            themes: [themes.dark, themes.light],
          })
          ready.set(module, { h, themes })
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

/** Lazily imports Pierre's core highlighter and the GitHub dark and light themes the web UI uses.
 * Call `pierre()` early to overlap loading with reading the patch. */
let core:
  | Promise<{
      createHighlighter: typeof createHighlighter
      themes: Record<ThemeName, Theme>
    }>
  | undefined
export const pierre = () =>
  (core ??= Promise.all([
    import('@pierre/highlights/core'),
    import('@pierre/highlights/themes/github-dark-default'),
    import('@pierre/highlights/themes/github-light-default'),
  ]).then(([c, dark, light]) => ({
    createHighlighter: c.createHighlighter,
    themes: { dark: dark.default, light: light.default },
  })))
/** Maps Pierre `fontStyle` bitflags to Grid cell attributes. */
const FONT_STYLES = [
  [1, ITALIC],
  [2, BOLD],
  [4, UNDERLINE],
] as const

/** Tokenizes `texts` joined with newlines and returns one token array per line. */
const tokensOf = ({ h, themes }: Lexer, lang: string, texts: string[]) =>
  texts.length
    ? h.codeToTokens(texts.join('\n'), {
        lang: lang as never,
        theme: themes[theme] as never,
      }).tokens
    : []

/** Converts a line's themed tokens into flat `Line.syntax` [end, color, attr] triples. */
function spansOf(line: ThemedToken[] = []): number[] {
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
  return spans
}

function tokenize(lexer: Lexer, lang: string, lines: Line[]) {
  const tokens = tokensOf(
    lexer,
    lang,
    lines.map((l) => l.text),
  )
  lines.forEach((l, i) => (l.syntax = spansOf(tokens[i])))
}

/** Highlights a fenced code block for language `fence`, returning per-line `Line.syntax` arrays if
 * its lexer is loaded. */
export function colorize(text: string, fence: string): number[][] | undefined {
  const lang = langOf(`x.${fence}`)
  const lexer = lexerOf(lang)
  if (!lexer) return undefined
  const texts = text.split('\n')
  const tokens = tokensOf(lexer, lang!, texts)
  return texts.map((_, i) => spansOf(tokens[i]))
}

/** Highlights both sides of hunk `h` if its lexer is loaded. Returns true when finished or when the
 * file has no lexer. */
export function highlightHunk(patch: Patch, h: Hunk): boolean {
  if (done.get(h) === theme) return true
  const lang = langOf(patch.files[h.file]!.path)
  const lexer = lexerOf(lang)
  if (lang && !lexer) return false
  done.set(h, theme)
  if (!lexer) return true
  tokenize(lexer, lang!, sideLines(h, 'old'))
  tokenize(lexer, lang!, sideLines(h, 'new'))
  return true
}

/** Returns a hunk's context lines together with either its removed or added lines. */
const sideLines = (h: Hunk, side: Side) =>
  h.lines.filter((l) => l.kind === 'ctx' || l.kind === (side === 'old' ? 'del' : 'add'))

/** Re-highlights file `fi`'s hunks from full old/new file contents so hunks starting inside
 * multi-line strings or comments match the surrounding file. Only applies to hunks whose lines
 * match the file at their line numbers. Others keep their hunk-only highlighting. Returns indices
 * of hunks whose tokens changed, or undefined if the lexer is not loaded. */
export function upgrade(
  patch: Patch,
  fi: number,
  contents: [string | undefined, string | undefined],
): number[] | undefined {
  const lang = langOf(patch.files[fi]!.path)
  const lexer = lexerOf(lang)
  if (!lexer) return undefined
  if (contents.every((c) => c === undefined)) return []
  const hunks = patch.files[fi]!.hunks.map((h) => patch.hunks[h]!)
  for (const h of hunks) highlightHunk(patch, h)
  const before = hunks.map((h) => h.lines.map((l) => l.syntax))
  // Process the new side last so context lines use new-side colors.
  ;(['old', 'new'] as const).forEach((side, s) => {
    if (contents[s] === undefined) return
    const file = contents[s]
      .split('\n')
      .map((l) => expandTabs(l.replace(/\r$/, ''), patch.tabSize))
    const same = hunks.filter((h) =>
      sideLines(h, side).every((l) => file[l[side] - 1] === l.text),
    )
    const last = Math.max(0, ...same.flatMap((h) => sideLines(h, side).map((l) => l[side])))
    // Only tokenize up to the highest line number referenced by a matching hunk.
    const tokens = tokensOf(lexer, lang!, file.slice(0, last))
    for (const h of same)
      for (const l of sideLines(h, side)) l.syntax = spansOf(tokens[l[side] - 1])
  })
  return patch.files[fi]!.hunks.filter((_, i) =>
    hunks[i]!.lines.some((l, j) => `${l.syntax}` !== `${before[i]![j]}`),
  )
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
