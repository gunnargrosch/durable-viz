import { walkRun } from './fold.js'
import type { RunTree } from './types.js'

/** Live following reads a run every 5 seconds, slowing to every 30 seconds while nothing changes. */
export const LIVE_MIN_DELAY_MS = 5_000
export const LIVE_MAX_DELAY_MS = 30_000

/** The delay before the next read: Back to the minimum after a change, doubled (up to the maximum) after none. */
export function nextLiveDelay(currentMs: number, changed: boolean): number {
  if (changed) return LIVE_MIN_DELAY_MS
  const current = Number.isFinite(currentMs) ? currentMs : LIVE_MIN_DELAY_MS
  return Math.min(Math.max(current, LIVE_MIN_DELAY_MS) * 2, LIVE_MAX_DELAY_MS)
}

/** What a live update can change in the drawing of a run: Statuses, attempts and the invocation count. */
export function runSignature(tree: RunTree): string {
  return JSON.stringify([
    tree.status,
    tree.invocations,
    walkRun(tree.root).map((node) => [node.id, node.status, node.attempts.length, node.endedAt]),
  ])
}
