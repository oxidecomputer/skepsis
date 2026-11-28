/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/** The command that opens `url`: `openCmd` (--open-cmd) given the URL as its
 *  last argument, or the system opener. The CLI opens the page with it. */
export function urlOpenCommand(
  url: string,
  openCmd: string | null,
): { cmd: string; args: string[] } {
  // "$1" rather than splicing the URL into the command, so the shell never
  // parses it.
  if (openCmd) return { cmd: 'sh', args: ['-c', `${openCmd} "$1"`, 'sh', url] }
  switch (process.platform) {
    case 'darwin':
      return { cmd: 'open', args: [url] }
    case 'win32':
      return { cmd: 'cmd', args: ['/c', 'start', '', url] }
    default:
      return { cmd: 'xdg-open', args: [url] }
  }
}
