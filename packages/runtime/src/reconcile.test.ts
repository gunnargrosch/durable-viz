import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile, type RunOverlay, type WorkflowGraph, type WorkflowNode } from '@durable-viz/core'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import type { ExecutionSummary, HistoryEvent } from './types.js'

const repoDir = resolve(import.meta.dirname, '..', '..', '..')
const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

interface Fixture {
  example: string
  case: string
  execution: ExecutionSummary
  events: HistoryEvent[]
}

function sourceFor(example: string): string {
  const extra = resolve(repoDir, 'recording', 'extra', example)
  if (existsSync(extra)) return extra
  // Histories recorded from an example that moved to the core test fixtures.
  const fixture = resolve(repoDir, 'packages', 'core', 'test-fixtures', example)
  return existsSync(fixture) ? fixture : resolve(repoDir, 'examples', example)
}

function overlayFor(file: string): { graph: WorkflowGraph; overlay: RunOverlay } {
  const fixture = JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8')) as Fixture
  const graph = parseFile(sourceFor(fixture.example))
  return { graph, overlay: reconcile(graph, foldHistory(fixture.events, fixture.execution)) }
}

function byLabel(graph: WorkflowGraph, label: string): WorkflowNode {
  const visit = (nodes: WorkflowNode[]): WorkflowNode | undefined => {
    for (const node of nodes) {
      if (node.label === label) return node
      const inner = visit(node.children ?? []) ?? visit((node.branches ?? []).flatMap((branch) => branch.nodes))
      if (inner) return inner
    }
    return undefined
  }
  const node = visit(graph.nodes)
  assert.ok(node, `no node labeled ${label}`)
  return node
}

function statusOf(file: string, label: string): string | undefined {
  const { graph, overlay } = overlayFor(file)
  return overlay.nodes[byLabel(graph, label).id]?.status
}

const fixtureFiles = readdirSync(historiesDir).filter((file) => file.endsWith('.json'))

describe('reconcile on recorded runs of the examples', () => {
  for (const file of fixtureFiles) {
    it(`should match every operation of ${file} to the source`, () => {
      const { overlay } = overlayFor(file)
      assert.deepEqual(overlay.unmatched, [], 'should leave no run operation unmatched')
      const statuses = Object.values(overlay.nodes).map((node) => node.status)
      assert.ok(statuses.some((status) => status !== 'notRun'), 'should mark at least one node as run')
      // Handlers in the member-fails, fail-second and dotnet-replay cases catch a failed operation and carry on, so their runs
      // succeed with failed nodes.
      if (overlay.executionStatus === 'SUCCEEDED' && !file.includes('member-fails') && !file.includes('fail-second') && !file.includes('dotnet-replay')) {
        assert.ok(!statuses.includes('failed'), 'a succeeded run should have no failed nodes')
      }
    })
  }
})

describe('reconcile branches', () => {
  it('should mark the approval branch not run for a small order', () => {
    assert.equal(statusOf('ts-order-workflow.standard.json', 'manager-approval'), 'notRun')
    assert.equal(statusOf('ts-order-workflow.standard.json', 'fulfill-order'), 'succeeded')
  })

  it('should mark the steps after an early return not run', () => {
    assert.equal(statusOf('ts-order-workflow.rejected.json', 'manager-approval'), 'succeeded')
    assert.equal(statusOf('ts-order-workflow.rejected.json', 'fulfill-order'), 'notRun')
  })

  it('should take only the yes edge when the then-branch ran and rejoined', () => {
    const { graph, overlay } = overlayFor('ts-order-workflow.approved.json')
    const condition = graph.nodes.find((node) => node.kind === 'condition')
    assert.ok(condition)
    const yes = graph.edges.find((edge) => edge.from === condition.id && edge.label === 'yes')
    const no = graph.edges.find((edge) => edge.from === condition.id && edge.label === 'no')
    assert.ok(yes && no)
    assert.ok(overlay.takenEdges.includes(`${yes.from}->${yes.to}`))
    assert.ok(!overlay.takenEdges.includes(`${no.from}->${no.to}`))
  })

  it('should take both edges of a condition inside a loop that went both ways', () => {
    const { graph, overlay } = overlayFor('ts-order-batch-loop.standard.json')
    const condition = graph.nodes.find((node) => node.kind === 'condition')
    assert.ok(condition)
    const outgoing = graph.edges.filter((edge) => edge.from === condition.id)
    assert.equal(outgoing.length, 2)
    for (const edge of outgoing) assert.ok(overlay.takenEdges.includes(`${edge.from}->${edge.to}`), `${edge.label} should be taken`)
  })
})

describe('reconcile guard clauses', () => {
  // `returned` is null when the run never reached the guard.
  const cases: [string, string, boolean | null][] = [
    ['ts-order-workflow.rejected.json', '!approval.approved', true],
    ['ts-order-workflow.approved.json', '!approval.approved', false],
    ['java-order-processor-old.approved.json', '!approval.isApproved()', false],
    ['cs-order-processor-old.rejected.json', '!approval.Approved', true],
    ['cs-order-processor-old.standard.json', '!approval.Approved', null],
  ]
  for (const [file, label, returned] of cases) {
    it(`${file}: takes the yes edge to End only when the guard returned`, () => {
      const { graph, overlay } = overlayFor(file)
      const guard = graph.nodes.find((node) => node.kind === 'condition' && node.label === label)
      assert.ok(guard, `${label} should be drawn as a condition`)
      const key = (edge: { from: string; to: string }) => `${edge.from}->${edge.to}`
      const yes = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'yes')
      const no = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'no')
      assert.ok(yes && no)
      assert.equal(overlay.takenEdges.includes(key(yes)), returned === true, 'yes edge')
      assert.equal(overlay.takenEdges.includes(key(no)), returned === false, 'no edge')
    })
  }
})

describe('reconcile a guard after a parallel block', () => {
  // order-1006 in the blog post's sample: reserve-payment failed, so the handler threw at
  // `results.failureCount > 0` and never reached the next condition.
  const file = 'ts-order-parallel-guard.payment-declined.json'
  const key = (edge: { from: string; to: string }) => `${edge.from}->${edge.to}`

  it('should take the yes edge to End and not the no edge', () => {
    const { graph, overlay } = overlayFor(file)
    const guard = byLabel(graph, 'results.failureCount > 0')
    const yes = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'yes')
    const no = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'no')
    assert.ok(yes && no)
    assert.ok(overlay.takenEdges.includes(key(yes)), 'yes edge')
    assert.ok(!overlay.takenEdges.includes(key(no)), 'no edge')
  })

  it('should take no edge into or out of the condition the run never reached', () => {
    const { graph, overlay } = overlayFor(file)
    const skipped = byLabel(graph, 'event.total > 5000')
    const touching = graph.edges.filter((edge) => edge.from === skipped.id || edge.to === skipped.id)
    assert.ok(touching.length >= 3)
    for (const edge of touching) assert.ok(!overlay.takenEdges.includes(key(edge)), key(edge))
  })

  it('should take only the no edge when the run went on past the next condition', () => {
    // order-1001: The parallel succeeded, so the run went "no" to `event.total > 5000` and on to fulfill-order.
    const { graph, overlay } = overlayFor('ts-order-parallel-guard.standard.json')
    const guard = byLabel(graph, 'results.failureCount > 0')
    const yes = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'yes')
    const no = graph.edges.find((edge) => edge.from === guard.id && edge.label === 'no')
    assert.ok(yes && no)
    assert.ok(!overlay.takenEdges.includes(key(yes)), 'yes edge')
    assert.ok(overlay.takenEdges.includes(key(no)), 'no edge')
    const total = byLabel(graph, 'event.total > 5000')
    const small = graph.edges.find((edge) => edge.from === total.id && edge.label === 'no')
    assert.ok(small && overlay.takenEdges.includes(key(small)), 'total no edge')
    assert.equal(overlay.nodes[byLabel(graph, 'send-confirmation').id]?.status, 'succeeded')
  })

  it('should stop the path at a callback the run is still waiting on', () => {
    // order-1002: over 5000, so it waits for manager approval. Nothing after the callback has run.
    const { graph, overlay } = overlayFor('ts-order-parallel-guard.waiting-approval.json')
    const approval = byLabel(graph, 'manager-approval')
    assert.equal(overlay.nodes[approval.id]?.status, 'callback')
    const into = graph.edges.find((edge) => edge.to === approval.id)
    assert.ok(into && overlay.takenEdges.includes(key(into)), 'edge into the callback')
    const out = graph.edges.filter((edge) => edge.from === approval.id)
    assert.ok(out.length > 0)
    for (const edge of out) assert.ok(!overlay.takenEdges.includes(key(edge)), key(edge))
    const check = byLabel(graph, '!approval.approved')
    assert.ok(!overlay.takenEdges.some((edge) => edge.startsWith(`${check.id}->`)), 'edges out of !approval.approved')
  })

  it('should keep both edges when nothing after the condition could have run', () => {
    // Without operations past it, a condition leaves no evidence either way.
    const graph: WorkflowGraph = {
      name: 'guards',
      nodes: [
        { id: 'node_start', kind: 'start', label: 'Start' },
        { id: 'step_1', kind: 'step', label: 'validate-order' },
        { id: 'cond_2', kind: 'condition', label: 'a' },
        { id: 'cond_3', kind: 'condition', label: 'b' },
        { id: 'node_end', kind: 'end', label: 'End' },
      ],
      edges: [
        { from: 'node_start', to: 'step_1' },
        { from: 'step_1', to: 'cond_2' },
        { from: 'cond_2', to: 'node_end', label: 'yes' },
        { from: 'cond_2', to: 'cond_3', label: 'no' },
        { from: 'cond_3', to: 'node_end', label: 'yes' },
        { from: 'cond_3', to: 'node_end', label: 'no' },
      ],
    }
    const fixture = JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8')) as Fixture
    const events = fixture.events.filter((event) => event.Name === 'validate-order' || !event.Name)
    const overlay = reconcile(graph, foldHistory(events, fixture.execution))
    assert.ok(overlay.takenEdges.includes('cond_2->cond_3'))
  })
})

describe('reconcile combinators', () => {
  // batch-2: The same invokes one after another, with Promise.all, in a parallel, and with
  // context.promise.all and race. The members are siblings in the history. context.promise.*
  // records a context of its own, Promise.all records nothing.
  const file = 'ts-invoke-combinators.all-forms.json'

  it('should match every operation, with nothing left over', () => {
    const { graph, overlay } = overlayFor(file)
    assert.deepEqual(overlay.unmatched, [])
    for (const label of ['seq-email', 'all-email', 'all-sms', 'all-crm', 'par-sms', 'ctx-email', 'ctx-sms', 'race-email', 'race-crm']) {
      assert.equal(overlay.nodes[byLabel(graph, label).id]?.status, 'succeeded', label)
    }
  })

  it('should give a combinator with no operation the status of its members', () => {
    const { graph, overlay } = overlayFor(file)
    const node = byLabel(graph, 'Promise.all')
    assert.equal(node.noOperation, true)
    assert.equal(overlay.nodes[node.id]?.status, 'succeeded')
    assert.deepEqual(overlay.nodes[node.id]?.runIds, [])
  })

  it('should match context.promise.* to the context it records', () => {
    const { graph, overlay } = overlayFor(file)
    for (const label of ['notify-all', 'fastest-channel']) {
      const node = byLabel(graph, label)
      assert.equal(overlay.nodes[node.id]?.runIds.length, 1, label)
      assert.equal(overlay.nodes[node.id]?.status, 'succeeded', label)
    }
  })

  it('should take the edges into and out of each member', () => {
    const { graph, overlay } = overlayFor(file)
    for (const label of ['Promise.all', 'notify-all', 'fastest-channel']) {
      const node = byLabel(graph, label)
      assert.ok(node.branches && node.branches.length >= 2, label)
      for (const branch of node.branches) {
        const member = branch.nodes[0]
        assert.ok(overlay.takenEdges.includes(`${node.id}->${member.id}`), `${label} -> ${member.label}`)
        assert.ok(overlay.takenEdges.some((key) => key.startsWith(`${member.id}->`)), `${member.label} ->`)
      }
    }
  })
})

describe('reconcile AgentCore operations', () => {
  for (const file of ['ts-agentcore.standard.json', 'py-agentcore.standard.json']) {
    it(`${file}: matches the calls, the session jobs and the handler operations`, () => {
      const { graph, overlay } = overlayFor(file)
      for (const label of ['review', 'pipeline', 'build', 'test']) {
        const node = allLabelled(graph.nodes).find((candidate) => candidate.label === label)
        assert.ok(node, label)
        assert.equal(overlay.nodes[node.id]?.status, 'succeeded', label)
      }
      assert.deepEqual(overlay.unmatched, [], 'the extension internals should not be listed as missing from the source')
    })

    it(`${file}: takes every edge`, () => {
      const { graph, overlay } = overlayFor(file)
      const missing = graph.edges.filter((edge) => !overlay.takenEdges.includes(`${edge.from}->${edge.to}`))
      assert.deepEqual(missing, [])
    })
  }
})

describe('reconcile AI operations', () => {
  for (const [file, ranAsk] of [['ts-ai.standard.json', true], ['py-ai.standard.json', true], ['ts-ai.human.json', false], ['py-ai.human.json', false]] as const) {
    it(`${file}: matches decider and llm steps by name, and follows the early return`, () => {
      const { graph, overlay } = overlayFor(file)
      const step = (label: string) => graph.nodes.find((node) => node.kind === 'step' && node.label === label)
      assert.equal(overlay.nodes[step('decider.classify')!.id]?.status, 'succeeded')
      assert.equal(overlay.nodes[step('wants-human')!.id]?.status, 'succeeded')
      assert.equal(overlay.nodes[step('llm.ask')!.id]?.status, ranAsk ? 'succeeded' : 'notRun')
      assert.deepEqual(overlay.unmatched, [])
    })
  }
})

function allLabelled(nodes: WorkflowNode[]): WorkflowNode[] {
  return nodes.flatMap((node) => [node, ...allLabelled(node.children ?? [])])
}

describe('reconcile repeated operations', () => {
  it('should put every loop iteration on the same node', () => {
    const { graph, overlay } = overlayFor('py-order-batch-loop.standard.json')
    assert.equal(overlay.nodes[byLabel(graph, 'validate-order').id].runIds.length, 3)
    assert.equal(overlay.nodes[byLabel(graph, 'manager-approval').id].runIds.length, 1)
  })

  it('should match map items to the item branch through a dynamic name', () => {
    const { graph, overlay } = overlayFor('ts-order-workflow-config-old.standard.json')
    assert.equal(overlay.nodes[byLabel(graph, 'process-?').id].runIds.length, 2)
  })

  it('should count retried attempts and keep the failed status', () => {
    const { graph, overlay } = overlayFor('ts-step-retries.failed.json')
    const flaky = overlay.nodes[byLabel(graph, 'flaky-call').id]
    const broken = overlay.nodes[byLabel(graph, 'broken-call').id]
    assert.equal(flaky.status, 'succeeded')
    assert.ok(flaky.attempts >= 2, `flaky-call had ${flaky.attempts} attempts`)
    assert.equal(broken.status, 'failed')
    assert.equal(broken.attempts, 2)
  })
})

describe('reconcile containers', () => {
  it('should mark a FLAT child context and retry block as run when their steps ran', () => {
    assert.equal(statusOf('ts-order-workflow-config-old.standard.json', 'isolated-logic'), 'succeeded')
    assert.equal(statusOf('ts-order-workflow-config-old.standard.json', 'retry-fulfillment'), 'succeeded')
  })

  it('should match the operations of a Rust retry attempt to the retry block (DV-76)', () => {
    const { graph, overlay } = overlayFor('rs-order-workflow-config.standard.json')
    assert.equal(overlay.nodes[byLabel(graph, 'retry-payment').id].status, 'succeeded')
    // One block run, not one more for its attempt-1 context (DV-80).
    assert.equal(overlay.nodes[byLabel(graph, 'retry-payment').id].runIds.length, 1)
    assert.equal(overlay.nodes[byLabel(graph, 'charge-payment').id].status, 'succeeded')
    assert.equal(overlay.nodes[byLabel(graph, 'charge-payment').id].runIds.length, 1)
  })

  it('should match a C# parallel branch with no durable calls to its placeholder node', () => {
    assert.equal(statusOf('cs-order-workflow-old.standard.json', 'check-inventory'), 'succeeded')
  })

  it('should mark everything after a failed invoke as not run', () => {
    const { graph, overlay } = overlayFor('ts-order-workflow-config-old.invoke-failed.json')
    assert.equal(overlay.nodes[byLabel(graph, 'fulfillment-service').id].status, 'failed')
    assert.equal(overlay.nodes[byLabel(graph, 'send-confirmation').id].status, 'notRun')
  })
})

describe('reconcile drift', () => {
  it('should list operations the source does not have', () => {
    const fixture = JSON.parse(readFileSync(resolve(historiesDir, 'ts-order-workflow.standard.json'), 'utf-8')) as Fixture
    const graph = parseFile(sourceFor('order-parallel.ts'))
    const overlay = reconcile(graph, foldHistory(fixture.events, fixture.execution))
    const names = overlay.unmatched.map((run) => run.name)
    assert.ok(names.includes('review-results'), `unmatched: ${names.join(', ')}`)
    assert.ok(names.includes('fulfill-order'))
  })

  it('should leave nodes unmarked while the run is still going', () => {
    const fixture = JSON.parse(readFileSync(resolve(historiesDir, 'ts-order-workflow.approved.json'), 'utf-8')) as Fixture
    const running = fixture.events.filter((event) => (event.EventId ?? 0) <= 16)
    const graph = parseFile(sourceFor(fixture.example))
    const overlay = reconcile(graph, foldHistory(running))
    assert.equal(overlay.executionStatus, 'RUNNING')
    assert.equal(overlay.nodes[byLabel(graph, 'fulfill-order').id], undefined)
    assert.ok(!Object.values(overlay.nodes).some((node) => node.status === 'notRun'))
  })
})

describe('reconcile a try block (DV-38)', () => {
  const node = (id: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, kind: 'step', label: id, ...extra })
  const nodes: WorkflowNode[] = [
    node('start', { kind: 'start', label: 'Start' }),
    node('try', { kind: 'try', label: 'try', bodyCount: 2, catches: [{ label: 'CallbackError', count: 1 }, { label: 'error', count: 0, exits: true }] }),
    node('a'),
    node('b'),
    node('c'),
    node('after'),
    node('end', { kind: 'end', label: 'End' }),
  ]
  const graph: WorkflowGraph = { name: 'try', nodes, edges: [] }
  const step = (id: number, name: string, outcome: 'StepSucceeded' | 'StepFailed' | undefined): HistoryEvent[] => [
    { EventId: id * 2, EventType: 'StepStarted', Id: name, Name: name, SubType: 'Step' },
    ...(outcome ? [{ EventId: id * 2 + 1, EventType: outcome, Id: name, Name: name, SubType: 'Step' } as HistoryEvent] : []),
  ]
  const taken = (events: HistoryEvent[], status: string) => reconcile(graph, foldHistory(events, { Status: status } as ExecutionSummary)).takenEdges.sort()

  it('should take the block and not the error edges when nothing fails', () => {
    const events = [...step(1, 'a', 'StepSucceeded'), ...step(2, 'b', 'StepSucceeded'), ...step(3, 'after', 'StepSucceeded')]
    assert.deepEqual(taken(events, 'SUCCEEDED'), ['a->b', 'after->end', 'b->after', 'start->try', 'try->a'])
  })

  it('should take the error edge into the catch that ran, and not the way on from the operation that failed', () => {
    const events = [...step(1, 'a', 'StepSucceeded'), ...step(2, 'b', 'StepFailed'), ...step(3, 'c', 'StepSucceeded'), ...step(4, 'after', 'StepSucceeded')]
    assert.deepEqual(taken(events, 'SUCCEEDED'), ['a->b', 'after->end', 'c->after', 'start->try', 'try->a', 'try->c'])
  })

  it('should take the error edge of a catch with no durable work when an operation in the block failed', () => {
    const events = [...step(1, 'a', 'StepFailed')]
    assert.deepEqual(taken(events, 'FAILED'), ['start->try', 'try->a', 'try->end'])
  })

  it('should take no error edge while the block is still running', () => {
    const events = [...step(1, 'a', undefined)]
    assert.deepEqual(taken(events, 'RUNNING'), ['start->try', 'try->a'])
  })
})

describe('reconcile a combinator that fails inside a try (DV-38)', () => {
  const { graph, overlay } = overlayFor('ts-combinator-failures.member-fails.json')
  const taken = new Set(overlay.takenEdges)
  const key = (from: string, to: string) => `${byLabel(graph, from).id}->${byLabel(graph, to).id}`

  it('should take the error edge to the step after the try, not the way on from the combinator members', () => {
    const tryNode = graph.nodes.find((node) => node.kind === 'try') as WorkflowNode
    assert.ok(taken.has(`${tryNode.id}->${byLabel(graph, 'record-outcome').id}`))
    assert.equal(taken.has(key('reserve-stock', 'record-outcome')), false)
    assert.equal(taken.has(key('hold-payment', 'record-outcome')), false)
  })
})
