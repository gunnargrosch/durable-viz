import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { formatBatchFailures, parseFile, renderMermaid } from '@durable-viz/core'
import { batchFailures, sumBatchFailures } from './batch.js'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import { formatRunText, runTreeToGraph } from './render.js'
import type { ExecutionSummary, HistoryEvent, RunKind, RunNode, RunStatus } from './types.js'

const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')
const repoDir = resolve(import.meta.dirname, '..', '..', '..')

// order-1009 from the blog post's sample: reserve-payment failed, and the parallel succeeded.
const declined = JSON.parse(readFileSync(resolve(historiesDir, 'ts-order-parallel-guard.payment-declined.json'), 'utf-8')) as { execution: ExecutionSummary; events: HistoryEvent[] }
const tree = () => foldHistory(declined.events, declined.execution)

let nextId = 0
const run = (kind: RunKind, status: RunStatus, children: RunNode[] = []): RunNode =>
  ({ id: `op-${nextId++}`, kind, status, attempts: [], firstEventId: nextId, children })

describe('batchFailures', () => {
  it('should count failed branches of a parallel that succeeded', () => {
    const parallel = tree().root.children.find((child) => child.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.status, 'succeeded')
    assert.deepEqual(batchFailures(parallel), { failed: 1, total: 2, unit: 'branches' })
  })

  it('should count map items, and FLAT operations with no total', () => {
    const map = run('map', 'succeeded', [run('iteration', 'succeeded'), run('iteration', 'failed'), run('iteration', 'timedOut')])
    assert.deepEqual(batchFailures(map), { failed: 2, total: 3, unit: 'items' })
    const flat = run('parallel', 'succeeded', [run('step', 'succeeded'), run('step', 'failed')])
    assert.deepEqual(batchFailures(flat), { failed: 1, unit: 'operations' })
  })

  it('should say nothing when no branch failed, or for other kinds', () => {
    assert.equal(batchFailures(run('parallel', 'succeeded', [run('branch', 'succeeded'), run('branch', 'succeeded')])), undefined)
    assert.equal(batchFailures(run('step', 'failed')), undefined)
  })

  it('should add up a parallel that ran several times', () => {
    const one = () => run('parallel', 'succeeded', [run('branch', 'succeeded'), run('branch', 'failed')])
    assert.deepEqual(sumBatchFailures([one(), one()]), { failed: 2, total: 4, unit: 'branches' })
  })

  it('should word the count', () => {
    assert.equal(formatBatchFailures({ failed: 1, total: 2, unit: 'branches' }), '1 of 2 branches failed')
    assert.equal(formatBatchFailures({ failed: 1, unit: 'operations' }), '1 operation failed')
    assert.equal(formatBatchFailures({ failed: 2, unit: 'operations' }), '2 operations failed')
  })
})

describe('batch failures in the output', () => {
  it('should be on the parallel line of the text summary', () => {
    assert.match(formatRunText(tree()), /parallel prepare-order {2}\[succeeded, \d+ ms, 1 of 2 branches failed\]/)
  })

  it('should be on the parallel card, drawn over the source and on its own', () => {
    const graph = parseFile(resolve(repoDir, 'recording', 'extra', 'order-parallel-guard.ts'))
    const overlay = reconcile(graph, tree())
    const parallel = graph.nodes.find((node) => node.kind === 'parallel')
    assert.ok(parallel)
    assert.deepEqual(overlay.nodes[parallel.id]?.batchFailures, { failed: 1, total: 2, unit: 'branches' })
    assert.match(renderMermaid(graph, { style: 'card', overlay }), /succeeded · \d+ ms · 1 of 2 branches failed/)
    const alone = runTreeToGraph(tree())
    assert.match(renderMermaid(alone.graph, { style: 'card', overlay: alone.overlay }), /1 of 2 branches failed/)
  })
})
