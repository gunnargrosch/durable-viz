/**
 * How many branches or items of a parallel or map failed. A parallel whose branch failed
 * still succeeds, because it hands the failure back to the handler, so a reader needs
 * the count next to the status.
 */

import type { BatchFailures } from '@durable-viz/core'
import type { RunNode, RunStatus } from './types.js'

const FAILED: RunStatus[] = ['failed', 'timedOut']

export function batchFailures(run: RunNode): BatchFailures | undefined {
  if (run.kind !== 'parallel' && run.kind !== 'map') return undefined
  const nested = run.children.filter((child) => child.kind === 'branch' || child.kind === 'iteration')
  if (nested.length > 0) {
    const failed = nested.filter((child) => FAILED.includes(child.status)).length
    return failed > 0 ? { failed, total: nested.length, unit: run.kind === 'map' ? 'items' : 'branches' } : undefined
  }
  // FLAT: The operations sit right under the parallel or map, with no branch contexts to count.
  const failed = run.children.filter((child) => FAILED.includes(child.status)).length
  return failed > 0 ? { failed, unit: 'operations' } : undefined
}

/** The failures of several runs of one node, such as a parallel inside a loop. */
export function sumBatchFailures(runs: RunNode[]): BatchFailures | undefined {
  const outcomes = runs.map(batchFailures).filter((outcome): outcome is BatchFailures => outcome !== undefined)
  if (outcomes.length === 0) return undefined
  const failed = outcomes.reduce((sum, outcome) => sum + outcome.failed, 0)
  const counted = runs.map((run) => run.children.filter((child) => child.kind === 'branch' || child.kind === 'iteration').length)
  const total = outcomes.every((outcome) => outcome.total !== undefined) ? counted.reduce((sum, count) => sum + count, 0) : undefined
  return { failed, total, unit: outcomes[0].unit }
}
