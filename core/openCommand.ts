/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

const USES_ARG = /\$(?:1\b|[@*]|\{1\})/

/** Builds the command to open `url` using `openCmd` (--open-cmd) or the
 *  platform's default opener. If `openCmd` references `$1` (or `${1}`, `$@`, `$*`), it is
 *  run as given with the URL as `$1`; otherwise `"$1"` is appended. */
export function urlOpenCommand(
  url: string,
  openCmd: string | null,
): { cmd: string; args: string[] } {
  // "$1" rather than splicing the URL into the command, so the shell never
  // parses it.
  if (openCmd) {
    const script = USES_ARG.test(openCmd) ? openCmd : `${openCmd} "$1"`
    return { cmd: 'sh', args: ['-c', script, 'sh', url] }
  }
  switch (process.platform) {
    case 'darwin':
      return { cmd: 'open', args: [url] }
    case 'win32':
      return { cmd: 'cmd', args: ['/c', 'start', '', url] }
    default:
      return { cmd: 'xdg-open', args: [url] }
  }
}

/** Builds the `sh -c` script that opens a file (`$1`) at a line (`$2`) in an
 *  editor. Falls back to `$VISUAL`, `$EDITOR`, or `vi` when `editCmd` is empty.
 *  If `editCmd` does not reference `$1` (or `${1}`, `$@`, `$*`), `+"$2" "$1"`
 *  is appended so a plain editor name such as `nvim` works. */
export function editCommand(editCmd: string | null): string {
  if (!editCmd) return '${VISUAL:-${EDITOR:-vi}} +"$2" "$1"'
  return USES_ARG.test(editCmd) ? editCmd : `${editCmd} +"$2" "$1"`
}
