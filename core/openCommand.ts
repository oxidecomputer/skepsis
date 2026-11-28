/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/** Builds the command to open `url` using `openCmd` (--open-cmd, receiving the
 *  URL as its last argument) or the platform's default opener. Used by the CLI
 *  for the web UI and by the TUI for clicked links. */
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
