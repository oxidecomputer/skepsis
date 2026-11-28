/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Parses raw terminal bytes into structured input events: named keys (`j`, `G`, `ctrl-p`,
// `alt-enter`, `cmd-z`, `shift-tab`, `up`, `esc`, ...) from plain bytes, legacy escapes, and kitty
// CSI u sequences, plus SGR mouse reports, bracketed paste, and replies to queries from term.ts.
export type Input =
  | { type: 'key'; name: string }
  | {
      type: 'mouse'
      kind: 'down' | 'up' | 'drag' | 'move' | 'wheel'
      button: number
      x: number
      y: number
    }
  | { type: 'paste'; text: string }
  | {
      type: 'reply'
      kind: 'kitty-keys' | 'graphics' | 'cell-size' | 'attributes' | 'background'
      value: number[]
    }

const PASTE_END = '\x1b[201~'

/** Applies kitty/xterm modifier bits (encoded value minus one) to a key name. */
function named(base: string, mods: number): string {
  let name = base
  if (mods & 1) name = /^[a-z]$/.test(base) ? base.toUpperCase() : `shift-${base}`
  if (mods & 2) name = `alt-${name}`
  if (mods & 4) name = `ctrl-${name}`
  if (mods & 8) name = `cmd-${name}`
  return name
}

const legacy: Record<string, string> = {
  '\r': 'enter',
  '\n': 'ctrl-j',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'ctrl-h',
  ' ': 'space',
  '\x00': 'ctrl-space',
}
const csiKeys: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift-tab',
  P: 'f1',
  Q: 'f2',
  S: 'f4',
}
const tildeKeys: Record<string, string> = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
}
const kittyKeys: Record<number, string> = {
  13: 'enter',
  9: 'tab',
  27: 'esc',
  127: 'backspace',
  32: 'space',
  8: 'backspace',
}

/** Maps a single character to its key name: some control characters by name (such as `enter`), and
 * the rest as ctrl-<letter>. */
function charKey(c: string): string {
  if (legacy[c]) return legacy[c]
  const code = c.charCodeAt(0)
  if (code >= 1 && code <= 26) return `ctrl-${String.fromCharCode(code + 96)}`
  return c
}

export class InputParser {
  #buf = ''
  #paste?: string

  /** Parses incoming bytes into events, buffering any incomplete trailing escape sequence. */
  feed(chunk: string): Input[] {
    const out: Input[] = []
    this.#buf += chunk
    const s = this.#buf
    let i = 0
    while (i < s.length) {
      if (this.#paste !== undefined) {
        const end = s.indexOf(PASTE_END, i)
        if (end < 0) {
          // Retain the longest trailing suffix that could begin PASTE_END so a terminator split
          // across reads still closes the paste on the next chunk.
          let keep = 0
          for (let len = Math.min(PASTE_END.length - 1, s.length - i); len > 0; len--) {
            if (s.endsWith(PASTE_END.slice(0, len))) {
              keep = len
              break
            }
          }
          this.#paste += s.slice(i, s.length - keep)
          i = s.length - keep
          break
        }
        out.push({ type: 'paste', text: this.#paste + s.slice(i, end) })
        this.#paste = undefined
        i = end + PASTE_END.length
        continue
      }
      if (s[i] !== '\x1b') {
        const c = String.fromCodePoint(s.codePointAt(i)!)
        out.push({ type: 'key', name: charKey(c) })
        i += c.length
        continue
      }
      const used = this.#escape(s, i, out)
      if (used === 0) break // incomplete
      i += used
    }
    this.#buf = s.slice(i)
    return out
  }

  /** Parse the escape sequence at s[i]. Returns its length, or 0 if it is incomplete. */
  #escape(s: string, i: number, out: Input[]): number {
    const next = s[i + 1]
    if (next === undefined) {
      out.push({ type: 'key', name: 'esc' })
      return 1
    }
    if (next === '[') {
      // oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
      const m = /^\x1b\[([<?>=]?)([\d;:]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(
        s.slice(i, i + 64),
      )
      // oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
      if (!m) return /^\x1b\[[<?>=]?[\d;:]*$/.test(s.slice(i)) ? 0 : 2
      this.#csi(m[1]!, m[2]!, m[4]!, out)
      return m[0].length
    }
    if (next === 'O') {
      if (i + 2 >= s.length) return 0
      out.push({ type: 'key', name: csiKeys[s[i + 2]!] ?? s[i + 2]! })
      return 3
    }
    if (next === '_' || next === ']' || next === 'P') {
      // APC (kitty graphics replies), OSC, and DCS strings end with ST or BEL.
      const st = s.indexOf('\x1b\\', i + 2)
      const bel = next === ']' ? s.indexOf('\x07', i + 2) : -1
      const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st >= 0 ? st + 2 : -1
      if (end < 0) return 0
      const body = s.slice(i + 2, end - (s[end - 1] === '\x07' ? 1 : 2))
      if (next === '_' && body.startsWith('G'))
        out.push({
          type: 'reply',
          kind: 'graphics',
          value: body.includes(';OK') ? [1] : [0],
        })
      // Parse OSC 11 background reply (1–4 hex digits per channel, scaled to 0–255).
      const bg =
        next === ']' &&
        /^11;rgba?:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})/i.exec(body)
      if (bg)
        out.push({
          type: 'reply',
          kind: 'background',
          value: bg
            .slice(1)
            .map((h) => Math.round((parseInt(h, 16) * 255) / (16 ** h.length - 1))),
        })
      return end - i
    }
    // Alt+<key> encoded as ESC followed by the key (non-kitty terminals).
    const c = String.fromCodePoint(s.codePointAt(i + 1)!)
    out.push({ type: 'key', name: `alt-${charKey(c)}` })
    return 1 + c.length
  }

  #csi(prefix: string, params: string, final: string, out: Input[]) {
    const nums = params.split(';').map((p) => Number(p.split(':')[0]) || 0)
    const mods = Math.max(0, (nums[1] || 1) - 1)
    if (prefix === '<' && (final === 'M' || final === 'm')) {
      const [b, x, y] = nums
      // Ignore horizontal wheel events (66 and 67), which a trackpad sends as a swipe drifts.
      // Nothing scrolls sideways. Treated as the vertical wheel, they scrolled the diff up or down.
      if ((b! & 66) === 66) return
      // Ignore back/forward mouse buttons (128 and up).
      if (b! & 128) return
      const kind =
        final === 'm'
          ? 'up'
          : b! & 64
            ? 'wheel'
            : b! & 32
              ? (b! & 3) === 3
                ? 'move'
                : 'drag'
              : 'down'
      out.push({
        type: 'mouse',
        kind,
        button: kind === 'wheel' ? (b! & 1 ? 1 : -1) : b! & 3,
        x: x! - 1,
        y: y! - 1,
      })
    } else if (prefix === '?' && final === 'u')
      out.push({ type: 'reply', kind: 'kitty-keys', value: nums })
    else if (prefix === '?' && final === 'c')
      out.push({ type: 'reply', kind: 'attributes', value: nums })
    else if (!prefix && final === 't' && nums[0] === 6)
      out.push({ type: 'reply', kind: 'cell-size', value: [nums[1]!, nums[2]!] })
    else if (!prefix && final === '~' && nums[0] === 200) this.#paste = ''
    else if (!prefix && final === 'u') {
      const code = nums[0]!
      const base = kittyKeys[code] ?? String.fromCodePoint(code)
      // Shift with a printable key is the shifted character itself.
      const shifted = mods & 1 && base.length === 1 && !/[a-z]/.test(base)
      out.push({
        type: 'key',
        name: named(shifted ? base : base, shifted ? mods & ~1 : mods),
      })
    } else if (!prefix && final === '~' && tildeKeys[nums[0]!])
      out.push({ type: 'key', name: named(tildeKeys[nums[0]!]!, mods) })
    else if (!prefix && csiKeys[final])
      out.push({ type: 'key', name: named(csiKeys[final], final === 'Z' ? 0 : mods) })
  }
}
