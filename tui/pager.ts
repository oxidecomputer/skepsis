/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// TUI pager lifecycle: enters raw mode, loads the patch (from stdin or VCS), then runs the
// full-screen interactive loop until `q` or `Q`.
import { join } from 'node:path'
import type * as CommentLib from '../core/comment.ts'
import { commentsAllowed } from '../core/diffSource.ts'
import { isLockfile } from '../core/generated.ts'
import { buildPayload, oneAtATime, runSend } from '../core/send.ts'
import { loadTheme, saveTheme } from '../core/settings.ts'
import { App } from './app.ts'
import type { Follow } from './follow.ts'
import type { Upgrades } from './wholeFile.ts'
import { highlightAll, highlightHunk, langOf, load, pierre } from './highlight.ts'
import type { TuiOptions } from './main.ts'
import { parseDisplayPatch } from './payload.ts'
import { Terminal } from './term.ts'

const { spawn, spawnSync } = process.getBuiltinModule('node:child_process')

/** Polling interval in ms for diffs ending at the working copy. SKEPSIS_POLL_MS overrides it for
 * tests. */
const POLL_MS = Number(process.env['SKEPSIS_POLL_MS']) || 2000
/** Maximum time in ms to wait for the OSC 11 background reply before exiting early on non-patch
 * input, so a late reply does not leak into the shell as typed text. Local terminals answer in ~1
 * ms, and over SSH in one round trip. */
const ASKED_MS = 200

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
  const term = new Terminal() // raw mode before anything can echo, then the background query
  mark('raw')
  void term.answered.then(() => mark('answered'))
  const setting = loadTheme('tuiTheme')
  if (langOf('x.rs')) void pierre() // unless colors are off
  const patchText = await readPatch(opts, term)
  mark('read')
  const patch = await parseDisplayPatch(
    patchText,
    opts.tabSize,
    opts.cwd,
    commentsAllowed(opts.diffSource),
  )
  mark('parsed')
  if (!patch.files.length) {
    await term.asked(ASKED_MS)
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
  let commentMod: Promise<typeof CommentLib> | undefined
  const loadComment = () => (commentMod ??= import('../core/comment.ts'))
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
      send: async (input) => {
        const r = await send!(buildPayload(source, cwd, input))
        if (r.ok) return undefined
        // When stderr was empty, include the last lines of stdout in case the command logged its
        // error there.
        return r.output
          ? `${r.error}\n${r.output.split('\n').slice(-4).join('\n')}`
          : r.error
      },
      preloadComment: () => void loadComment(),
      writeComment: async (input) => {
        const [{ insertComment }, { repoRoot }] = await Promise.all([
          loadComment(),
          import('./wholeFile.ts'),
        ])
        await insertComment(
          repoRoot(cwd),
          input.file,
          input.afterLine,
          input.lineText,
          input.text,
          input.lineCount,
          input.quote,
        )
        return undefined
      },
      removeComment: async (file, line, expectedLines) => {
        const [{ removeComment }, { repoRoot }] = await Promise.all([
          loadComment(),
          import('./wholeFile.ts'),
        ])
        await removeComment(repoRoot(cwd), file, line, expectedLines)
        return undefined
      },
      edit: async (file, line) => {
        const path = join((await import('./wholeFile.ts')).repoRoot(cwd), file)
        // spawnSync blocks the event loop, so skepsis reads nothing from the terminal meanwhile.
        const r = term.suspend((tty) =>
          spawnSync('sh', ['-c', opts.edit, 'sh', path, String(line)], {
            cwd,
            stdio: [tty, 'inherit', 'inherit'],
          }),
        )
        if (r.error) return `Couldn't run the edit command: ${r.error.message}`
        if (r.signal) return `The edit command was killed (${r.signal})`
        return r.status ? `The edit command exited with ${r.status}` : undefined
      },
      redraw: () => redraw?.(),
      refresh: async () => {
        if (!follow)
          return opts.pager
            ? "r can't run the diff again: skepsis read it on stdin, from a command it can't tell"
            : "r can't read the patch again: skepsis read it on stdin"
        return (await follow.refresh()) ? undefined : "The diff hasn't changed"
      },
      saveTheme: (theme) => saveTheme(theme, 'tuiTheme'),
    },
    !!send,
    cwd,
    commentsAllowed(source),
  )
  const view = app.view
  view.showRawComments(opts.rawComments)
  /** Background whole-file highlighter, initialized after the first frame. */
  let upgrades: Upgrades | undefined
  // Read view.patch on each call, since `r` or a change on disk replaces the patch shown.
  view.highlight = (h) => {
    const p = view.patch
    upgrades?.now(p.hunks[h]!.file)
    if (!highlightHunk(p, p.hunks[h]!))
      void load([langOf(p.files[p.hunks[h]!.file]!.path)]).then(() => redraw?.())
  }
  // Fold lockfiles by name before the first frame so they don't briefly appear unfolded. After the
  // first frame, the git check-attr result replaces this set, adding linguist-generated paths and
  // dropping lockfiles with -linguist-generated.
  view.showGenerated(patch.files.map((f) => f.path).filter(isLockfile))
  // Preload lexers for languages visible in the initial viewport before first draw.
  await load(
    [...view.screen.onScreen()].map(([i]) => langOf(patch.files[view.rows[i]!.file]!.path)),
  )
  mark('lexers')
  app.themeSetting = await setting
  /** Applies the resolved theme using the saved setting and detected terminal background. */
  const showTheme = () => {
    app.terminalTheme = term.background
    app.showTheme()
  }

  // Usually the background reply has arrived. A late reply triggers a repaint.
  showTheme()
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
  term.start((events) => {
    for (const e of events) app.input(e)
    ;[app.graphics, app.cell] = [term.graphics, term.cell]
    if (term.background !== app.terminalTheme) showTheme()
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
    if (opts.pager) {
      source = (await import('./source.ts')).parentDiff(cwd) ?? source
      view.canWrite = commentsAllowed(source)
    }
    mark('source')
    const [{ PatchMarks }, { getGeneratedFiles }] = await Promise.all([
      import('./marks.ts'),
      import('../core/generated.ts'),
    ])
    const generated = getGeneratedFiles(
      cwd,
      patch.files.map((f) => f.path),
    ).catch(() => [])
    try {
      view.showMarks(
        await PatchMarks.load(patch, cwd, source.vcs !== null && source.interdiff),
      )
    } catch (err) {
      view.message = `The viewed marks couldn't be read: ${(err as Error).message}`
    }
    view.showGenerated(await generated)
    mark('marks')
    redraw!()
    // Start after marks load so viewed (and thus folded) files are deferred until opened.
    const { Upgrades } = await import('./wholeFile.ts')
    upgrades = new Upgrades(view, cwd, redraw!, mark, view.canWrite)
    void upgrades.kick()
    if (source.vcs === null && source.once) return
    follow = new (await import('./follow.ts')).Follow(
      app,
      source,
      cwd,
      opts.tabSize,
      patch.text,
    )
    if ((source.vcs === null || source.toWorkingCopy) && opts.poll) follow.poll(POLL_MS)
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

/** Reads the patch or runs the diff command. On failure, restores the terminal, prints the error,
 * and exits with status 1, as skepsis does for the browser. */
async function readPatch(
  { diffSource, cwd, pager }: TuiOptions,
  term: Terminal,
): Promise<string> {
  const { getDiff, normalizePatch } = await import('../core/diff.ts')
  if (pager && diffSource.vcs === null) {
    // As a pager, output that isn't a patch (such as --stat) is shown as it is.
    const text = await diffSource.read()
    try {
      return normalizePatch(text)
    } catch {
      return text
    }
  }
  try {
    return (await getDiff(diffSource, cwd)).patch
  } catch (err) {
    await term.asked(ASKED_MS)
    term.restore()
    console.error((err as Error).message)
    return process.exit(1)
  }
}
