/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { describe, expect, it } from 'vitest'
import { Glide, jumpPart, layoutMargin } from './walkthroughLayout.ts'

const GAP = 10
const row = (natural: number | null) => ({ natural, height: 20 })

describe('layoutMargin, when every card fits', () => {
  it('puts cards level with their files', () => {
    expect(layoutMargin([row(50), row(200), row(400)], 0, 1000, GAP)).toEqual([
      50, 200, 400,
    ])
  })

  it('stacks groups above the view at the top, pinning the active one under them', () => {
    const cards = [row(-900), row(-500), { natural: -100, height: 200 }, row(600)]
    // The 20px rows at 10 and 40, the active card under them, the last level with its file
    expect(layoutMargin(cards, 2, 1000, GAP)).toEqual([10, 40, 70, 600])
  })

  it('stacks groups below the view at the bottom', () => {
    const cards = [row(100), row(2000), row(5000)]
    // 1000 - 10 - 20 = 970 for the last, 940 for the one before
    expect(layoutMargin(cards, 0, 1000, GAP)).toEqual([100, 940, 970])
  })

  it('pushes a card down rather than overlapping the one before', () => {
    const cards = [{ natural: 0, height: 300 }, row(100), row(120)]
    expect(layoutMargin(cards, 0, 1000, GAP)).toEqual([10, 320, 350])
  })

  it('stacks a card with no known position under the one before', () => {
    expect(layoutMargin([row(100), row(null)], 0, 1000, GAP)).toEqual([100, 130])
  })
})

describe('layoutMargin, when the cards overflow', () => {
  // 50 rows of 20 with 10 between: 1510 tall in a 600 view
  const many = (active: number, natural: number) =>
    Array.from({ length: 50 }, (_, i) =>
      i === active ? { natural, height: 100 } : row(i < active ? -1000 : 5000),
    )

  it('keeps the active card on screen with room for the groups before it', () => {
    const ys = layoutMargin(many(30, -40), 30, 600, GAP)
    const active = ys[30]!
    // Half of the room left by the 100px card
    expect(active).toBe(250)
    // Still one list: each card right after the one before
    for (let i = 1; i < ys.length; i++) {
      const prevHeight = i - 1 === 30 ? 100 : 20
      expect(ys[i]! - ys[i - 1]!).toBe(prevHeight + GAP)
    }
  })

  it('puts the active card level with its file when that is lower', () => {
    expect(layoutMargin(many(30, 400), 30, 600, GAP)[30]).toBe(400)
  })

  it('leaves no gap above the first card or below the last', () => {
    expect(layoutMargin(many(0, 300), 0, 600, GAP)[0]).toBe(GAP)
    const ys = layoutMargin(many(49, -40), 49, 600, GAP)
    expect(ys[49]! + 100).toBe(600 - GAP)
  })
})

describe('jumpPart', () => {
  it('follows a scroll, whether the card is pinned or level with its file', () => {
    expect(jumpPart(100, 100, 40, 'scroll')).toBe(0)
    expect(jumpPart(100, 60, 40, 'scroll')).toBe(0)
    // Leaving the stack partway through the scroll
    expect(jumpPart(100, 80, 40, 'scroll')).toBe(0)
    expect(jumpPart(100, 130, -40, 'scroll')).toBe(0)
  })

  it('animates what a scroll can’t explain', () => {
    // The card above closed: it moved up 200 with no scroll
    expect(jumpPart(500, 300, 0, 'scroll')).toBe(-200)
    // Scrolling down moves a card up, never down
    expect(jumpPart(100, 150, 40, 'scroll')).toBe(50)
    expect(jumpPart(100, 20, 40, 'scroll')).toBe(-40)
  })

  it('animates the whole move when the scroll was a jump', () => {
    expect(jumpPart(100, 60, 40, 'jump')).toBe(-40)
  })
})

describe('Glide', () => {
  it('eases an offset back to nothing', () => {
    const g = new Glide(100)
    g.add(-80, 0)
    expect(g.at(0)).toBe(-80)
    expect(g.at(50)).toBe(-10)
    expect(g.moving).toBe(true)
    expect(g.at(100)).toBe(0)
    expect(g.moving).toBe(false)
  })

  it('adds a jump that comes before the last one has settled', () => {
    const g = new Glide(100)
    g.add(-80, 0)
    g.add(40, 50)
    expect(g.at(50)).toBe(30)
    expect(g.at(100)).toBe(40 / 8)
  })

  it('ignores moves too small to see', () => {
    const g = new Glide(100)
    g.add(0.2, 0)
    expect(g.moving).toBe(false)
  })
})
