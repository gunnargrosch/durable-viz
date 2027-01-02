import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { foldHistory, walkRun } from './fold.js'
import type { ExecutionSummary, HistoryEvent, RunNode, RunTree } from './types.js'

const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

interface Fixture {
  example: string
  runtime: string
  case: string
  execution: ExecutionSummary
  events: HistoryEvent[]
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8')) as Fixture
}

function fold(file: string): RunTree {
  const fixture = loadFixture(file)
  return foldHistory(fixture.events, fixture.execution)
}

function find(tree: RunTree, name: string): RunNode {
  const node = walkRun(tree.root).find((candidate) => candidate.name === name)
  assert.ok(node, `no run node named ${name}`)
  return node
}

const fixtureFiles = readdirSync(historiesDir).filter((file) => file.endsWith('.json'))

describe('foldHistory on recorded histories', () => {
  it('should have recorded histories to test against', () => {
    assert.ok(fixtureFiles.length >= 10, `only ${fixtureFiles.length} fixtures`)
  })

  for (const file of fixtureFiles) {
    it(`should fold ${file} into a consistent tree`, () => {
      const fixture = loadFixture(file)
      const tree = foldHistory(fixture.events, fixture.execution)

      assert.equal(tree.status, fixture.execution.Status)
      assert.ok(tree.invocations >= 1, 'should count at least one invocation')
      assert.ok(tree.root.children.length > 0, 'should have operations under the root')

      const nodes = walkRun(tree.root)
      const operationIds = new Set(fixture.events
        .filter((event) => event.EventType !== 'InvocationCompleted' && !event.EventType?.startsWith('Execution'))
        .map((event) => event.Id))
      assert.equal(nodes.length, operationIds.size, 'should create one node per operation id')

      for (const node of nodes) {
        assert.ok(node.startedAt === undefined || !Number.isNaN(Date.parse(node.startedAt)))
        // A finished execution has nothing left running. It can have failed operations, when
        // the handler caught them (a combinator with a failing member, for one).
        if (tree.status !== 'RUNNING') {
          assert.ok(!['running', 'retrying', 'waiting', 'callback'].includes(node.status), `${node.kind} ${node.name ?? node.id} is ${node.status} in a ${tree.status} execution`)
        }
        if (tree.status === 'SUCCEEDED' && !file.includes('member-fails') && !file.includes('fail-second') && !file.includes('dotnet-replay')) {
          assert.equal(node.status, 'succeeded', `${node.kind} ${node.name ?? node.id} should have succeeded`)
        }
        if (node.kind === 'branch') assert.equal(walkRun(tree.root).find((n) => n.id === node.parentId)?.kind, 'parallel')
      }
    })
  }
})

describe('foldHistory node shapes', () => {
  it('should nest parallel branches and their invokes', () => {
    const tree = fold('ts-order-parallel.standard.json')
    const parallel = find(tree, 'run-checks')
    assert.equal(parallel.kind, 'parallel')
    assert.deepEqual(parallel.children.map((branch) => branch.name), ['check-inventory', 'reserve-payment', 'screen-fraud', 'quote-shipping'])
    assert.ok(parallel.children.every((branch) => branch.kind === 'branch'))
    const invoke = parallel.children[0].children[0]
    assert.equal(invoke.kind, 'invoke')
    assert.equal(invoke.target, 'InventoryFunction')
  })

  it('should fold a wait for callback into a container with its callback and submitter step', () => {
    const tree = fold('ts-order-workflow.approved.json')
    const approval = find(tree, 'manager-approval')
    assert.equal(approval.kind, 'waitForCallback')
    assert.deepEqual(approval.children.map((child) => child.kind), ['callback', 'step'])
    assert.match(approval.children[0].callbackId ?? '', /^callback-\d+$/)
  })

  it('should keep a loop body as one node per iteration', () => {
    const tree = fold('ts-order-batch-loop.standard.json')
    const names = tree.root.children.map((node) => node.name)
    assert.equal(names.filter((name) => name === 'validate-order').length, 3)
    assert.equal(names.filter((name) => name === 'manager-approval').length, 1)
    assert.equal(names.filter((name) => name === 'wait-for-settlement').length, 3)
    assert.ok(tree.root.children.filter((node) => node.kind === 'wait').every((node) => node.status === 'succeeded'))
  })

  it('should put FLAT map items directly under the map', () => {
    const tree = fold('ts-order-workflow-config-old.invoke-failed.json')
    const map = find(tree, 'batch-process')
    assert.equal(map.kind, 'map')
    assert.deepEqual(map.children.map((item) => [item.kind, item.name]), [['step', 'process-book'], ['step', 'process-lamp']])
  })

  it('should mark a failed invoke and keep the execution error', () => {
    const tree = fold('ts-order-workflow-config-old.invoke-failed.json')
    assert.equal(tree.status, 'FAILED')
    assert.equal(tree.root.status, 'failed')
    assert.match(tree.error?.message ?? '', /tenancy/)
    const invoke = find(tree, 'fulfillment-service')
    assert.equal(invoke.status, 'failed')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('should keep custom step sub types', () => {
    const tree = fold('ts-order-workflow.standard.json')
    const tree2 = fold('ts-order-workflow-config-old.invoke-failed.json')
    assert.equal(find(tree, 'validate-order').subType, 'Step')
    assert.equal(find(tree2, 'validate-order').subType, 'OrderValidation')
    assert.equal(find(tree2, 'validate-order').kind, 'step')
  })
})

describe('foldHistory edge cases', () => {
  it('should take the execution error from the history when the summary has none', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'ExecutionStarted', Id: 'e' },
      { EventId: 2, EventType: 'ExecutionFailed', Id: 'e', ExecutionFailedDetails: { Error: { Payload: { ErrorType: 'StepError', ErrorMessage: 'It broke' } } } },
    ], { Status: 'FAILED' })
    assert.deepEqual(tree.error, { type: 'StepError', message: 'It broke' })
  })

  it('should track step attempts and retries from the retry details', () => {
    const events: HistoryEvent[] = [
      { EventId: 1, EventType: 'ExecutionStarted', Id: 'exec', EventTimestamp: '2026-12-08T10:00:00Z' },
      { EventId: 2, EventType: 'StepStarted', Id: 'a', Name: 'charge', EventTimestamp: '2026-12-08T10:00:01Z' },
      { EventId: 3, EventType: 'StepFailed', Id: 'a', EventTimestamp: '2026-12-08T10:00:02Z', StepFailedDetails: { RetryDetails: { CurrentAttempt: 1, NextAttemptDelaySeconds: 4 } } },
      { EventId: 4, EventType: 'InvocationCompleted' },
      { EventId: 5, EventType: 'StepStarted', Id: 'a', Name: 'charge', EventTimestamp: '2026-12-08T10:00:06Z' },
    ]
    const tree = foldHistory(events)
    const step = tree.root.children[0]
    assert.equal(step.status, 'running')
    assert.equal(step.attempts.length, 2)
    assert.deepEqual(step.attempts[0], {
      attempt: 1, status: 'failed', startedAt: '2026-12-08T10:00:01.000Z', endedAt: '2026-12-08T10:00:02.000Z', nextAttemptDelaySeconds: 4,
    })
    assert.equal(tree.status, 'RUNNING')
    assert.equal(tree.invocations, 1)

    const retrying = foldHistory(events.slice(0, 3))
    assert.equal(retrying.root.children[0].status, 'retrying')
  })

  it('should read error details when the history includes execution data', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'StepStarted', Id: 'a', Name: 'charge' },
      { EventId: 2, EventType: 'StepFailed', Id: 'a', StepFailedDetails: { Error: { Payload: { ErrorType: 'CardDeclined', ErrorMessage: 'Declined' } }, RetryDetails: { CurrentAttempt: 1 } } },
    ])
    assert.equal(tree.root.children[0].status, 'failed')
    assert.deepEqual(tree.root.children[0].error, { type: 'CardDeclined', message: 'Declined' })
    assert.deepEqual(tree.root.children[0].attempts[0].error, { type: 'CardDeclined', message: 'Declined' })
  })

  it('should treat a context with a custom sub type that holds a callback as a wait for callback', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'ContextStarted', Id: 'c', Name: 'approval', SubType: 'ManagerApproval' },
      { EventId: 2, EventType: 'CallbackStarted', Id: 'cb', ParentId: 'c', SubType: 'Callback', CallbackStartedDetails: { CallbackId: 'x' } },
    ])
    const container = tree.root.children[0]
    assert.equal(container.kind, 'waitForCallback')
    assert.equal(container.subType, 'ManagerApproval')
    assert.equal(container.children[0].status, 'callback')
  })

  it('should show a wait for callback as waiting while its callback is open', () => {
    // order-1002 from the blog post's sample: over 5000, so it waits for manager approval.
    const fixture = loadFixture('ts-order-parallel-guard.waiting-approval.json')
    const tree = foldHistory(fixture.events, fixture.execution)
    assert.equal(tree.status, 'RUNNING')
    const approval = tree.root.children.find((child) => child.name === 'manager-approval')
    assert.equal(approval?.kind, 'waitForCallback')
    assert.equal(approval?.status, 'callback')
  })

  it('should keep a wait for callback running while its submitter runs', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'ContextStarted', Id: 'c', Name: 'approval', SubType: 'WaitForCallback' },
      { EventId: 2, EventType: 'CallbackStarted', Id: 'cb', ParentId: 'c', SubType: 'Callback', CallbackStartedDetails: { CallbackId: 'x' } },
      { EventId: 3, EventType: 'StepStarted', Id: 's', ParentId: 'c', Name: 'submitter', SubType: 'Step' },
    ])
    assert.equal(tree.root.children[0].status, 'running')
  })

  it('should skip event types it does not know', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'SomethingNew', Id: 'z' },
      { EventId: 2, EventType: 'WaitStarted', Id: 'w', Name: 'pause' },
      { EventId: 3, EventType: 'WaitCancelled', Id: 'w' },
    ])
    assert.equal(tree.root.children.length, 1)
    assert.equal(tree.root.children[0].status, 'cancelled')
  })

  it('should attach operations whose parent is missing to the root', () => {
    const tree = foldHistory([{ EventId: 1, EventType: 'StepStarted', Id: 'a', ParentId: 'gone' }])
    assert.equal(tree.root.children[0].id, 'a')
  })
})

describe('foldHistory marks operations left open in a finished run', () => {
  it('should mark a context that was still running when the execution failed as cancelled', () => {
    const tree = foldHistory([
      { EventId: 1, EventType: 'StepStarted', Id: 's', Name: 'charge', SubType: 'Step' },
      { EventId: 2, EventType: 'ContextStarted', Id: 'c', Name: 'inventory', SubType: 'RunInChildContext' },
      { EventId: 3, EventType: 'StepFailed', Id: 's', Name: 'charge', SubType: 'Step' },
    ], { Status: 'FAILED' })
    assert.deepEqual(tree.root.children.map((node) => [node.name, node.status]), [['charge', 'failed'], ['inventory', 'cancelled']])
  })

  it('should mark it stopped when the execution was stopped, and leave it running while the execution runs', () => {
    const events = [{ EventId: 1, EventType: 'ContextStarted', Id: 'c', Name: 'inventory', SubType: 'RunInChildContext' }]
    assert.equal(foldHistory(events, { Status: 'STOPPED' }).root.children[0].status, 'stopped')
    assert.equal(foldHistory(events, { Status: 'RUNNING' }).root.children[0].status, 'running')
  })
})
