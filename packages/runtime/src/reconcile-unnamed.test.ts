import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile, type WorkflowNode } from '@durable-viz/core'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import type { HistoryEvent } from './types.js'

// DV-33: an unnamed operation in the history matches only a node with a fallback label.
const fixtures = resolve(import.meta.dirname, '..', '..', 'core', 'test-fixtures')

function find(nodes: WorkflowNode[], kind: string): WorkflowNode {
  const node = nodes.find((n) => n.kind === kind)
  assert.ok(node, `no ${kind} node`)
  return node
}

describe('reconcile an unnamed map', () => {
  const graph = parseFile(resolve(fixtures, 'unnamed-map.ts'))
  // The map has no Name in the history, as the SDK writes for `context.map(items, fn)`.
  const events: HistoryEvent[] = [
    { EventId: 1, EventType: 'StepStarted', Id: 's1', Name: 'prepare', SubType: 'Step' },
    { EventId: 2, EventType: 'StepSucceeded', Id: 's1', Name: 'prepare', SubType: 'Step' },
    { EventId: 3, EventType: 'ContextStarted', Id: 'm', SubType: 'Map' },
    { EventId: 4, EventType: 'ContextStarted', Id: 'i0', ParentId: 'm', Name: 'map-item-0', SubType: 'MapIteration' },
    { EventId: 5, EventType: 'StepStarted', Id: 'p0', ParentId: 'i0', Name: 'process-0', SubType: 'Step' },
    { EventId: 6, EventType: 'StepSucceeded', Id: 'p0', ParentId: 'i0', Name: 'process-0', SubType: 'Step' },
    { EventId: 7, EventType: 'ContextSucceeded', Id: 'i0', ParentId: 'm', Name: 'map-item-0', SubType: 'MapIteration' },
    { EventId: 8, EventType: 'ContextSucceeded', Id: 'm', SubType: 'Map' },
    { EventId: 9, EventType: 'StepStarted', Id: 's2', Name: 'summarize', SubType: 'Step' },
    { EventId: 10, EventType: 'StepSucceeded', Id: 's2', Name: 'summarize', SubType: 'Step' },
  ]
  const overlay = reconcile(graph, foldHistory(events, { Status: 'SUCCEEDED' }))

  it('should draw the unnamed map with the fallback label', () => {
    assert.equal(find(graph.nodes, 'map').label, 'map')
  })

  it('should match the run of the map to its node', () => {
    const map = find(graph.nodes, 'map')
    assert.equal(overlay.nodes[map.id]?.status, 'succeeded')
    assert.deepEqual(overlay.unmatched, [])
  })
})

describe('reconcile an unnamed C# map', () => {
  const graph = parseFile(resolve(fixtures, 'CSharpUnnamedOperations.cs'))
  // `context.MapAsync(workItems, Process)` writes no Name, like the TypeScript map above.
  const events: HistoryEvent[] = [
    { EventId: 1, EventType: 'StepStarted', Id: 's1', Name: 'prepare', SubType: 'Step' },
    { EventId: 2, EventType: 'StepSucceeded', Id: 's1', Name: 'prepare', SubType: 'Step' },
    { EventId: 3, EventType: 'StepStarted', Id: 's2', SubType: 'Step' },
    { EventId: 4, EventType: 'StepSucceeded', Id: 's2', SubType: 'Step' },
    { EventId: 5, EventType: 'WaitStarted', Id: 'w1' },
    { EventId: 6, EventType: 'WaitSucceeded', Id: 'w1' },
    { EventId: 7, EventType: 'WaitStarted', Id: 'w2', Name: 'pause' },
    { EventId: 8, EventType: 'WaitSucceeded', Id: 'w2', Name: 'pause' },
    { EventId: 9, EventType: 'ContextStarted', Id: 'm', SubType: 'Map' },
    { EventId: 10, EventType: 'ContextSucceeded', Id: 'm', SubType: 'Map' },
  ]
  const overlay = reconcile(graph, foldHistory(events, { Status: 'RUNNING' }))

  it('should match the unnamed step, wait and map to their nodes', () => {
    const labels = Object.keys(overlay.nodes).map((id) => {
      const node = graph.nodes.find((n) => n.id === id)
      return `${node?.kind} ${node?.label}`
    })
    assert.deepEqual(labels, ['step prepare', 'step step', 'wait wait', 'wait pause', 'map map'])
    assert.deepEqual(overlay.unmatched, [])
  })
})
