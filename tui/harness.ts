/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Headless test harness for App. Feeds key tokens as raw terminal bytes through InputParser and
// renders frames through Grid to plain-text snapshots.
import { readFileSync } from 'node:fs'
import type { SendInput } from '../core/send.ts'
import { App } from './app.ts'
import { InputParser } from './input.ts'
import { PatchMarks } from './marks.ts'
import { parseDisplayPatch, type WriteCommentInput } from './payload.ts'

export const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8')

const keyBytes: Record<string, string> = {
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  space: ' ',
  backspace: '\x7f',
  up: '\x1b[A',
  down: '\x1b[B',
  left: '\x1b[D',
  right: '\x1b[C',
  pagedown: '\x1b[6~',
  pageup: '\x1b[5~',
  'alt-enter': '\x1b\r',
  'shift-enter': '\x1b[13;2u',
  'ctrl-z': '\x1a',
}

/** Encodes a test input token (`<ctrl-p>`, `<enter>`, `<click x y>`, `<drag x y>`, `<release x y>`,
 * `<wheel-down x y>`, `<paste text>`, or literal text) into terminal bytes. */
function bytes(token: string): string {
  const m = /^<([\w-]+)(?: (.*))?>$/.exec(token)
  if (!m) return token
  const [, name = '', rest] = m
  const [x = 0, y = 0] = (rest ?? '').split(' ').map(Number)
  const sgr = (b: number, end = 'M') => `\x1b[<${b};${x + 1};${y + 1}${end}`
  if (name === 'click') return sgr(0) + sgr(0, 'm')
  if (name === 'press') return sgr(0)
  if (name === 'drag') return sgr(32)
  if (name === 'release') return sgr(0, 'm')
  if (name === 'wheel-down') return sgr(65)
  if (name === 'wheel-up') return sgr(64)
  if (name === 'paste') return `\x1b[200~${rest}\x1b[201~`
  if (keyBytes[name]) return keyBytes[name]
  const ctrl = /^ctrl-([a-z])$/.exec(name)
  if (ctrl) return String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96)
  throw new Error(`no bytes for ${token}`)
}

export interface Run {
  app: App
  sent: object[]
  written: WriteCommentInput[]
  removed: { file: string; line: number }[]
  /** Files and lines opened in the editor. */
  edited: { file: string; line: number }[]
  preloaded: number
  copied: string[]
  /** Count of asynchronous redraws requested outside input handling. */
  redraws: number
  /** Theme settings passed to saveTheme. */
  themes: string[]
  /** Optional test handler invoked when `r` is pressed. */
  refresh?: () => Promise<string | undefined>
  type(keys: string): Promise<void>
  screen(): string
}

export async function open(
  patch: string,
  opts: {
    width?: number
    height?: number
    /** Enables comments. A function given here does the sending and resolves to why a send failed,
     * if it did. */
    send?: boolean | ((p: SendInput) => Promise<string | undefined>)
    /** Enables working-copy comments. A function given here handles inserts and resolves to an
     * error message on failure. */
    write?: boolean | ((p: WriteCommentInput) => Promise<string | undefined>)
    /** Optional handler for resolving `<review>` comments with `R`. */
    remove?: (file: string, line: number) => Promise<string | undefined>
    graphics?: boolean
    /** Directory whose viewed marks to load, as the pager does. */
    marks?: string
    /** Starts with `<review>` blocks drawn as raw lines, as `--raw-comments` does. */
    rawComments?: boolean
  } = {},
): Promise<Run> {
  const run: Run = {
    sent: [],
    written: [],
    removed: [],
    edited: [],
    preloaded: 0,
    copied: [],
    redraws: 0,
    themes: [],
    app: undefined as unknown as App,
    async type(s: string) {
      const parser = new InputParser()
      for (const token of s.match(/<[^>]+>|[^<]/gu) ?? []) {
        for (const e of parser.feed(bytes(token))) run.app.input(e)
        // oxlint-disable-next-line no-await-in-loop -- each key sees the last one's effects
        await run.app.busy
        run.app.draw()
      }
    },
    screen: () => run.app.draw().lines().join('\n'),
  }
  run.app = new App(
    // Use 4-column tabs to match the existing snapshots.
    await parseDisplayPatch(patch, 4),
    opts.width ?? 80,
    opts.height ?? 16,
    {
      copy: (t) => run.copied.push(t),
      send: async (p) => {
        run.sent.push(p)
        return typeof opts.send === 'function' ? opts.send(p) : undefined
      },
      preloadComment: () => void run.preloaded++,
      writeComment: async (p) => {
        run.written.push(p)
        return typeof opts.write === 'function' ? opts.write(p) : undefined
      },
      removeComment: async (file, line) => {
        run.removed.push({ file, line })
        return opts.remove ? opts.remove(file, line) : undefined
      },
      edit: async (file, line) => {
        run.edited.push({ file, line })
        return undefined
      },
      redraw: () => void run.redraws++,
      refresh: async () => run.refresh?.(),
      saveTheme: async (t) => void run.themes.push(t),
    },
    !!opts.send,
    process.cwd(),
    !!opts.write,
  )
  if (opts.graphics) [run.app.graphics, run.app.cell] = [true, [8, 16]]
  if (opts.rawComments) run.app.view.showRawComments(true)
  run.app.draw() // Match the pager, which draws an initial frame before reading input.
  if (opts.marks) run.app.view.showMarks(await PatchMarks.load(run.app.patch, opts.marks))
  return run
}

/** Opens `patch`, feeds `keys`, and returns the resulting screen text. */
export async function shown(
  patch: string,
  keys: string,
  opts?: Parameters<typeof open>[1],
): Promise<string> {
  const run = await open(patch, opts)
  await run.type(keys)
  return run.screen()
}
