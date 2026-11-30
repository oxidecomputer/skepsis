/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { readFile } from 'node:fs/promises'
import type { DiffArgs } from '../shared/types.ts'
import {
  parseWalkthrough,
  resolveWalkthrough,
  type ResolvedWalkthrough,
} from '../shared/walkthrough.ts'
import { diffFileList, getDiff } from './diff.ts'

/** What `--walkthrough-format` prints: instructions for whoever writes the
 *  walkthrough, usually an agent. */
export const WALKTHROUGH_FORMAT = `\
A skepsis walkthrough is a markdown file that guides a reviewer through a
diff: it puts the changed files into ordered groups and explains each group.
Show it with \`skepsis --walkthrough FILE\` (plus the usual diff flags).

Format:

  # Title (optional, must be the first line with text)

  Optional introduction: what the change does and why, in a few sentences.

  ## First group heading

  Prose about this group: what changed, why, and what to look at closely.

  @file \`path/to/file.ts\`
  @file \`path/to/other.ts\`

  ## Second group heading
  ...

Each \`##\` heading starts a group, and the reviewer sees groups in the order
written. An \`@file\` line puts that file in the group it appears under; it is
removed from the prose, and may go anywhere in the group. Paths are relative
to the repository root, exactly as the diff shows them. For a renamed file
either name works. Everything else is ordinary markdown, and \`###\` and
below stay part of the group's prose.

Put each path in backticks, as above: markdown formatters leave code spans
alone, but can rewrite a bare path (\`__tests__\` becomes \`**tests**\`).
Each \`@file\` must start a line of its own, not a list item, and a formatter
that rewraps paragraphs can join consecutive \`@file\` lines into one. If the
file will go through a formatter, run \`--check\` after it has.

Every file belongs to one group at most. Files left out are still shown, after
the last group, under "Not in the walkthrough", so leave out only files that
need no explanation (lockfiles, generated code) or put them in a final group
of their own.

Writing a good walkthrough:

  - Order groups so that each builds on what came before: types and data
    model first, then the code that uses them, then callers, then tests.
  - Keep a group to one idea. A reviewer should be able to say what a group
    does in one sentence, and the heading should be that sentence, shortened.
  - Describe intent and point at what deserves scrutiny (an invariant, an edge
    case, a behavior change). Don't restate the code line by line.
  - Put tests with the code they test, or in a final group, whichever reads
    better.

To check a walkthrough against the diff without starting the UI, add
\`--check\`: it lists unknown or repeated files and files no group names, and
exits 1 if there are problems.
`

/** Reads `path` and resolves it against the diff. */
export async function checkWalkthrough(
  diffSource: DiffArgs,
  cwd: string,
  path: string,
): Promise<ResolvedWalkthrough> {
  const [source, diff] = await Promise.all([
    readFile(path, 'utf8'),
    getDiff(diffSource, cwd),
  ])
  return resolveWalkthrough(parseWalkthrough(source), diffFileList(diff))
}

/** The --check report. */
export function formatCheck(path: string, w: ResolvedWalkthrough): string {
  const out: string[] = []
  for (const p of w.problems) out.push(`${path}:${p.line}: ${p.message}`)
  const files = w.groups.reduce((n, g) => n + g.files.length, 0)
  out.push(
    `${w.groups.length} group${w.groups.length === 1 ? '' : 's'}, ${files} file${files === 1 ? '' : 's'}`,
  )
  if (w.uncovered.length) {
    out.push(`Not in the walkthrough (${w.uncovered.length}):`)
    for (const f of w.uncovered) out.push(`  ${f}`)
  }
  return out.join('\n')
}
