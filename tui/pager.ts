/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// TUI pager lifecycle: enters raw mode, loads the patch (from stdin or VCS), then either prints it
// directly if it fits in one screen (like `less -F`) or runs the full-screen interactive loop until
// `q` or `Q`.
import { readFile } from 'node:fs'
import { urlOpenCommand } from '../core/openCommand.ts'
import { buildPayload, oneAtATime, runSend } from '../core/send.ts'
import { App } from './app.ts'
import { Grid } from './grid.ts'
import type { Follow } from './follow.ts'
import type { Upgrades } from './wholeFile.ts'
import { highlightAll, highlightHunk, langOf, load, pierre } from './highlight.ts'
import { InputParser } from './input.ts'
import type { TuiOptions } from './main.ts'
import { parsePatch } from './patch.ts'
import { Terminal } from './term.ts'

const { spawn } = process.getBuiltinModule('node:child_process')

/** Polling interval in ms for diffs ending at the working copy. SKEPSIS_POLL_MS overrides it for
 * tests. */
const POLL_MS = Number(process.env['SKEPSIS_POLL_MS']) || 2000

/** Escapes terminal control sequences and C0/C1 control characters in non-patch interactive output
 * while preserving ordinary whitespace (`\t`, `\n`, `\r`) and ANSI SGR color codes (`\x1b[...m`). */
export function sanitizeTerminalOutput(text: string): string {
  // oxlint-disable-next-line no-control-regex -- sanitizing terminal control sequences
  return text.replace(/\x1b\[[0-9;:]*m|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, (m) => {
    if (m.startsWith('\x1b[')) return m
    if (m === '\x1b') return '␛'
    return `\\x${m.charCodeAt(0).toString(16).padStart(2, '0')}`
  })
}
export async function run(opts: TuiOptions, mark: (name: string) => void) {
  mark('imported')
  const term = new Terminal() // raw mode before anything can echo
  mark('raw')
  if (langOf('x.rs')) void pierre() // unless colors are off
  const patchText = await readPatch(opts, term)
  mark('read')
  const patch = parsePatch(patchText, opts.tabSize)
  mark('parsed')
  if (!patch.files.length) {
    term.restore()
    process.stdout.write(sanitizeTerminalOutput(patchText))
    process.exit(0)
  }
  const [width, height] = term.size
  // Set once the screen is taken, below. (oxlint misses that assignment after process.exit.)
  // oxlint-disable-next-line prefer-const
  let redraw: (() => void) | undefined
  const { cwd, send: command } = opts
  /** Active diff source: from CLI flags, or when piped, inferred from the parent process once the
   * patch is read, if skepsis can tell. */
  let source = opts.diffSource
  let follow: Follow | undefined
  const send = command
    ? oneAtATime((payload) =>
        runSend(command, payload, { cwd, env: { SKEPSIS_ROOT: cwd } }),
      )
    : null
  const app = new App(
    patch,
    width,
    height,
    {
      copy,
      open: (url) => open(url, opts.openCmd),
      send: async (input) => {
        const r = await send!(buildPayload(source, cwd, input))
        if (r.ok) return undefined
        // When stderr was empty, include the last lines of stdout in case the command logged its
        // error there.
        return r.output
          ? `${r.error}\n${r.output.split('\n').slice(-4).join('\n')}`
          : r.error
      },
      redraw: () => redraw?.(),
      refresh: async () => {
        if (!follow)
          return "r can't run the diff again: skepsis read it on stdin, from a command it can't tell"
        return (await follow.refresh()) ? undefined : "The diff hasn't changed"
      },
    },
    !!send,
    cwd,
  )
  const view = app.view
  /** Background whole-file highlighter, initialized after the first frame. */
  let upgrades: Upgrades | undefined
  // Read view.patch on each call, since `r` or a change on disk replaces the patch shown.
  view.highlight = (h) => {
    const p = view.patch
    upgrades?.now(p.hunks[h]!.file)
    if (!highlightHunk(p, p.hunks[h]!))
      void load([langOf(p.files[p.hunks[h]!.file]!.path)]).then(() => redraw?.())
  }
  // Preload lexers for languages visible in the initial viewport before first draw.
  await load(
    [...view.screen.onScreen()].map(([i]) => langOf(patch.files[view.rows[i]!.file]!.path)),
  )
  mark('lexers')

  // If the diff fits on one screen (leaving a row for the shell prompt), print inline and exit.
  if (view.screen.fits(height - 1)) {
    const lines = Math.min(
      height - 1,
      [...view.screen.onScreen()].reduce((n, [i]) => n + view.screen.height(i), 0),
    )
    // Add one column for the omitted scrollbar while locking the layout that was measured.
    view.layout = view.split ? 'split' : 'unified'
    view.resize(width + 1, lines)
    view.bare = true
    const grid = new Grid(width + 1, lines)
    view.draw(grid, { x: 0, y: 0, w: width + 1, h: lines })
    term.restore()
    process.stdout.write(grid.ansi(lines, width))
    mark('printed')
    process.exit(0)
  }

  const parser = new InputParser()
  /** Pending escape sequences (such as OSC 52 clipboard copies) emitted with the next frame. */
  let pending = ''
  redraw = () => {
    if (app.quit) return quit()
    const grid = app.draw()
    term.draw(grid, pending + app.out)
    pending = ''
    // Trigger whole-file highlighting for newly visible or unfolded files.
    void upgrades?.kick()
  }
  term.start((data) => {
    for (const e of parser.feed(data)) {
      if (e.type !== 'reply') app.input(e)
      else {
        term.reply(e.kind, e.value)
        ;[app.graphics, app.cell] = [term.graphics, term.cell]
      }
    }
    redraw()
  })
  process.stdout.on('resize', () => {
    app.resize(...term.size)
    term.askCellSize()
    redraw()
  })
  redraw()
  mark('first-frame')
  // Defer secondary work until after the first frame: infer the parent diff source in pager mode,
  // load viewed marks for cwd (shared with the web UI), start whole-file highlighting, and enable
  // diff polling.
  void (async () => {
    if (!source) source = (await import('./source.ts')).parentDiff(cwd) ?? null
    mark('source')
    const { PatchMarks } = await import('./marks.ts')
    try {
      view.showMarks(await PatchMarks.load(patch, cwd, source?.interdiff))
    } catch (err) {
      view.message = `The viewed marks couldn't be read: ${(err as Error).message}`
    }
    mark('marks')
    redraw!()
    // Start after marks load so viewed (and thus folded) files are deferred until opened.
    const { Upgrades } = await import('./wholeFile.ts')
    upgrades = new Upgrades(
      view,
      cwd,
      redraw!,
      mark,
      Boolean(source?.toWorkingCopy && !source.interdiff),
    )
    void upgrades.kick()
    if (!source) return
    follow = new (await import('./follow.ts')).Follow(
      app,
      source,
      cwd,
      opts.tabSize,
      patch.text,
    )
    if (source.toWorkingCopy && opts.poll) follow.poll(POLL_MS)
  })()
  void highlightAll(patch, () => {
    mark('highlighted')
    redraw()
  })

  function quit() {
    const last = app.quit === 'quit-keep' ? app.draw().ansi() : ''
    term.restore((app.images?.clear() ?? '') + last)
    process.exit(0)
  }

  /** Copy through the terminal (OSC 52, which works over SSH) and to the macOS pasteboard. */
  function copy(copied: string) {
    pending += `\x1b]52;c;${Buffer.from(copied).toString('base64')}\x07`
    if (process.platform === 'darwin')
      spawn('pbcopy', { stdio: ['pipe', 'ignore', 'ignore'] })
        .on('error', () => {})
        .stdin!.end(copied)
  }
}

function open(url: string, openCmd: string | null) {
  const { cmd, args } = urlOpenCommand(url, openCmd)
  spawn(cmd, args, { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref()
}

/** Reads the patch from stdin or runs the diff command. On diff failure, restores the terminal,
 * prints the error, and exits with status 1, as skepsis does for the browser. */
async function readPatch({ diffSource, cwd }: TuiOptions, term: Terminal): Promise<string> {
  // Read stdin asynchronously so ctrl-c on /dev/tty is handled while waiting.
  if (!diffSource)
    return new Promise((done, fail) =>
      readFile(0, 'utf8', (err, text) => (err ? fail(err) : done(text))),
    )
  const { getDiff } = await import('../core/diff.ts')
  try {
    return (await getDiff(diffSource, cwd)).patch
  } catch (err) {
    term.restore()
    console.error((err as Error).message)
    return process.exit(1)
  }
}
