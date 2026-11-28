/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Terminal I/O: puts /dev/tty in raw mode while stdin supplies the patch, manages alternate screen,
// mouse, and paste modes, probes background color, kitty keyboard/graphics protocols, and cell
// size, writes incremental frames inside synchronized updates, and restores terminal state on exit.
import { openSync, writeSync } from 'node:fs'
import tty from 'node:tty'
import { sgr, type Grid } from './grid.ts'
import { InputParser, type Input } from './input.ts'
import { themeOf, type ThemeName } from './theme.ts'

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h'
const LEAVE = '\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'
/** Queries kitty keyboard flags, kitty graphics support, cell size, and DA1. Every terminal answers
 * DA1, so receiving it first means earlier queries are unsupported. */
export const QUERIES = '\x1b[?u\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[16t\x1b[c'
/** Queries terminal background color (OSC 11) followed by DA1 as a sentinel. Sent immediately on
 * open so the reply arrives before the first frame. */
export const BACKGROUND = '\x1b]11;?\x1b\\\x1b[c'
const KITTY_KEYS_ON = '\x1b[>1u'
const KITTY_KEYS_OFF = '\x1b[<u'

/** Writes all of `s` to `fd`, retrying on EAGAIN when the descriptor is non-blocking. */
export function writeAll(s: string | Uint8Array, fd = 1) {
  const buf = typeof s === 'string' ? Buffer.from(s) : s
  for (let off = 0; off < buf.length;) {
    try {
      off += writeSync(fd, buf, off)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e
    }
  }
}

/** Encodes the cell diff from `prev` to `next` as ANSI sequences (cursor moves, SGR styles, and OSC
 * 8 links) wrapped in a synchronized update. */
export function frameBytes(prev: Grid | undefined, next: Grid): string {
  const same =
    prev && prev.width === next.width && prev.height === next.height ? prev : undefined
  let out = same ? '' : '\x1b[0m\x1b[2J'
  let at = -1
  let style = ''
  let link: string | undefined
  for (let i = 0; i < next.ch.length; i++) {
    const ch = next.ch[i]
    if (ch === '') continue
    if (
      same &&
      same.ch[i] === ch &&
      same.fg[i] === next.fg[i] &&
      same.bg[i] === next.bg[i] &&
      same.attr[i] === next.attr[i] &&
      same.link[i] === next.link[i]
    )
      continue
    // Reposition explicitly at column 0 of each row so width mismatches in one row do not shift
    // subsequent rows.
    if (at !== i || i % next.width === 0)
      out += `\x1b[${Math.floor(i / next.width) + 1};${(i % next.width) + 1}H`
    const s = sgr(next.fg[i]!, next.bg[i]!, next.attr[i]!)
    if (s !== style) out += style = s
    if (next.link[i] !== link) {
      link = next.link[i]
      out += link ? `\x1b]8;id=${linkId(link)};${link}\x1b\\` : '\x1b]8;;\x1b\\'
    }
    out += ch
    at = i + (next.ch[i + 1] === '' && (i + 1) % next.width ? 2 : 1)
  }
  if (link) out += '\x1b]8;;\x1b\\'
  return out && `\x1b[?2026h${out}\x1b[0m\x1b[?2026l`
}

const linkIds = new Map<string, number>()
const linkId = (url: string) =>
  linkIds.get(url) ?? (linkIds.set(url, linkIds.size + 1), linkIds.size)

export class Terminal {
  input: tty.ReadStream
  kittyKeys = false
  graphics = false
  /** Cell size in pixels, set after the terminal responds to the cell-size query. */
  cell?: [number, number]
  /** Detected terminal background theme, set after the OSC 11 response. */
  background?: ThemeName
  #last?: Grid
  #on = false
  #parser = new InputParser()
  #onInput?: (events: Input[]) => void
  /** Count of DA1 replies received: 1 ends the background probe, 2 ends capability probes. */
  #attributes = 0
  #asked = Promise.withResolvers<undefined>()
  /** Resolves once the terminal has answered the background query. */
  readonly answered = this.#asked.promise
  /** Input queued before `start` enters the alternate screen. */
  #typed: Input[] = []

  /** Opens /dev/tty in raw mode immediately so early keystrokes are not echoed. */
  constructor() {
    let fd: number
    try {
      fd = openSync('/dev/tty', 'r')
    } catch {
      fd = 0
    }
    this.input = new tty.ReadStream(fd)
    this.input.setRawMode(true)
    // Start reading immediately: in raw mode ctrl-c arrives as a byte instead of SIGINT. A slow
    // patch (such as a long `git log -p`) may delay `start()`. Forwarding ctrl-c as SIGINT stops
    // the whole pipeline.
    this.input.setEncoding('utf8')
    this.input.on('data', this.#read)
    writeAll(BACKGROUND)
    const quit = (code: number) => () => {
      this.restore()
      process.exit(code)
    }
    // Exit if the terminal stream closes or errors.
    this.input.on('end', quit(129))
    this.input.on('error', quit(129))
    process.on('SIGHUP', quit(129))
    process.on('SIGINT', quit(130))
    process.on('SIGTERM', quit(143))
    process.on('exit', () => this.restore())
    process.on('uncaughtException', (e) => {
      this.restore()
      process.stderr.write(`skepsis: ${e.stack ?? e}\n`)
      process.exit(70)
    })
  }

  get size(): [number, number] {
    return [process.stdout.columns || 80, process.stdout.rows || 24]
  }

  /** Enters the alternate screen, enables mouse and paste reporting, sends capability queries, and
   * delivers buffered and future input (excluding terminal replies) to `onInput`. */
  start(onInput: (events: Input[]) => void) {
    this.#on = true
    writeAll(ENTER + QUERIES)
    this.#onInput = onInput
    if (this.#typed.length) onInput(this.#typed.splice(0))
  }

  /** Wait until the terminal has answered the background query, or `ms` have passed. */
  asked(ms: number): Promise<unknown> {
    return Promise.race([
      this.answered,
      new Promise<void>((done) => setTimeout(done, ms).unref()),
    ])
  }

  #read = (s: string) => {
    const events = this.#parser.feed(s).filter((e) => {
      if (e.type === 'reply') this.#reply(e.kind, e.value)
      return e.type !== 'reply'
    })
    if (this.#onInput) this.#onInput(events)
    else if (events.some((e) => e.type === 'key' && e.name === 'ctrl-c'))
      process.kill(0, 'SIGINT')
    else this.#typed.push(...events)
  }

  /** Records what a reply to the queries says. */
  #reply(kind: string, value: number[]) {
    if (kind === 'kitty-keys' && !this.kittyKeys) {
      this.kittyKeys = true
      writeAll(KITTY_KEYS_ON)
    } else if (kind === 'graphics' && this.#attributes < 2) this.graphics = value[0] === 1
    else if (kind === 'cell-size' && value[0]! > 0 && value[1]! > 0)
      this.cell = [value[1]!, value[0]!]
    else if (kind === 'background') this.background = themeOf(value)
    else if (kind === 'attributes' && ++this.#attributes === 1)
      this.#asked.resolve(undefined)
  }

  /** Re-queries terminal cell pixel dimensions (for example, after a resize). */
  askCellSize() {
    writeAll('\x1b[16t')
  }

  /** Writes `before` (such as image or clipboard escapes) followed by the change from the last
   * frame. */
  draw(grid: Grid, before = '') {
    const out = before + frameBytes(this.#last, grid)
    this.#last = grid
    if (out) writeAll(out)
  }

  /** Clears the cached frame so the next draw redraws the entire screen. */
  invalidate() {
    this.#last = undefined
  }

  /** Leaves the alternate screen, disables mouse/paste reporting and raw mode, and optionally
   * writes `after` to the normal screen. Idempotent and safe if the terminal is already closed. */
  restore(after = '') {
    try {
      if (this.#on) writeAll((this.kittyKeys ? KITTY_KEYS_OFF : '') + LEAVE + after)
    } catch {}
    this.#on = false
    try {
      this.input.setRawMode(false)
    } catch {}
  }
}
