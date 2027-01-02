import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { foldHistory } from './fold.js'
import { LIVE_MAX_DELAY_MS, LIVE_MIN_DELAY_MS, nextLiveDelay, runSignature } from './live.js'
import type { ExecutionSummary, HistoryEvent } from './types.js'

const fixture = (file: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'test-fixtures', 'histories', file), 'utf-8')) as { execution: ExecutionSummary; events: HistoryEvent[] }

describe('nextLiveDelay', () => {
  it('starts at 5 seconds and goes back to it after a change', () => {
    assert.equal(LIVE_MIN_DELAY_MS, 5_000)
    assert.equal(nextLiveDelay(30_000, true), 5_000)
  })

  it('doubles while nothing changes, up to 30 seconds', () => {
    const steps = [5_000]
    while (steps.length < 6) steps.push(nextLiveDelay(steps.at(-1) as number, false))
    assert.deepEqual(steps, [5_000, 10_000, 20_000, 30_000, 30_000, 30_000])
    assert.equal(LIVE_MAX_DELAY_MS, 30_000)
  })

  it('clamps a delay that is out of range or not a number', () => {
    assert.equal(nextLiveDelay(1, false), 10_000)
    assert.equal(nextLiveDelay(1e9, false), 30_000)
    assert.equal(nextLiveDelay(Number.NaN, false), 10_000)
  })
})

describe('runSignature', () => {
  it('is the same for the same run and differs when the run moves on', () => {
    const waiting = fixture('ts-order-parallel-guard.waiting-approval.json')
    const done = fixture('ts-order-parallel-guard.standard.json')
    const first = runSignature(foldHistory(waiting.events, waiting.execution))
    assert.equal(first, runSignature(foldHistory(waiting.events, waiting.execution)))
    assert.notEqual(first, runSignature(foldHistory(done.events, done.execution)))
  })
})
