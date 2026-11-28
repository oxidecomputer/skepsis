/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, it } from 'vitest'
import { diffGitPaths, unquote } from './gitPaths.ts'

it('unquotes octal bytes, named escapes, and text left as it is', () => {
  expect(unquote('"caf\\303\\251 \\"x\\"\\t\\\\.txt"')).toBe('café "x"\t\\.txt')
  expect(unquote('"naïve"')).toBe('naïve')
  expect(unquote('plain "quotes".txt')).toBe('plain "quotes".txt')
})

it('reads both paths of a diff --git line, either of them quoted', () => {
  expect(diffGitPaths('a/x b/y.txt b/x b/y.txt')).toStrictEqual(['x b/y.txt', 'x b/y.txt'])
  expect(diffGitPaths('"a/caf\\303\\251" "b/caf\\303\\251"')).toStrictEqual([
    'café',
    'café',
  ])
  expect(diffGitPaths('a/old.txt "b/caf\\303\\251"')).toStrictEqual(['old.txt', 'café'])
  expect(diffGitPaths('"a/caf\\303\\251" b/new.txt')).toStrictEqual(['café', 'new.txt'])
  expect(diffGitPaths('c/f.txt w/f.txt')).toStrictEqual(['f.txt', 'f.txt'])
  expect(diffGitPaths('f.txt f.txt')).toStrictEqual(['f.txt', 'f.txt'])
})
