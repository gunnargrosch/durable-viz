import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile, type RunOverlay, type WorkflowGraph, type WorkflowNode } from '@durable-viz/core'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import type { ExecutionSummary, HistoryEvent, RunKind, RunNode, RunTree } from './types.js'

const repoDir = resolve(import.meta.dirname, '..', '..', '..')
const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

interface Fixture {
  example: string
  case: string
  execution: ExecutionSummary
  events: HistoryEvent[]
}

function sourceFor(example: string): string {
  return example === 'step-retries.ts'
    ? resolve(repoDir, 'recording', 'extra', example)
    : resolve(repoDir, 'examples', example)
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
      if (overlay.executionStatus === 'SUCCEEDED') {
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
    ['java-order-processor.approved.json', '!approval.isApproved()', false],
    ['cs-order-processor.rejected.json', '!approval.Approved', true],
    ['cs-order-processor.standard.json', '!approval.Approved', null],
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

describe('reconcile AgentCore operations', () => {
  // The shape the AgentCore extension documents: one context per call, with its own
  // `<call>.session`, `.callback`, `.request` and `.stop` operations inside.
  let nextEvent = 1
  const run = (name: string, kind: RunKind, subType: string | undefined, children: RunNode[] = []): RunNode => ({
    id: `op-${nextEvent}`, name, kind, subType, status: 'succeeded', attempts: [], firstEventId: nextEvent++, children,
  })
  const internals = (call: string, names: string[]) => names.map((name) => run(`${call}.${name}`, name === 'callback' ? 'callback' : 'step', undefined))
  const tree: RunTree = {
    executionArn: 'arn:test', status: 'SUCCEEDED', invocations: 3, config: {},
    root: {
      id: 'arn:test', kind: 'execution', status: 'succeeded', attempts: [], firstEventId: 0,
      children: [
        run('review', 'context', 'Agentcore', internals('review', ['session', 'callback', 'request', 'stop'])),
        run('pipeline', 'context', 'AgentcoreSession', [
          ...internals('pipeline', ['session']),
          run('build', 'context', 'AgentcoreSessionJob', internals('build', ['callback', 'request'])),
          run('pause', 'wait', undefined),
          run('test', 'context', 'AgentcoreSessionJob', internals('test', ['callback', 'request'])),
          ...internals('pipeline', ['stop']),
        ]),
      ],
    },
  }

  it('matches calls, session jobs and the handler operations, and hides the internals', () => {
    const graph = parseFile(resolve(repoDir, 'examples', 'agentcore.ts'))
    const overlay = reconcile(graph, tree)
    const find = (label: string) => allLabelled(graph.nodes).find((node) => node.label === label)
    for (const label of ['review', 'pipeline', 'build', 'wait: pause', 'test']) {
      const node = find(label)
      assert.ok(node, label)
      assert.equal(overlay.nodes[node.id]?.status, 'succeeded', label)
    }
    assert.deepEqual(overlay.unmatched, [])
  })

  it('takes the edges between the AgentCore nodes', () => {
    const graph = parseFile(resolve(repoDir, 'examples', 'agentcore.ts'))
    const overlay = reconcile(graph, tree)
    const missing = graph.edges.filter((edge) => !overlay.takenEdges.includes(`${edge.from}->${edge.to}`))
    assert.deepEqual(missing, [])
  })
})

describe('reconcile AI operations', () => {
  it('matches decider and llm steps by name', () => {
    const step = (name: string, subType: string, id: number): RunNode => ({
      id: `op-${id}`, name, kind: 'step', subType, status: 'succeeded', attempts: [], firstEventId: id, children: [],
    })
    const tree: RunTree = {
      executionArn: 'arn:test', status: 'SUCCEEDED', invocations: 1, config: {},
      root: {
        id: 'arn:test', kind: 'execution', status: 'succeeded', attempts: [], firstEventId: 0,
        children: [step('decider.classify', 'DeciderClassify', 1), step('wants-human', 'DeciderCheck', 2), step('llm.ask', 'LlmAsk', 3)],
      },
    }
    const graph = parseFile(resolve(repoDir, 'examples', 'ai.ts'))
    const overlay = reconcile(graph, tree)
    const steps = graph.nodes.filter((node) => node.kind === 'step')
    assert.equal(steps.length, 3)
    for (const node of steps) assert.equal(overlay.nodes[node.id]?.status, 'succeeded', node.label)
    assert.deepEqual(overlay.unmatched, [])
  })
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
    const { graph, overlay } = overlayFor('ts-order-workflow-config.standard.json')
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
    assert.equal(statusOf('ts-order-workflow-config.standard.json', 'isolated-logic'), 'succeeded')
    assert.equal(statusOf('ts-order-workflow-config.standard.json', 'retry-fulfillment'), 'succeeded')
  })

  it('should match a C# parallel branch with no durable calls to its placeholder node', () => {
    assert.equal(statusOf('cs-order-workflow.standard.json', 'check-inventory'), 'succeeded')
  })

  it('should mark everything after a failed invoke as not run', () => {
    const { graph, overlay } = overlayFor('ts-order-workflow-config.invoke-failed.json')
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
