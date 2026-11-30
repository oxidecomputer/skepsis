/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/**
 * Walkthroughs: a markdown document, usually written by an agent, that puts
 * the diff's files into ordered groups with prose about each. The format is
 * plain markdown with one directive:
 *
 *   # Optional title
 *
 *   Optional introduction.
 *
 *   ## First group
 *
 *   Prose about the group.
 *
 *   @file `path/to/file.ts`
 *   @file `path/to/other.ts`
 *
 * Each `##` heading starts a group, in walkthrough order. An `@file` line
 * puts a file in the group it appears under and is removed from the prose.
 * Headings and directives inside fenced code blocks are left alone.
 *
 * Paths go in backticks, which markdown formatters leave alone. A bare path
 * is taken as written too, but a formatter may have rewritten it
 * (`__tests__` to `**tests**`), so when one doesn't match, the problem
 * suggests backticks. An `@file` that isn't at the start of its own line,
 * as in a list item or a line a formatter joined onto another, is a problem
 * rather than prose, so it can't silently leave a file out of its group.
 *
 * This module has no imports, so the page and the CLI's --check share it.
 */

export interface WalkthroughProblem {
  /** 1-based line in the walkthrough file */
  line: number
  message: string
}

export interface ParsedGroup {
  title: string
  /** Markdown, with the `@file` lines removed */
  body: string
  files: { path: string; bare: boolean; line: number }[]
}

export interface ParsedWalkthrough {
  title: string | null
  /** Markdown between the title and the first group */
  intro: string
  groups: ParsedGroup[]
  problems: WalkthroughProblem[]
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/
/** An `@file` line: `@file` at the start, then the path */
const DIRECTIVE = /^\s*@file(?:\s+(.*?))?\s*$/
/** `@file` and a path in backticks somewhere other than the start of a line.
 *  Backticks before the `@`, as in prose about the format, don't count. */
const MISPLACED = /(?:^|\s)@file\s+`/

/** Strips the backticks from a path in a code span. A bare path is taken as
 *  written, but noted, so a failed match can suggest backticks. These are
 *  only names to look up among the diff's files: nothing opens them. */
function unwrapPath(raw: string): { path: string; bare: boolean } {
  const m = /^`([^`]*)`$/.exec(raw)
  return m ? { path: m[1]!, bare: false } : { path: raw, bare: true }
}

const tidy = (lines: string[]) => lines.join('\n').trim()

export function parseWalkthrough(source: string): ParsedWalkthrough {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let title: string | null = null
  const intro: string[] = []
  const groups: (Omit<ParsedGroup, 'body'> & { body: string[] })[] = []
  const problems: WalkthroughProblem[] = []
  let fence: string | null = null

  lines.forEach((text, i) => {
    const line = i + 1
    const current = groups.at(-1)
    const body = current ? current.body : intro

    const fenceMatch = FENCE.exec(text)
    if (fence !== null) {
      // A fence closes with the same character, at least as long
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence[0] &&
        fenceMatch[1]!.length >= fence.length
      )
        fence = null
      body.push(text)
      return
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!
      body.push(text)
      return
    }

    const h2 = /^##\s+(.*?)\s*#*\s*$/.exec(text)
    if (h2 && !text.startsWith('###')) {
      groups.push({ title: h2[1]!, body: [], files: [] })
      return
    }
    const h1 = /^#\s+(.*?)\s*#*\s*$/.exec(text)
    if (h1 && title === null && groups.length === 0 && intro.every((l) => !l.trim())) {
      title = h1[1]!
      return
    }

    // A directive with another joined on is misplaced, as below
    const directive = DIRECTIVE.exec(text)
    if (directive && !MISPLACED.test(directive[1] ?? '')) {
      const written = unwrapPath(directive[1] ?? '')
      if (!written.path) problems.push({ line, message: '@file needs a path' })
      else if (!current)
        problems.push({
          line,
          message: `@file ${written.path} comes before the first group (##)`,
        })
      else current.files.push({ ...written, line })
      return
    }
    if (MISPLACED.test(text))
      problems.push({ line, message: '@file must start a line of its own' })

    // Removed directives leave runs of blank lines; outside code, one will do
    if (!text.trim() && !body.at(-1)?.trim()) return
    body.push(text)
  })

  return {
    title,
    intro: tidy(intro),
    groups: groups.map((g) => ({ title: g.title, body: tidy(g.body), files: g.files })),
    problems,
  }
}

/** A file in the diff, as the walkthrough may name it */
export interface DiffFile {
  path: string
  /** The path before a rename, which also names the file */
  oldPath?: string | null
}

export interface ResolvedGroup {
  title: string
  body: string
  /** Paths as the diff has them (the new path for a rename) */
  files: string[]
}

export interface ResolvedWalkthrough {
  title: string | null
  intro: string
  groups: ResolvedGroup[]
  /** Files in the diff that no group names, in the order given */
  uncovered: string[]
  problems: WalkthroughProblem[]
}

/**
 * Matches the walkthrough's file names against the diff. A name that isn't in
 * the diff, or a file named a second time, is a problem, and the file stays
 * in the first group that names it. Every file in the diff ends up either in
 * a group or in `uncovered`, so the walkthrough can't hide a change.
 */
export function resolveWalkthrough(
  parsed: ParsedWalkthrough,
  diffFiles: readonly DiffFile[],
): ResolvedWalkthrough {
  const byName = new Map<string, string>()
  for (const f of diffFiles) byName.set(f.path, f.path)
  // A new path wins over an old one, should another file have taken it
  for (const f of diffFiles)
    if (f.oldPath && !byName.has(f.oldPath)) byName.set(f.oldPath, f.path)

  const problems = [...parsed.problems]
  const claimed = new Map<string, string>()
  const groups = parsed.groups.map((g) => {
    const files: string[] = []
    for (const { path, bare, line } of g.files) {
      const file = byName.get(path)
      if (file === undefined) {
        problems.push({
          line,
          message:
            `${path} is not in the diff` +
            (bare && /[*\\]/.test(path)
              ? ' (if a markdown formatter changed it, put the path in backticks)'
              : ''),
        })
        continue
      }
      const earlier = claimed.get(file)
      if (earlier !== undefined) {
        const where = earlier === g.title ? 'this group' : `“${earlier}”`
        problems.push({ line, message: `${path} is already in ${where}` })
        continue
      }
      claimed.set(file, g.title)
      files.push(file)
    }
    return { title: g.title, body: g.body, files }
  })
  problems.sort((a, b) => a.line - b.line)
  return {
    title: parsed.title,
    intro: parsed.intro,
    groups,
    uncovered: diffFiles.map((f) => f.path).filter((p) => !claimed.has(p)),
    problems,
  }
}

/** Each diff file's position in walkthrough order: grouped files first, in
 *  group order, then uncovered ones. */
export function walkthroughOrder(w: ResolvedWalkthrough): Map<string, number> {
  const order = new Map<string, number>()
  for (const g of w.groups) for (const f of g.files) order.set(f, order.size)
  for (const f of w.uncovered) order.set(f, order.size)
  return order
}
