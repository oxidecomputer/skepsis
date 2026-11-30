/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { describe, expect, it } from 'vitest'
import { parseWalkthrough, resolveWalkthrough, walkthroughOrder } from './walkthrough.ts'

const SAMPLE = `# Hunk marks in the page

Moves key derivation into core.

## Move the keys

The derivation moves unchanged.

@file core/hunkKeys.ts
@file \`tui/patch.ts\`

More prose after the files.

## Serve them

@file server/app.ts
`

describe('parseWalkthrough', () => {
  it('splits title, intro, and groups, and strips directives from prose', () => {
    const w = parseWalkthrough(SAMPLE)
    expect(w.title).toBe('Hunk marks in the page')
    expect(w.intro).toBe('Moves key derivation into core.')
    expect(w.groups).toEqual([
      {
        title: 'Move the keys',
        body: 'The derivation moves unchanged.\n\nMore prose after the files.',
        files: [
          { path: 'core/hunkKeys.ts', bare: true, line: 9 },
          { path: 'tui/patch.ts', bare: false, line: 10 },
        ],
      },
      {
        title: 'Serve them',
        body: '',
        files: [{ path: 'server/app.ts', bare: true, line: 16 }],
      },
    ])
    expect(w.problems).toEqual([])
  })

  it('has no title without a leading h1', () => {
    const w = parseWalkthrough('Intro first\n\n# Not a title\n\n## G\n@file a')
    expect(w.title).toBeNull()
    expect(w.intro).toBe('Intro first\n\n# Not a title')
  })

  it('keeps ### headings in the prose', () => {
    const w = parseWalkthrough('## G\n### Detail\ntext')
    expect(w.groups[0]!.body).toBe('### Detail\ntext')
  })

  it('ignores headings and directives inside fenced code', () => {
    const w = parseWalkthrough('## G\n```md\n## not a group\n@file nope\n```\n@file yes')
    expect(w.groups).toHaveLength(1)
    expect(w.groups[0]!.body).toBe('```md\n## not a group\n@file nope\n```')
    expect(w.groups[0]!.files.map((f) => f.path)).toEqual(['yes'])
  })

  it('reports @file before the first group, and an empty @file', () => {
    const w = parseWalkthrough('@file a\n## G\n@file   \n')
    expect(w.problems).toEqual([
      { line: 1, message: '@file a comes before the first group (##)' },
      { line: 3, message: '@file needs a path' },
    ])
  })

  it('handles CRLF line endings', () => {
    const w = parseWalkthrough('## G\r\n@file a.ts\r\n')
    expect(w.groups[0]!.files).toEqual([{ path: 'a.ts', bare: true, line: 2 }])
  })

  it('keeps paths with spaces', () => {
    const w = parseWalkthrough('## G\n@file docs/my file.md\n')
    expect(w.groups[0]!.files[0]!.path).toBe('docs/my file.md')
  })
})

describe('resolveWalkthrough', () => {
  const diff = [
    { path: 'core/hunkKeys.ts', oldPath: 'tui/hunkKeys.ts' },
    { path: 'tui/patch.ts' },
    { path: 'server/app.ts' },
    { path: 'README.md' },
  ]

  it('puts every file in a group or in uncovered', () => {
    const w = resolveWalkthrough(parseWalkthrough(SAMPLE), diff)
    expect(w.groups.map((g) => g.files)).toEqual([
      ['core/hunkKeys.ts', 'tui/patch.ts'],
      ['server/app.ts'],
    ])
    expect(w.uncovered).toEqual(['README.md'])
    expect(w.problems).toEqual([])
  })

  it('accepts the old path of a rename', () => {
    const w = resolveWalkthrough(parseWalkthrough('## G\n@file tui/hunkKeys.ts'), diff)
    expect(w.groups[0]!.files).toEqual(['core/hunkKeys.ts'])
  })

  it('reports unknown and repeated files, keeping the first claim', () => {
    const w = resolveWalkthrough(
      parseWalkthrough(
        '## A\n@file README.md\n@file nope.ts\n## B\n@file README.md\n@file README.md',
      ),
      diff,
    )
    expect(w.groups.map((g) => g.files)).toEqual([['README.md'], []])
    expect(w.problems).toEqual([
      { line: 3, message: 'nope.ts is not in the diff' },
      { line: 5, message: 'README.md is already in “A”' },
      { line: 6, message: 'README.md is already in “A”' },
    ])
  })

  it('reports a rename named by both paths', () => {
    const w = resolveWalkthrough(
      parseWalkthrough('## A\n@file core/hunkKeys.ts\n@file tui/hunkKeys.ts'),
      diff,
    )
    expect(w.problems).toEqual([
      { line: 3, message: 'tui/hunkKeys.ts is already in this group' },
    ])
  })

  it('orders grouped files first, then uncovered ones', () => {
    const w = resolveWalkthrough(
      parseWalkthrough('## A\n@file server/app.ts\n## B\n@file tui/patch.ts'),
      diff,
    )
    expect([...walkthroughOrder(w).keys()]).toEqual([
      'server/app.ts',
      'tui/patch.ts',
      'core/hunkKeys.ts',
      'README.md',
    ])
  })
})

const resolve = (source: string, files: string[]) =>
  resolveWalkthrough(
    parseWalkthrough(source),
    files.map((path) => ({ path })),
  )

describe('paths and placement', () => {
  it('takes a path in backticks literally', () => {
    const w = resolve('## G\n\n@file `src/**tests**/x.ts`\n', ['src/**tests**/x.ts'])
    expect(w.groups[0]!.files).toEqual(['src/**tests**/x.ts'])
    expect(w.problems).toEqual([])
  })

  it('doesn’t undo what a formatter did to a bare path', () => {
    const w = resolve('## G\n\n@file src/**tests**/x.ts\n', ['src/__tests__/x.ts'])
    expect(w.groups[0]!.files).toEqual([])
    expect(w.uncovered).toEqual(['src/__tests__/x.ts'])
  })

  it('suggests backticks when a bare path looks formatted', () => {
    const w = resolve('## G\n\n@file src/**nope**/x.ts\n', ['a.ts'])
    expect(w.problems).toEqual([
      {
        line: 3,
        message:
          'src/**nope**/x.ts is not in the diff (if a markdown formatter changed it, put the path in backticks)',
      },
    ])
  })

  it('takes quotes as part of the path', () => {
    const w = resolve('## G\n\n@file "a.ts"\n', ['a.ts'])
    expect(w.problems).toEqual([{ line: 3, message: '"a.ts" is not in the diff' }])
  })

  it('reports @file lines joined into one, or in a list, and keeps them as prose', () => {
    const w = parseWalkthrough(
      '## G\n\n@file `a.ts` @file `b.ts`\n- @file `c.ts`\n1. @file `d.ts`\n',
    )
    expect(w.groups[0]!.files).toEqual([])
    expect(w.groups[0]!.body).toBe(
      '@file `a.ts` @file `b.ts`\n- @file `c.ts`\n1. @file `d.ts`',
    )
    expect(w.problems).toEqual([
      { line: 3, message: '@file must start a line of its own' },
      { line: 4, message: '@file must start a line of its own' },
      { line: 5, message: '@file must start a line of its own' },
    ])
  })

  it('leaves prose about @file alone', () => {
    const w = parseWalkthrough(
      '## G\n\n@files are listed below.\nWrite `@file `x``, or an @file line.\n',
    )
    expect(w.groups[0]!.files).toEqual([])
    expect(w.problems).toEqual([])
  })
})
