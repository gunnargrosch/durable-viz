import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile, type RunOverlay, type WorkflowGraph, type WorkflowNode } from '@durable-viz/core'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import type { ExecutionSummary, HistoryEvent } from './types.js'

// DV-41: runs recorded from examples/try-blocks.* and started-together.*, checked by hand
// against the history. Each test pins the statuses and the edges the overlay takes.
const repoDir = resolve(import.meta.dirname, '..', '..', '..')
const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

interface Fixture {
  example: string
  execution: ExecutionSummary
  events: HistoryEvent[]
}

interface Run {
  graph: WorkflowGraph
  overlay: RunOverlay
  /** Status by label. A try node has no status of its own. */
  status: (label: string) => string | undefined
  /** Taken edges as "from->to", by label. The two try nodes are "try1" and "try2". */
  taken: string[]
  /** Every edge of the graph, in the same form. */
  all: string[]
}

function load(file: string): Run {
  const fixture = JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8')) as Fixture
  const graph = parseFile([resolve(repoDir, 'examples', fixture.example), resolve(repoDir, 'recording', 'extra', fixture.example)].find((file) => existsSync(file)) as string)
  const overlay = reconcile(graph, foldHistory(fixture.events, fixture.execution))
  const nodes = new Map<string, WorkflowNode>()
  const visit = (list: WorkflowNode[]): void => {
    for (const node of list) {
      nodes.set(node.id, node)
      visit(node.children ?? [])
      visit((node.branches ?? []).flatMap((branch) => branch.nodes))
    }
  }
  visit(graph.nodes)
  const tries = graph.nodes.filter((node) => node.kind === 'try').map((node) => node.id)
  const name = (id: string): string => {
    const node = nodes.get(id)!
    // Older TypeScript labels were "wait: cool-down"; keep reading either form.
    return node.kind === 'try' ? `try${tries.indexOf(id) + 1}` : node.label.replace(/^wait: /, '')
  }
  const key = (from: string, to: string): string => `${name(from)}->${name(to)}`
  const takenKeys = new Set(overlay.takenEdges)
  const byLabel = (label: string): WorkflowNode | undefined => [...nodes.values()].find((node) => name(node.id) === label)
  return {
    graph,
    overlay,
    status: (label) => overlay.nodes[byLabel(label)?.id ?? '']?.status,
    taken: graph.edges.filter((edge) => takenKeys.has(`${edge.from}->${edge.to}`)).map((edge) => key(edge.from, edge.to)),
    all: graph.edges.map((edge) => key(edge.from, edge.to)),
  }
}

function assertEdges(run: Run, taken: string[]): void {
  assert.deepEqual([...run.taken].sort(), [...taken].sort())
}

const noFailure = ['Start->try1', 'try1->reserve-stock', 'reserve-stock->charge-card', 'charge-card->record-order',
  'record-order->try2', 'try2->notify-customer', 'notify-customer->finish', 'finish->End']
const compensated = ['Start->try1', 'try1->reserve-stock', 'reserve-stock->charge-card', 'release-stock->record-order',
  'record-order->try2', 'try2->notify-customer', 'notify-customer->finish', 'finish->End']
const rethrown = ['Start->try1', 'try1->reserve-stock', 'reserve-stock->charge-card', 'charge-card->record-order',
  'record-order->try2', 'try2->notify-customer']

// Python and Java have a second, bare clause with its own step, which no run reaches.
const tryRuns = [
  { prefix: 'ts', other: undefined },
  { prefix: 'py', other: 'cancel-order' },
  { prefix: 'java', other: 'cancel-order' },
  { prefix: 'cs', other: undefined },
]

for (const { prefix, other } of tryRuns) {
  describe(`reconcile recorded try blocks (${prefix}-try-blocks, DV-38, DV-41)`, () => {
    it('should take the error edge into the catch that ran, and not the edge out of the failed step', () => {
      const run = load(`${prefix}-try-blocks.fail-second.json`)
      assert.equal(run.overlay.executionStatus, 'SUCCEEDED')
      assert.equal(run.status('reserve-stock'), 'succeeded')
      assert.equal(run.status('charge-card'), 'failed')
      assert.equal(run.status('release-stock'), 'succeeded')
      assert.equal(run.status('record-order'), 'succeeded')
      assert.equal(run.status('finish'), 'succeeded')
      if (other) assert.equal(run.status(other), 'notRun', 'the bare clause did not run')
      assert.ok(!run.taken.includes('charge-card->record-order'))
      assert.ok(!run.taken.includes('try2->End'))
      if (other) assert.ok(!run.taken.includes('try1->cancel-order'))
      assertEdges(run, [...compensated, 'try1->release-stock'])
    })

    it('should take no error edge when nothing fails', () => {
      const run = load(`${prefix}-try-blocks.ok.json`)
      assert.equal(run.overlay.executionStatus, 'SUCCEEDED')
      assert.equal(run.status('charge-card'), 'succeeded')
      assert.equal(run.status('release-stock'), 'notRun')
      if (other) assert.equal(run.status(other), 'notRun')
      assertEdges(run, noFailure)
    })

    it('should take the error edge of a catch with no durable work to End when a step in the block failed', () => {
      const run = load(`${prefix}-try-blocks.rethrow.json`)
      assert.equal(run.overlay.executionStatus, 'FAILED')
      assert.equal(run.status('notify-customer'), 'failed')
      assert.equal(run.status('finish'), 'notRun')
      assert.equal(run.status('release-stock'), 'notRun')
      assert.ok(!run.taken.includes('notify-customer->finish'))
      assertEdges(run, [...rethrown, 'try2->End'])
    })
  })
}

const startedRuns = ['ts', 'java', 'go', 'cs', 'rs']

for (const prefix of startedRuns) {
  describe(`reconcile recorded operations started together (${prefix}-started-together, DV-3, DV-41)`, () => {
    it('should take an edge into and out of every branch when they all finish', () => {
      const run = load(`${prefix}-started-together.standard.json`)
      assert.equal(run.overlay.executionStatus, 'SUCCEEDED')
      for (const label of ['started together', 'charge-card', 'cool-down', 'inventory', 'reserve-items', 'ship']) {
        assert.equal(run.status(label), 'succeeded', label)
      }
      assertEdges(run, [
        'Start->started together',
        'started together->charge-card', 'started together->cool-down', 'started together->inventory',
        'charge-card->ship', 'cool-down->ship', 'inventory->ship', 'ship->End',
      ])
    })

    it('should mark the started step and the group failed, and take no edge into ship', () => {
      const run = load(`${prefix}-started-together.step-fails.json`)
      assert.equal(run.overlay.executionStatus, 'FAILED')
      assert.equal(run.status('started together'), 'failed')
      assert.equal(run.status('charge-card'), 'failed')
      assert.equal(run.status('cool-down'), 'succeeded')
      assert.equal(run.status('ship'), 'notRun')
      // The C# run ended before the child context finished, so the context is cancelled; the other runs let it finish.
      if (prefix === 'cs') {
        assert.equal(run.status('inventory'), 'cancelled')
        assert.equal(run.status('reserve-items'), 'notRun')
      } else {
        assert.equal(run.status('inventory'), 'succeeded')
        assert.equal(run.status('reserve-items'), 'succeeded')
      }
      assertEdges(run, [
        'Start->started together',
        'started together->charge-card', 'started together->cool-down', 'started together->inventory',
      ])
    })
  })
}

describe('reconcile the recorded .NET replay runs (DV-18)', () => {
  // Where the .NET SDK throws a failed operation's error after the function suspends: at the line
  // that starts the operation. Each case names its operations apart (DV-43).
  const status = (file: string) => load(file)

  it('should fail the run when the invoke started before the try fails, with the catch never reached', () => {
    const run = status('cs-dotnet-replay.invoke-outside.json')
    assert.equal(run.overlay.executionStatus, 'FAILED')
    assert.equal(run.status('hold-payment-outside'), 'failed')
    assert.equal(run.status('record-outcome'), 'notRun')
  })

  it('should catch the same failure when the invoke starts inside the try', () => {
    const run = status('cs-dotnet-replay.invoke-inside.json')
    assert.equal(run.overlay.executionStatus, 'SUCCEEDED')
    assert.equal(run.status('hold-payment-inside'), 'failed')
    assert.equal(run.status('record-outcome'), 'succeeded')
  })

  it('should take only the side of each condition the run went, through a branch that starts with a try (DV-44)', () => {
    const run = status('cs-dotnet-replay.invoke-inside.json')
    const conditions = run.graph.nodes.filter((node) => node.kind === 'condition')
    const takenOut = conditions.map((node) => run.graph.edges.filter((edge) => edge.from === node.id && run.overlay.takenEdges.includes(`${edge.from}->${edge.to}`)).map((edge) => edge.label))
    assert.deepEqual(takenOut, [['no'], ['yes'], []])
  })

  it('should fail the run when a step started before the try fails and the function suspends in between', () => {
    const run = status('cs-dotnet-replay.step-outside.json')
    assert.equal(run.overlay.executionStatus, 'FAILED')
    assert.equal(run.status('charge-card'), 'failed')
    assert.equal(run.status('settle'), 'succeeded')
    assert.equal(run.status('record-outcome'), 'notRun')
  })
})

// DV-64: runs recorded from examples/microvm.ts and microvm.py in eu-north-1, with a real MicroVM image.
// The TypeScript SDK records subtypes for the operations of the extension. The Python extension
// records none, so its operations are plain child contexts, steps and callbacks that match by name.
for (const prefix of ['ts', 'py']) {
  describe(`reconcile recorded MicroVM runs (${prefix}-microvm, DV-64)`, () => {
    it('should mark the MicroVM, the session and its jobs succeeded, and take every edge', () => {
      const run = load(`${prefix}-microvm.standard.json`)
      assert.equal(run.overlay.executionStatus, 'SUCCEEDED')
      for (const label of ['build', 'pipeline', 'write', 'pause', 'read']) {
        assert.equal(run.status(label), 'succeeded', label)
      }
      assertEdges(run, ['Start->build', 'build->pipeline', 'pipeline->End'])
    })

    it('should match each MicroVM node to its own run, and list none of the extension\'s internal operations as unmatched', () => {
      const run = load(`${prefix}-microvm.standard.json`)
      for (const node of Object.values(run.overlay.nodes)) {
        if (node.status !== 'succeeded') continue
        assert.equal(node.runIds.length, 1)
      }
      assert.deepEqual(run.overlay.unmatched, [])
    })
  })
}
