/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, it } from 'vitest'
import { editCommand, urlOpenCommand } from './openCommand.ts'

const URL = 'http://localhost:1234/#token=abc'

it('appends "$1" when --open-cmd does not reference $1', () => {
  expect(urlOpenCommand(URL, 'open -a Firefox')).toEqual({
    cmd: 'sh',
    args: ['-c', 'open -a Firefox "$1"', 'sh', URL],
  })
})

it('runs --open-cmd as-is when it already references $1 or ${1}', () => {
  const chrome = 'open -na "Google Chrome" --args --app="$1"'
  expect(urlOpenCommand(URL, chrome)).toEqual({
    cmd: 'sh',
    args: ['-c', chrome, 'sh', URL],
  })
  const braced = 'open -na "Google Chrome" --args --app="${1}"'
  expect(urlOpenCommand(URL, braced)).toEqual({
    cmd: 'sh',
    args: ['-c', braced, 'sh', URL],
  })
})

it('builds the edit command with a default, appends +$2 $1, or keeps explicit args', () => {
  expect(editCommand(null)).toBe('${VISUAL:-${EDITOR:-vi}} +"$2" "$1"')
  expect(editCommand('')).toBe('${VISUAL:-${EDITOR:-vi}} +"$2" "$1"')
  expect(editCommand('nvim')).toBe('nvim +"$2" "$1"')
  expect(editCommand('vim --clean')).toBe('vim --clean +"$2" "$1"')
  expect(editCommand('code --wait -g "$1:$2"')).toBe('code --wait -g "$1:$2"')
  expect(editCommand('zed "${1}:${2}"')).toBe('zed "${1}:${2}"')
  expect(editCommand('my-edit "$@"')).toBe('my-edit "$@"')
  expect(editCommand('my-edit $*')).toBe('my-edit $*')
})
