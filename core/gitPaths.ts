/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Parses paths from git patch file headers (`diff --git a/<old> b/<new>`,
// `rename from <old>`, and `rename to <new>`). Git C-quotes paths with double
// quotes, backslashes, control characters, or (by default) non-ASCII bytes,
// writing bytes as octal escapes. This module has no imports, so the TUI's
// patch parser can use it at startup.

const ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
}

/** Unquotes a git header path if it is C-quoted, or returns it unchanged. */
export function unquote(s: string): string {
  if (s.length < 2 || s[0] !== '"' || s.at(-1) !== '"') return s
  // The escapes are ASCII, so they can be read from the UTF-8 bytes.
  const raw = Buffer.from(s.slice(1, -1))
  const bytes: number[] = []
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== 92) {
      bytes.push(raw[i]!)
      continue
    }
    const next = raw.toString('latin1', i + 1, i + 2)
    if (next >= '0' && next <= '7') {
      bytes.push(parseInt(raw.toString('latin1', i + 1, i + 4), 8))
      i += 3
    } else {
      bytes.push(ESCAPES[next] ?? raw[i + 1]!)
      i++
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Strips a git diff side prefix (`a/`, `b/`, or mnemonic prefixes like `i/`, `w/`). */
const strip = (p: string) => p.replace(/^[abciow12]\//, '')

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`
/** Matches two paths, either of them quoted, the second with a side prefix. */
const SIDES = new RegExp(String.raw`^(${QUOTED}|.+?) (${QUOTED}|[abciow12]/.*)$`)

/** Parses the old and new paths from a `diff --git` header (without the leading `diff --git `) and
 * strips side prefixes. Unquoted differing paths with spaces are ambiguous here, so callers take
 * rename paths from `rename from` and `rename to` lines instead. */
export function diffGitPaths(rest: string): [string, string] {
  // Non-renames repeat the same path, so splitting at the midpoint works.
  const half = (rest.length - 1) / 2
  if (rest[half] === ' ' && strip(rest.slice(0, half)) === strip(rest.slice(half + 1)))
    return [strip(rest.slice(0, half)), strip(rest.slice(half + 1))]
  const m = SIDES.exec(rest)
  return m ? [strip(unquote(m[1]!)), strip(unquote(m[2]!))] : [rest, rest]
}
