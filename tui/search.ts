/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Smart-case substring search across row text (all-lowercase patterns match case-insensitively).
// Returns matching row indices in order and per-panel match ranges for each row.
export interface Search {
  pattern: string
  rows: number[]
  /** Map from row index to per-panel flat [start, end, ...] match offsets. */
  ranges: Map<number, number[][]>
}

export function search(
  pattern: string,
  count: number,
  texts: (row: number) => string[],
): Search {
  const smart = pattern === pattern.toLowerCase()
  const rows: number[] = []
  const ranges = new Map<number, number[][]>()
  for (let r = 0; r < count; r++) {
    let any = false
    const per = texts(r).map((t) => {
      const text = smart ? t.toLowerCase() : t
      const found: number[] = []
      for (
        let i = text.indexOf(pattern);
        i >= 0;
        i = text.indexOf(pattern, i + pattern.length)
      )
        found.push(i, i + pattern.length)
      any ||= found.length > 0
      return found
    })
    if (any) {
      rows.push(r)
      ranges.set(r, per)
    }
  }
  return { pattern, rows, ranges }
}

/** Returns the next (or previous) matching row from `from`, wrapping around. */
export function nextMatch(
  s: Search,
  from: number,
  down: boolean,
  inclusive = false,
): number | undefined {
  if (!s.rows.length) return undefined
  if (down) return s.rows.find((r) => (inclusive ? r >= from : r > from)) ?? s.rows[0]
  return s.rows.findLast((r) => r < from) ?? s.rows.at(-1)
}
