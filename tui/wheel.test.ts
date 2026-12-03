/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Horizontal wheel events from trackpad drift should be ignored.
import { expect, it } from 'vitest'
import { fixture, open } from './harness.ts'
import { InputParser } from './input.ts'

const sgr = (b: number) => `\x1b[<${b};6;4M`

it('reads the wheel up and down, and drops it sideways', () => {
  const p = new InputParser()
  expect(p.feed(sgr(64) + sgr(65))).toEqual([
    { type: 'mouse', kind: 'wheel', button: -1, x: 5, y: 3 },
    { type: 'mouse', kind: 'wheel', button: 1, x: 5, y: 3 },
  ])
  // 66 and 67, and with shift, alt, or ctrl held
  expect(p.feed([66, 67, 70, 75, 83].map(sgr).join('') + 'j')).toEqual([
    { type: 'key', name: 'j' },
  ])
})

it('drops the back and forward buttons', () => {
  const p = new InputParser()
  expect(p.feed([128, 129].map(sgr).join('') + sgr(0))).toEqual([
    { type: 'mouse', kind: 'down', button: 0, x: 5, y: 3 },
  ])
})

it('the wheel sideways leaves the diff where it was', async () => {
  const run = await open(fixture('basic.patch'), { height: 8 })
  await run.type('<wheel-down 5 3><wheel-down 5 3>')
  const { scroll, cursor } = run.app.view.screen
  const before = run.screen()
  const p = new InputParser()
  for (const b of [66, 67, 66, 67, 67, 67]) for (const e of p.feed(sgr(b))) run.app.input(e)
  expect(run.app.view.screen.scroll).toEqual(scroll)
  expect(run.app.view.screen.cursor).toBe(cursor)
  expect(run.screen()).toBe(before)
})
