import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile } from '@durable-viz/core'
import { extractPayloads, overlayDetails } from './details.js'
import { foldHistory } from './fold.js'
import { reconcile } from './reconcile.js'
import type { ExecutionSummary, HistoryEvent } from './types.js'

const repoDir = resolve(import.meta.dirname, '..', '..', '..')
const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

function load(file: string): { events: HistoryEvent[]; execution: ExecutionSummary } {
  return JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8'))
}

describe('overlayDetails', () => {
  it('should list every run of a map item node with its own status', () => {
    const fixture = load('ts-order-workflow-config-old.standard.json')
    const graph = parseFile(resolve(repoDir, 'packages', 'core', 'test-fixtures', 'order-workflow-config-old.ts'))
    const tree = foldHistory(fixture.events, fixture.execution)
    const details = overlayDetails(graph, reconcile(graph, tree), tree)
    const item = Object.values(details).find((detail) => detail.label === 'process-?')
    assert.ok(item)
    assert.deepEqual(item.operations.map((op) => op.name), ['process-book', 'process-lamp'])
    assert.ok(item.sourceLine)
  })

  it('should keep the attempts of a retried step', () => {
    const fixture = load('ts-step-retries.failed.json')
    const graph = parseFile(resolve(repoDir, 'recording', 'extra', 'step-retries.ts'))
    const tree = foldHistory(fixture.events, fixture.execution)
    const details = overlayDetails(graph, reconcile(graph, tree), tree)
    const broken = Object.values(details).find((detail) => detail.label === 'broken-call')
    assert.equal(broken?.status, 'failed')
    assert.deepEqual(broken?.operations[0].attempts.map((attempt) => attempt.status), ['failed', 'failed'])
  })

  it('should key operations missing from the source like the renderer does', () => {
    const fixture = load('ts-order-workflow.standard.json')
    const graph = parseFile(resolve(repoDir, 'examples', 'order-parallel.ts'))
    const tree = foldHistory(fixture.events, fixture.execution)
    const details = overlayDetails(graph, reconcile(graph, tree), tree)
    assert.ok(Object.keys(details).some((id) => id.startsWith('unmatched_')))
  })
})

describe('overlayDetails for the execution', () => {
  it('should give Start, End and __execution the execution details', () => {
    const fixture = load('ts-step-retries.failed.json')
    const graph = parseFile(resolve(repoDir, 'recording', 'extra', 'step-retries.ts'))
    const tree = foldHistory(fixture.events, { ...fixture.execution, DurableConfig: { ExecutionTimeout: 3600, RetentionPeriodInDays: 7 }, TraceHeader: { XAmznTraceId: 'Root=1-abc' } })
    const details = overlayDetails(graph, reconcile(graph, tree), tree)
    const start = graph.nodes.find((node) => node.kind === 'start')
    assert.ok(start)
    for (const key of [start.id, '__execution']) {
      const execution = details[key].execution
      assert.equal(execution?.status, 'FAILED')
      assert.equal(execution?.executionTimeout, 3600)
      assert.equal(execution?.traceHeader, 'Root=1-abc')
      assert.match(execution?.invocationId ?? '', /^[0-9a-f-]{36}$/)
    }
    assert.equal(details[start.id].sourceLine, start.sourceLine)
  })
})

describe('extractPayloads', () => {
  it('should collect input, result and error payloads of the requested operations', () => {
    const events: HistoryEvent[] = [
      { EventId: 1, EventType: 'ChainedInvokeStarted', Id: 'a', ChainedInvokeStartedDetails: { FunctionName: 'f', Input: { Payload: '{"id":1}' } } as never },
      { EventId: 2, EventType: 'ChainedInvokeSucceeded', Id: 'a', ChainedInvokeSucceededDetails: { Result: { Payload: '{"ok":true}' } } },
      { EventId: 3, EventType: 'StepFailed', Id: 'b', StepFailedDetails: { Error: { Payload: { ErrorType: 'Boom', ErrorMessage: 'no', StackTrace: ['at x'] } }, RetryDetails: {} } },
      { EventId: 4, EventType: 'StepSucceeded', Id: 'c', StepSucceededDetails: { Result: { Payload: '1', Truncated: true } } as never },
    ]
    const payloads = extractPayloads(events, ['a', 'b'])
    assert.deepEqual(payloads.a, { input: '{"id":1}', result: '{"ok":true}', errors: [], truncated: false })
    assert.deepEqual(payloads.b.errors, [{ type: 'Boom', message: 'no', data: undefined, stackTrace: ['at x'] }])
    assert.equal(payloads.c, undefined)
    assert.equal(extractPayloads(events, ['c']).c.truncated, true)
  })

  it('should not call a history read without data truncated', () => {
    const payloads = extractPayloads([{ EventId: 1, EventType: 'StepSucceeded', Id: 'a', StepSucceededDetails: { Result: { Truncated: true } } as never }], ['a'])
    assert.deepEqual(payloads.a, { errors: [], truncated: false })
  })
})
