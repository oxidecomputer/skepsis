/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

/** A walkthrough group's card in the margin */
export interface MarginCard {
  /** Where the top of the group's first file is, relative to the top of the
   *  view (negative once it has scrolled past), or null if unknown */
  natural: number | null
  height: number
}

/**
 * Where each card's top goes, relative to the top of the view. Cards keep
 * their order and never overlap, and all of them stay on screen when they
 * fit: a card sits level with its group's first file where it can, and
 * otherwise stacks against the top (groups above the view) or the bottom
 * (groups below it). The active card, scrolled past, is pinned under the
 * stack above it.
 *
 * When they don't all fit, they're laid out as one list with the active card
 * on screen, level with its file if possible and otherwise leaving up to half
 * the room around it for the groups before it. The ones furthest from it go
 * off the ends.
 */
export function layoutMargin(
  cards: readonly MarginCard[],
  active: number,
  viewHeight: number,
  gap: number,
): number[] {
  const n = cards.length
  if (n === 0) return []
  // Where each card's top would be in one list starting at the top edge
  const offsets: number[] = []
  let total = gap
  for (const c of cards) {
    offsets.push(total)
    total += c.height + gap
  }

  if (total <= viewHeight) {
    // The stacks: at the top, every card above this one; at the bottom, this
    // one and every card below it
    let below = gap
    const bottomStack: number[] = Array.from({ length: n })
    for (let i = n - 1; i >= 0; i--) {
      below += cards[i]!.height
      bottomStack[i] = viewHeight - below
      below += gap
    }
    const ys: number[] = []
    for (let i = 0; i < n; i++) {
      const top = offsets[i]!
      const afterPrev = i > 0 ? ys[i - 1]! + cards[i - 1]!.height + gap : top
      const natural = cards[i]!.natural ?? -Infinity
      ys.push(Math.min(Math.max(natural, top, afterPrev), bottomStack[i]!))
    }
    return ys
  }

  // Too many to fit: shift the list so the active card shows
  const a = active >= 0 && active < n ? active : 0
  const h = cards[a]!.height
  const room = Math.max(0, (viewHeight - h) / 2)
  const want = Math.max(cards[a]!.natural ?? -Infinity, Math.min(offsets[a]!, room))
  let shift = want - offsets[a]!
  // No gap at either end of the list
  shift = Math.min(0, Math.max(viewHeight - total, shift))
  // The active card wholly on screen comes first
  shift = Math.max(gap - offsets[a]!, Math.min(viewHeight - gap - h - offsets[a]!, shift))
  return offsets.map((o) => o + shift)
}

/**
 * How much of a card's move, from top `prev` to top `next`, is a jump to
 * animate rather than apply at once, when the diff scrolled by `scrolled`
 * in between. Scrolling moves a card by between 0 (pinned or stacked) and
 * -scrolled (level with its file), and that part should follow the scroll
 * exactly. Anything beyond it came from something else: a card opening or
 * closing, say. When the scroll itself was a jump (n/p, a click), the whole
 * move is.
 */
export function jumpPart(
  prev: number,
  next: number,
  scrolled: number,
  cause: 'scroll' | 'jump',
): number {
  const moved = next - prev
  if (cause === 'jump') return moved
  const lo = Math.min(0, -scrolled)
  const hi = Math.max(0, -scrolled)
  return moved - Math.min(hi, Math.max(lo, moved))
}

/**
 * An offset that eases back to 0. Each jump adds an offset that cancels it
 * and then decays, so a card keeps moving smoothly from wherever it was
 * even when another jump comes before the last has finished.
 */
export class Glide {
  #parts: { from: number; start: number }[] = []
  readonly duration: number
  constructor(duration: number) {
    this.duration = duration
  }

  add(offset: number, now: number) {
    if (Math.abs(offset) >= 0.5) this.#parts.push({ from: offset, start: now })
  }

  /** The offset at `now` (ease-out cubic) */
  at(now: number): number {
    this.#parts = this.#parts.filter((p) => now - p.start < this.duration)
    let sum = 0
    for (const p of this.#parts)
      sum += p.from * (1 - Math.max(0, now - p.start) / this.duration) ** 3
    return sum
  }

  get moving(): boolean {
    return this.#parts.length > 0
  }
}
