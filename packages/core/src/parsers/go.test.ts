import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { GoParser } from './go.js'
import { parseFile } from '../parser.js'
import type { WorkflowNode } from '../graph.js'

const parser = new GoParser()
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('GoParser', () => {
  it('parses the order_workflow example', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    assert.equal(graph.name, 'go_order_workflow_old')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names from the call arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const stepLabels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(stepLabels.includes('validate-order'))
    assert.equal(stepLabels.length, 1)
  })

  it('extracts parallel branch names', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare-shipment')
    assert.ok(parallel.branches)
    assert.equal(parallel.branches.length, 2)

    const branchNames = parallel.branches.map((b) => b.name)
    assert.ok(branchNames.includes('generate-label'))
    assert.ok(branchNames.includes('generate-tracking'))
    assert.deepEqual(parallel.branches.map((b) => b.nodes.map((n) => n.label)), [['label'], ['tracking']])
  })

  it('extracts the wait name and duration', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.ok(wait)
    assert.equal(wait.label, 'cooling-off')
    assert.equal(wait.timeout, '5*time.Second')
  })

  it('detects the condition wrapping the callback', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.equal(condition.condition, 'event.RequireApproval')
    assert.equal(condition.thenCount, 1)
  })

  it('does not treat error-handling if statements as conditions', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const conditions = graph.nodes.filter((n) => n.kind === 'condition')
    assert.equal(conditions.length, 1)
    assert.equal(conditions[0].condition, 'event.RequireApproval')
  })

  it('parses the order_workflow_config example', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    assert.equal(graph.name, 'go_order_workflow_config_old')

    const kinds = graph.nodes.map((n) => n.kind)
    for (const kind of ['step', 'invoke', 'map', 'runInChildContext', 'withRetry', 'waitForCondition', 'promiseAll', 'promiseAny', 'promiseRace', 'promiseAllSettled']) {
      assert.ok((kinds as string[]).includes(kind), `expected kind ${kind}`)
    }
  })

  it('extracts step retry strategy and semantics', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'charge-payment')
    assert.ok(step)
    assert.equal(step.retryStrategy, 'ExponentialBackoff')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('extracts invoke target and tenant id', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke' && n.label === 'notify-customer')
    assert.ok(invoke)
    assert.equal(invoke.target, 'notify-fn:$LATEST')
    assert.equal(invoke.tenantId, 'tenant-001')
  })

  it('extracts map concurrency, completion config, and inner branch nodes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map)
    assert.equal(map.label, 'reserve-inventory')
    assert.equal(map.maxConcurrency, 4)
    assert.equal(map.completionConfig, 'minSuccessful:1 toleratedFailures:2')
    assert.ok(map.branches?.length)
    assert.equal(map.branches[0].nodes[0].label, 'reserve-item')
  })

  it('extracts the flat child context', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.equal(child.label, 'settlement')
    assert.equal(child.nestingType, 'FLAT')
  })

  it('extracts the withRetry strategy', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry)
    assert.equal(retry.label, 'flaky-sync')
    assert.equal(retry.retryStrategy, 'MustLinearBackoff')
  })

  it('extracts custom subtypes from step and child options', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'charge-payment')
    assert.equal(step?.subType, 'ChargeCard')

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.equal(child?.subType, 'Settlement')
  })

  it('parses ParallelMixed with NewTypedBranch branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_parallel_mixed_old.go'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'load-order')
    assert.equal(parallel.maxConcurrency, 3)
    assert.deepEqual(parallel.branches?.map((b) => b.name), [
      'load-profile',
      'count-orders',
      'reserve-inventory',
    ])

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.equal(callback?.subType, 'ManagerApproval')
  })

  it('includes source lines on Start and End', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')
    assert.equal(end!.sourceLine, 88, 'End should land on the start of the final return, not a closing delimiter')
  })

  it('attaches operations inside child contexts', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['close-ledger'])
  })

  it('maps concurrency combinators to promise kinds', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    const labelFor = (kind: string) => graph.nodes.find((n) => n.kind === kind)?.label
    assert.equal(labelFor('promiseAll'), 'await-all')
    assert.equal(labelFor('promiseAny'), 'await-any')
    assert.equal(labelFor('promiseRace'), 'await-race')
    assert.equal(labelFor('promiseAllSettled'), 'await-settled')
  })

  it('does not duplicate nested durable calls as top-level nodes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))

    // The map callback and the child context each contain one inner step; they
    // must belong to the map branch / be skipped, not appear at top level.
    const topLevelStepLabels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(!topLevelStepLabels.includes('reserve-item'))
    assert.ok(!topLevelStepLabels.includes('close-ledger'))
  })

  it('follows same-file helper functions that accept a durable Context', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_helpers.go'))

    const stepLabels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(stepLabels.includes('validate'))
    assert.ok(stepLabels.includes('dynamic-step'))
  })

  it('resolves a local string constant as a step name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_helpers.go'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'dynamic-step')
    assert.ok(step)
  })

  it('parses an inline function passed to durable.Wrap', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_inline.go'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.ok(step)
    assert.equal(step.label, 'inline-step')
  })

  it('parses CreateCallback, Go, Join, and Select', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_misc.go'))

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('createCallback'))
    // The Go future is a member of the Join, so it appears in the Join's branch and not in the sequence.
    assert.ok(!kinds.includes('runInChildContext'))
    assert.ok(kinds.includes('promiseAll'))
    assert.ok(kinds.includes('promiseRace'))

    const createCb = graph.nodes.find((n) => n.kind === 'createCallback')
    assert.equal(createCb?.label, 'external-callback')
    const join = graph.nodes.find((n) => n.kind === 'promiseAll')
    const go_ = join?.branches?.[0].nodes[0]
    assert.equal(go_?.kind, 'runInChildContext')
    assert.equal(go_?.label, 'background')
  })

  it('ignores durable-looking text in comments, strings, and runes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_formatting.go'))

    const labels = graph.nodes.map((n) => n.label)
    assert.ok(!labels.includes('commented-out'), 'line comment must be ignored')
    assert.ok(!labels.includes('in-a-block-comment'), 'block comment must be ignored')
    assert.ok(!labels.includes('in-a-string'), 'string literal must be ignored')
  })

  it('handles nested generic type arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_formatting.go'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke)
    assert.equal(invoke.label, 'nested-generics')
    assert.equal(invoke.target, 'target-fn:$LATEST')
  })

  it('keeps a brace inside a condition string literal', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_formatting.go'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.equal(condition.condition, 'event.Note != "}"')

    const guarded = graph.nodes.find((n) => n.kind === 'step' && n.label === 'guarded')
    assert.ok(guarded, 'the step inside the condition should be detected')
  })

  it('throws when there is no durable entry point', () => {
    assert.throws(() => parser.parseFile(resolve(fixturesDir, 'go_no_entry.go')), /No durable\.Start\(\) entry point/)
  })

  it('is selected by parseFile for .go files', () => {
    const graph = parseFile(resolve(fixturesDir, 'go_order_workflow_old.go'))
    assert.equal(graph.name, 'go_order_workflow_old')
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_loops.go'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for each loop that wraps durable calls', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), [
        '_, order := range event.Orders',
        'attempt := 0; attempt < 3; attempt++',
        'range 2',
        '_, region := range []string{"us", "eu"}',
        '',
      ])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('ignored')))
    })

    it('should include a nested condition and its branch in the body count', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order == "vip"', 'vip-perk', 'charge'])
    })

    it('should detect literal iteration counts', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[2].iterations, 2)
      assert.equal(loops[0].iterations, undefined)
    })

    it('should use the trailing brace so composite literals in the header do not cut it short', () => {
      const regionLoop = loops[3]
      const index = graph.nodes.indexOf(regionLoop)

      assert.equal(regionLoop.bodyCount, 1)
      assert.equal(graph.nodes[index + 1].label, 'per-region')
    })

    it('should label a bare for loop as a plain loop', () => {
      assert.equal(loops[4].label, 'loop')
    })

    it('should keep steps after the loops in order', () => {
      const labels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
      assert.equal(labels[labels.length - 1], 'finish')
    })

    it('should connect each loop with a back-edge and a done edge', () => {
      for (const loop of loops) {
        assert.ok(graph.edges.some((e) => e.to === loop.id && e.style === 'back'))
        assert.equal(graph.edges.filter((e) => e.from === loop.id && e.label === 'done').length, 1)
      }
    })

    it('should report the source line of the loop and of the steps inside it', () => {
      const orderLoop = loops[0]
      const validate = graph.nodes.find((n) => n.label === 'validate')!

      const perk = graph.nodes.find((n) => n.label === 'vip-perk')!
      const charge = graph.nodes.find((n) => n.label === 'charge')!

      assert.equal(orderLoop.sourceLine, 18)
      assert.equal(validate.sourceLine, 19)
      assert.equal(perk.sourceLine, 23)
      assert.equal(charge.sourceLine, 27)
    })
  })

  it('should not skip the statement that directly follows an if block', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_if_then_step.go'))

    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'event == "vip"', 'vip-perk', 'charge', 'End'])
  })
})

/** Edges as "from -> to [label]" strings, using node labels (branch nodes included). */
function edgeLines(graph: ReturnType<GoParser['parseFile']>): string[] {
  const labels = new Map<string, string>()
  const collect = (list: typeof graph.nodes): void => {
    for (const node of list) {
      labels.set(node.id, node.label)
      for (const branch of node.branches ?? []) collect(branch.nodes)
    }
  }
  collect(graph.nodes)
  return graph.edges.map((edge) => {
    const suffix = edge.label ? ` [${edge.label}]` : ''
    return `${labels.get(edge.from)} -> ${labels.get(edge.to)}${suffix}`
  })
}

describe('GoParser parallel and map branches', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'go_named_branches.go'))
  const sourceLines = readFileSync(resolve(fixturesDir, 'go_named_branches.go'), 'utf-8').split('\n')
  const parallel = graph.nodes.find((n) => n.kind === 'parallel')

  it('labels the parallel node from its own name argument', () => {
    assert.equal(parallel?.label, 'run-checks')
    assert.equal(graph.nodes.find((n) => n.kind === 'map')?.label, 'score-items')
  })

  it('resolves branches given by function name to their steps in sequence', () => {
    assert.ok(parallel?.branches)
    assert.deepEqual(parallel.branches.map((b) => b.name), ['reserve', 'price', 'audit', 'missing', 'inline'])
    assert.deepEqual(parallel.branches[0].nodes.map((n) => n.label), ['hold-stock', 'confirm-stock'])
    assert.deepEqual(parallel.branches[1].nodes.map((n) => n.label), ['quote-price'])
  })

  it('resolves a function-valued factory to the closure it returns', () => {
    assert.deepEqual(parallel?.branches?.[2].nodes.map((n) => n.label), ['audit-?'])
  })

  it('shows the steps of an inline closure branch with their source line', () => {
    const inline = parallel?.branches?.[4]
    assert.equal(inline?.name, 'inline')
    assert.deepEqual(inline?.nodes.map((n) => n.label), ['inline-step'])
    assert.ok(sourceLines[(inline?.nodes[0].sourceLine ?? 1) - 1].includes('durable.Step(branch, "inline-step"'))
  })

  it('does not repeat branch or map steps at the top level', () => {
    const top = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['load-cart', 'finish'])
  })

  it('gives branch nodes real source lines', () => {
    for (const branch of parallel?.branches ?? []) {
      for (const node of branch.nodes) {
        assert.ok(node.sourceLine, `${branch.name}/${node.label} should have a source line`)
      }
    }
    const lineOf = (label: string) => sourceLines[(parallel?.branches?.flatMap((b) => b.nodes).find((n) => n.label === label)?.sourceLine ?? 1) - 1]
    assert.ok(lineOf('hold-stock').includes('durable.Step(branch, "hold-stock"'))
    assert.ok(lineOf('confirm-stock').includes('durable.Step(branch, "confirm-stock"'))
    assert.ok(lineOf('quote-price').includes('durable.Step(branch, "quote-price"'))
  })

  it('uses the definition line for a branch whose function is not in the file', () => {
    const missing = parallel?.branches?.find((b) => b.name === 'missing')
    assert.equal(missing?.nodes.length, 1)
    assert.ok(sourceLines[(missing?.nodes[0].sourceLine ?? 1) - 1].includes('externalBranch'))
  })

  it('chains steps inside a branch and joins every branch at the next node', () => {
    const edges = edgeLines(graph)
    assert.ok(edges.includes('hold-stock -> confirm-stock'))
    assert.ok(edges.includes('confirm-stock -> score-items'))
    assert.ok(edges.includes('quote-price -> score-items'))
  })

  it('resolves a map callback given by function name', () => {
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.deepEqual(map?.branches?.[0].nodes.map((n) => n.label), ['score-item'])
    assert.ok(sourceLines[(map?.branches?.[0].nodes[0].sourceLine ?? 1) - 1].includes('"score-item"'))
  })

  it('ignores brackets in comments next to the branch list', () => {
    assert.equal(parallel?.branches?.length, 5)
  })

  it('gives ParallelMixed branches a source line and no duplicated top-level steps', () => {
    const mixed = parser.parseFile(resolve(fixturesDir, 'go_order_parallel_mixed_old.go'))
    const node = mixed.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(node?.branches?.map((b) => b.name), ['load-profile', 'count-orders', 'reserve-inventory'])
    assert.ok(node?.branches?.every((b) => b.nodes.every((n) => n.sourceLine)))
    assert.deepEqual(node?.branches?.map((b) => b.nodes.map((n) => n.label)), [
      ['load-profile'],
      ['count-orders'],
      ['inventory-delay', 'reserve-inventory'],
    ])
    assert.deepEqual(mixed.nodes.filter((n) => n.kind === 'step' || n.kind === 'wait'), [])
  })

  it('puts the End node at the start of the final return statement', () => {
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(sourceLines[(end?.sourceLine ?? 1) - 1].trim().startsWith('return CheckResult{'))
  })
})

describe('GoParser if / else if / else chains', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'go_else_chain.go'))
  const sourceLines = readFileSync(resolve(fixturesDir, 'go_else_chain.go'), 'utf-8').split('\n')
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'chargeErr != nil',
      'event.Vip',
      'event.Amount > 100',
      'not (event.Region == "eu")',
      'event.Priority',
      'event.Amount > 500',
    ])
  })

  it('keeps the error-return condition exiting to End when it has an else branch', () => {
    const condition = graph.nodes.find((n) => n.label === 'chargeErr != nil')
    assert.equal(condition?.thenReturns, true)
    assert.equal(condition?.thenSkip, undefined)
    assert.ok(edges.includes('chargeErr != nil -> refund [yes]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('chargeErr != nil -> receipt [no]'))
    assert.ok(edges.includes('receipt -> event.Vip'))
  })

  it('lets each if / else if body skip the later clauses and rejoin at the next node', () => {
    assert.ok(edges.includes('event.Vip -> vip-perk [yes]'))
    assert.ok(edges.includes('event.Vip -> event.Amount > 100 [no]'))
    assert.ok(edges.includes('event.Amount > 100 -> discount [yes]'))
    assert.ok(edges.includes('event.Amount > 100 -> standard [no]'))
    for (const step of ['vip-perk', 'discount', 'standard']) {
      assert.ok(edges.includes(`${step} -> not (event.Region == "eu")`), step)
    }
  })

  it('wraps an else in a negated condition when only the else has durable calls', () => {
    assert.ok(edges.includes('not (event.Region == "eu") -> export-check [yes]'))
    assert.ok(edges.includes('not (event.Region == "eu") -> event.Priority [no]'))
    assert.ok(edges.includes('export-check -> event.Priority'))
  })

  it('rejoins a nested chain after the enclosing chain', () => {
    assert.ok(edges.includes('event.Priority -> event.Amount > 500 [yes]'))
    assert.ok(edges.includes('event.Priority -> queue [no]'))
    assert.ok(edges.includes('escalate -> finish'))
    assert.ok(edges.includes('fast-lane -> finish'))
    assert.ok(edges.includes('queue -> finish'))
  })

  it('does not repeat clause bodies as top-level steps', () => {
    const steps = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.equal(new Set(steps).size, steps.length)
  })

  it('points conditions at their header line and End at the final return', () => {
    const condition = graph.nodes.find((n) => n.label === 'event.Amount > 100')
    assert.ok(sourceLines[(condition?.sourceLine ?? 1) - 1].includes('else if event.Amount > 100'))
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(sourceLines[(end?.sourceLine ?? 1) - 1].trim().startsWith('return RouteResult{'))
  })
})

describe('step semantics names', () => {
  it('shows old and new SDK names the same way and hides the default', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_step_semantics.go'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics]),
      [['most-old', 'AtMostOncePerRetry'], ['most-new', 'AtMostOncePerRetry'], ['async', 'AtLeastOnceAsync'], ['least', undefined]],
    )
  })
})

describe('handler defaults, entry points and pauses', () => {
  const steps = (file: string) => parser.parseFile(resolve(fixturesDir, file))

  it('reads default options from a slice passed as options...', () => {
    const graph = steps('go_default_options.go')
    const byLabel = (label: string) => {
      const find = (nodes: typeof graph.nodes): (typeof graph.nodes)[number] | undefined => {
        for (const n of nodes) {
          if (n.label === label) return n
          const inner = find([...(n.children ?? []), ...(n.branches ?? []).flatMap((b) => b.nodes)])
          if (inner) return inner
        }
        return undefined
      }
      return find(graph.nodes)
    }
    assert.equal(byLabel('plain')?.stepSemantics, 'AtLeastOnceAsync')
    assert.equal(byLabel('plain')?.retryStrategy, 'ExponentialBackoff')
    assert.equal(byLabel('pinned')?.stepSemantics, undefined)
    assert.equal(byLabel('pinned')?.retryStrategy, 'ExponentialBackoff')
    assert.equal(byLabel('own-retry')?.stepSemantics, 'AtLeastOnceAsync')
    assert.equal(byLabel('own-retry')?.retryStrategy, 'NoRetry')
    assert.equal(byLabel('inner')?.stepSemantics, 'AtLeastOnceAsync')
    assert.equal(byLabel('inner')?.retryStrategy, 'ExponentialBackoff')
    assert.equal(byLabel('pause')?.stepSemantics, undefined)
    assert.ok(graph.nodes.every((n) => !('semanticsExplicit' in n)))
  })

  it('reads default options written inline in Start', () => {
    const step = steps('go_inline_default_options.go').nodes.find((n) => n.kind === 'step')
    assert.equal(step?.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(step?.retryStrategy, 'RetryConfig(maxAttempts:4)')
  })

  it('finds durable.Wrap inside lambda.Start(newEntryPoint(...))', () => {
    const graph = steps('go_custom_entry_point.go')
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['confirm'])
  })

  it('labels a nested MustNewRetryStrategy retry and marks PauseEvery as pausing', () => {
    const step = steps('go_step_pause_every.go').nodes.find((n) => n.kind === 'step')
    assert.equal(step?.label, 'flaky-operation')
    assert.equal(step?.retryStrategy, 'RetryConfig(maxAttempts:5)')
    assert.equal(step?.pauses, true)
  })

  it('marks a step with WithOnPause as pausing', () => {
    const step = steps('go_step_on_pause_sqs.go').nodes.find((n) => n.kind === 'step')
    assert.equal(step?.pauses, true)
  })

  it('marks a waitForCallback with WithSubmitterOnPause as pausing', () => {
    const node = steps('go_submitter_on_pause.go').nodes.find((n) => n.kind === 'waitForCallback')
    assert.equal(node?.pauses, true)
  })

  it('does not mark a step without a pause option', () => {
    const step = steps('go_default_options.go').nodes.find((n) => n.label === 'plain')
    assert.equal(step?.pauses, undefined)
  })
})

describe('GoParser handler defaults and unreadable options', () => {
  it('keeps a default off a step whose options are passed as a slice', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_default_options_opaque.go'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['plain', 'AtMostOncePerRetry', 'ExponentialBackoff'],
        ['spread-options', undefined, undefined],
      ],
    )
    assert.ok(!JSON.stringify(graph).includes('Explicit'))
  })
})

describe('GoParser combinators', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'combinators.go'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)
  const memberLabels = (label: string) => byLabel(label)?.branches?.map((b) => b.nodes.map((n) => n.label).join(','))
  const sequence = graph.nodes.map((n) => n.label)

  it('maps each combinator to its kind', () => {
    assert.equal(byLabel('pre-checks')?.kind, 'promiseAll')
    assert.equal(byLabel('settle-payment')?.kind, 'promiseAll')
    assert.equal(byLabel('paperwork')?.kind, 'promiseAllSettled')
    assert.equal(byLabel('first-notification')?.kind, 'promiseAny')
    assert.equal(byLabel('carrier-timeout')?.kind, 'promiseRace')
    assert.equal(byLabel('shipping-quote')?.kind, 'promiseRace')
  })

  it('uses the name argument as the label and does not set noOperation', () => {
    for (const label of ['pre-checks', 'settle-payment', 'paperwork', 'first-notification', 'carrier-timeout', 'shipping-quote']) {
      assert.equal(byLabel(label)?.noOperation, undefined)
      assert.equal(byLabel(label)?.completionConfig, undefined)
    }
  })

  it('builds one branch per member written in variables, in argument order', () => {
    assert.deepEqual(memberLabels('pre-checks'), ['check-inventory', 'fraud-screen'])
    assert.deepEqual(byLabel('pre-checks')?.branches?.map((b) => [b.name, b.dynamic]), [
      ['check-inventory', false],
      ['fraud-screen', false],
    ])
    assert.deepEqual(memberLabels('paperwork'), ['print-label', 'create-invoice'])
  })

  it('accepts `var x = ...` members and a Join over mixed futures', () => {
    assert.deepEqual(memberLabels('settle-payment'), ['charge-card', 'reserve-stock'])
  })

  it('keeps the member node as the parser builds it today', () => {
    const invoice = byLabel('paperwork')?.branches?.[1].nodes[0]
    assert.equal(invoice?.kind, 'invoke')
    assert.equal(invoice?.target, 'invoiceFnArn')
    assert.equal(invoice?.sourceLine, 46)
  })

  it('keeps the children of a Go member', () => {
    const go = byLabel('settle-payment')?.branches?.[1].nodes[0]
    assert.equal(go?.kind, 'runInChildContext')
    assert.deepEqual(go?.children?.map((c) => c.label), ['reserve-items'])
  })

  it('builds branches from members written inline in the call', () => {
    assert.deepEqual(memberLabels('carrier-timeout'), ['carrier-wait-short', 'carrier-wait-long'])
    assert.deepEqual(byLabel('carrier-timeout')?.branches?.map((b) => b.nodes[0].kind), ['wait', 'wait'])
  })

  it('builds branches from members written inline in a slice variable', () => {
    assert.deepEqual(memberLabels('first-notification'), ['notify-email', 'notify-sms'])
  })

  it('removes members from the main sequence', () => {
    for (const label of [
      'check-inventory', 'fraud-screen', 'charge-card', 'reserve-stock', 'print-label', 'create-invoice',
      'notify-email', 'notify-sms', 'carrier-wait-short', 'carrier-wait-long', 'compute-tax',
    ]) {
      assert.ok(!graph.nodes.some((n) => n.label === label), `${label} should be only in a branch`)
    }
  })

  it('keeps the order of nodes between a member and its combinator', () => {
    assert.ok(sequence.indexOf('reserve-dock') > sequence.indexOf('settle-payment'))
    assert.ok(sequence.indexOf('reserve-dock') < sequence.indexOf('paperwork'))
  })

  it('places the combinator at its call line', () => {
    assert.equal(byLabel('pre-checks')?.sourceLine, 22)
  })

  it('maps Select to a race with one branch per Branch literal', () => {
    const select = byLabel('shipping-quote')
    assert.deepEqual(select?.branches?.map((b) => b.name), ['primary', 'fallback'])
    assert.deepEqual(memberLabels('shipping-quote'), ['primary-quote', 'fallback-quote'])
  })

  it('draws a slice built in a loop as one dynamic member, with no loop of its own (DV-58)', () => {
    assert.equal(byLabel('audit-all')?.kind, 'promiseAll')
    assert.deepEqual(
      byLabel('audit-all')?.branches?.map((b) => ({ name: b.name, dynamic: b.dynamic, nodes: b.nodes.map((n) => n.label) })),
      [{ name: 'audit-item', dynamic: true, nodes: ['audit-item'] }],
    )
    assert.equal(graph.nodes.some((n) => n.kind === 'loop'), false)
    assert.equal(sequence.filter((label) => label === 'audit-item').length, 0)
  })

  it('resolves what it can and leaves a future from a helper out', () => {
    assert.deepEqual(memberLabels('totals'), ['compute-tax'])
  })

  it('connects the combinator to each branch and every branch to what follows', () => {
    const all = byLabel('pre-checks')!
    const next = byLabel('settle-payment')!
    const members = all.branches!.map((b) => b.nodes[0].id)
    for (const id of members) {
      assert.ok(graph.edges.some((e) => e.from === all.id && e.to === id))
      assert.ok(graph.edges.some((e) => e.from === id && e.to === next.id))
    }
  })
})

describe('GoParser futures reused by several combinators', () => {
  it('draws the futures in the first combinator and the later ones as plain nodes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))
    const all = graph.nodes.find((node) => node.label === 'await-all')
    assert.deepEqual(all?.branches?.map((branch) => branch.name), ['charge-async', 'notify-async'])
    for (const label of ['await-any', 'await-race', 'await-settled']) {
      assert.equal(graph.nodes.find((node) => node.label === label)?.branches, undefined, label)
    }
    const ids = new Set<string>()
    const visit = (list: WorkflowNode[]) => list.forEach((node) => {
      assert.ok(!ids.has(node.id), `duplicate node ${node.id}`)
      ids.add(node.id)
      visit(node.children ?? [])
      node.branches?.forEach((branch) => visit(branch.nodes))
    })
    visit(graph.nodes)
  })
})

/** Parse a fixture that holds several handlers, with `durable.Start` pointing at `entry`. */
function parseEntry(fixture: string, entry: string) {
  const source = readFileSync(resolve(fixturesDir, fixture), 'utf-8').replace(/durable\.Start\(\w+\)/, `durable.Start(${entry})`)
  const dir = mkdtempSync(resolve(tmpdir(), 'dv-go-'))
  const file = resolve(dir, fixture)
  writeFileSync(file, source)
  return parser.parseFile(file)
}

describe('GoParser combinator members started in an enclosing block', () => {
  const hasEdge = (graph: ReturnType<typeof parseEntry>, from: WorkflowNode, to: WorkflowNode, label?: string) =>
    graph.edges.some((e) => e.from === from.id && e.to === to.id && (label === undefined || e.label === label))
  const find = (graph: ReturnType<typeof parseEntry>, label: string) => graph.nodes.find((n) => n.label === label)!
  const branchLabels = (node: WorkflowNode) => node.branches?.map((b) => b.name)
  const topLevel = (graph: ReturnType<typeof parseEntry>) => graph.nodes.map((n) => n.label)

  it('draws outer futures in an `if _, err := durable.All(...)` initializer form', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'handler')
    const all = find(graph, 'both')
    assert.deepEqual(branchLabels(all), ['charge', 'notify'])
    assert.deepEqual(topLevel(graph), ['Start', 'both', 'compensate', 'End'])
    const compensate = find(graph, 'compensate')
    assert.ok(hasEdge(graph, find(graph, 'Start'), all))
    assert.ok(hasEdge(graph, all, all.branches![0].nodes[0]))
    assert.ok(hasEdge(graph, all.branches![1].nodes[0], compensate))
    assert.ok(hasEdge(graph, compensate, find(graph, 'End')))
  })

  it('moves outer futures into a combinator inside an if block and keeps the condition edges', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'conditional')
    const all = find(graph, 'fast-both')
    const cond = graph.nodes.find((n) => n.kind === 'condition')!
    const finish = find(graph, 'finish')
    assert.deepEqual(branchLabels(all), ['reserve', 'audit'])
    assert.equal(cond.thenCount, 1)
    assert.deepEqual(topLevel(graph), ['Start', cond.label, 'fast-both', 'finish', 'End'])
    assert.ok(hasEdge(graph, find(graph, 'Start'), cond))
    assert.ok(hasEdge(graph, cond, all, '  yes  '.replace(/ /g, '\u00a0')) || hasEdge(graph, cond, all))
    assert.ok(hasEdge(graph, cond, finish))
    for (const branch of all.branches!) assert.ok(hasEdge(graph, branch.nodes[0], finish))
  })

  it('resolves a shadowed variable to the nearest declaration', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'shadowed')
    const all = find(graph, 'shadow-all')
    assert.deepEqual(branchLabels(all), ['inner-a', 'outer-b'])
    assert.deepEqual(topLevel(graph).filter((l) => l === 'outer-a' || l === 'inner-a' || l === 'outer-b'), ['outer-a'])
    const cond = graph.nodes.find((n) => n.kind === 'condition')!
    assert.equal(cond.thenCount, 1)
    assert.ok(hasEdge(graph, find(graph, 'outer-a'), cond))
    assert.ok(hasEdge(graph, cond, find(graph, 'End')))
  })

  it('leaves a member started in a loop unresolved when combined after the loop', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'loopStarted')
    assert.equal(find(graph, 'after-loop').branches, undefined)
    assert.ok(graph.nodes.includes(find(graph, 'in-loop')))
    assert.equal(graph.nodes.find((n) => n.kind === 'loop')?.bodyCount, 1)
  })

  it('combines an outer member with one started in place', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'mixed')
    const all = find(graph, 'mixed-all')
    assert.deepEqual(branchLabels(all), ['outer-member', 'inline-member'])
    assert.deepEqual(topLevel(graph).filter((l) => l.endsWith('member')), [])
    const cond = graph.nodes.find((n) => n.kind === 'condition')!
    assert.equal(cond.thenCount, 1)
    assert.ok(hasEdge(graph, cond, find(graph, 'End')))
    for (const branch of all.branches!) assert.ok(hasEdge(graph, branch.nodes[0], find(graph, 'End')))
  })

  it('resolves outer futures combined in a switch case', () => {
    const graph = parseEntry('go_combinator_blocks.go', 'switched')
    const all = find(graph, 'switch-all')
    assert.deepEqual(branchLabels(all), ['s1', 's2'])
    assert.deepEqual(topLevel(graph).filter((l) => l === 's1' || l === 's2'), [])
  })
})

describe('GoParser handler parameters that contain braces', () => {
  for (const [entry, step] of [
    ['emptyStruct', 'a'],
    ['mapOfStruct', 'b'],
    ['emptyInterface', 'c'],
    ['inlineStruct', 'd'],
  ]) {
    it(`finds the operations of ${entry}`, () => {
      const graph = parseEntry('go_brace_params.go', entry)
      assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', step, 'End'])
    })
  }

  it('finds the body of an inline handler with a struct{} parameter', () => {
    const file = resolve(mkdtempSync(resolve(tmpdir(), 'dv-go-')), 'inline.go')
    writeFileSync(file, `package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func main() {
	durable.Start(func(ctx durable.Context, _ struct{}) (any, error) {
		_, _ = durable.Step(ctx, "only", func(sc durable.StepContext) (int, error) { return 1, nil })
		return nil, nil
	})
}
`)
    assert.deepEqual(parser.parseFile(file).nodes.map((n) => n.label), ['Start', 'only', 'End'])
  })
})

describe('GoParser conditions that are not the workflow\'s (DV-22)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'go_step_checks.go'))

  it('draws no condition for an if inside a step, a retry strategy, a wait strategy or a condition check', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'validate-order', 'charge', 'audit', 'poll-status', 'status == "failed"', 'ship', 'End',
    ])
  })

  it('keeps the workflow\'s own condition', () => {
    assert.deepEqual(edgeLines(graph), [
      'Start -> validate-order',
      'validate-order -> charge',
      'charge -> audit',
      'audit -> poll-status',
      'poll-status -> status == "failed"',
      'status == "failed" -> End [yes]',
      'status == "failed" -> ship [no]',
      'ship -> End',
    ])
  })
})

describe('GoParser continue and break in a loop (DV-23)', () => {
  it('draws a guard that continues as skipping the rest of the body', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_loop_skip.go'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'loop: _, record := range batch.Records', 'validate', 'validation.Skip', 'enrich', 'notify',
      'loop: i := 0; i < batch.Pages; i++', 'fetch-page', 'page.IsLast', 'store-page', 'End',
    ])
    assert.ok(edges.includes('validation.Skip -> loop: _, record := range batch.Records [yes]'), edges.join('\n'))
    assert.ok(edges.includes('validation.Skip -> enrich [no]'))
    assert.ok(!edges.includes('validation.Skip -> End [yes]'))
    const guard = graph.nodes.find((node) => node.label === 'validation.Skip')
    assert.equal(graph.edges.find((edge) => edge.from === guard?.id && edge.label === 'yes')?.style, 'back')
  })

  it('draws a break as leaving the loop', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_loop_skip.go'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('page.IsLast -> End [yes]'), edges.join('\n'))
    assert.ok(edges.includes('page.IsLast -> store-page [no]'))
  })

  it('sends a branch that ends with continue back to its loop, and a nested continue to the inner loop', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_loop_jump_branch.go'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('archive -> loop: _, record := range batch.Records [next]'), edges.join('\n'))
    assert.ok(!edges.includes('archive -> End'))
    assert.ok(edges.includes('part.Empty -> loop: _, part := range record.Parts [yes]'))
    assert.ok(edges.includes('loop: _, part := range record.Parts -> index [done]'))
  })

  it('does not take a break inside a switch for a break of the loop', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'dv-go-'))
    const file = resolve(dir, 'switch_break.go')
    writeFileSync(file, `package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func handler(ctx durable.Context, event Event) (string, error) {
	for _, item := range event.Items {
		switch item.Kind {
		case "skip":
			break
		case "stop":
			continue
		}
		durable.Step(ctx, "work", func(sc durable.StepContext) (string, error) { return item.ID, nil })
	}
	return "ok", nil
}

func main() {
	durable.Start(handler)
}
`)
    const graph = parser.parseFile(file)
    const edges = edgeLines(graph)
    assert.ok(edges.includes('item.Kind == "stop" -> loop: _, item := range event.Items [yes]'), edges.join('\n'))
    assert.ok(!edges.some((edge) => edge.startsWith('item.Kind == "skip"')), edges.join('\n'))
  })
})

describe('GoParser error handling and switch (DV-24)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'go_errors.go'))
  const edges = edgeLines(graph)

  it('draws no decision for an `if err != nil` that only returns', () => {
    assert.ok(!graph.nodes.some((node) => node.label === 'err != nil' && node.thenCount === undefined))
    assert.ok(edges.includes('reserve -> charge'))
  })

  it('draws a closure that only the error branch calls on that branch', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label).slice(0, 5), [
      'Start', 'reserve', 'charge', 'err != nil', 'release-inventory',
    ])
    assert.ok(edges.includes('err != nil -> release-inventory [yes]'))
    assert.ok(edges.includes('err != nil -> await-approval [no]'))
    assert.ok(edges.includes('release-inventory -> End'))
  })

  it('draws an errors.Is branch with an else-if that only returns', () => {
    assert.ok(edges.includes('errors.Is(err, durable.ErrCallbackTimeout) -> escalate [yes]'))
    assert.ok(edges.includes('escalate -> approval == "approved"'))
  })

  it('draws each switch case as a condition, not as a sequence', () => {
    assert.ok(edges.includes('approval == "approved" -> ship [yes]'), edges.join('\n'))
    assert.ok(edges.includes('approval == "approved" -> approval == "rejected" [no]'))
    assert.ok(edges.includes('ship -> close'))
    assert.ok(edges.includes('approval == "rejected" -> refund [yes]'))
    assert.ok(edges.includes('approval == "rejected" -> review [no]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('review -> close'))
  })
})

describe('GoParser if with an initializer (DV-24)', () => {
  it('draws the operation that only the error branch runs on that branch', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_init_error.go'))
    const edges = edgeLines(graph)
    assert.deepEqual(edges, [
      'Start -> load',
      'load -> err != nil',
      'err != nil -> notify-invalid [yes]',
      'err != nil -> save [no]',
      'notify-invalid -> End',
      'save -> End',
    ])
  })
})

describe('GoParser operations started together (DV-3)', () => {
  const graphOf = (entry: string) => parseEntry('go_started_together.go', entry)
  const top = (graph: ReturnType<typeof graphOf>) => graph.nodes.map((node) => node.label)
  const group = (graph: ReturnType<typeof graphOf>) => graph.nodes.find((node) => node.startedTogether)!
  const members = (node: WorkflowNode) => node.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((n) => n.label) }))

  it('draws two child contexts started and then awaited one at a time as one fan-out', () => {
    const graph = graphOf('twoChildren')
    assert.deepEqual(top(graph), ['Start', 'started together', 'ship', 'End'])
    const node = group(graph)
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.noOperation, true)
    assert.equal(node.label, 'started together')
    assert.equal(node.sourceLine, 20)
    assert.deepEqual(members(node), [
      { name: 'payment', dynamic: false, nodes: ['payment'] },
      { name: 'inventory', dynamic: false, nodes: ['inventory'] },
    ])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].kind), ['runInChildContext', 'runInChildContext'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> payment',
      'payment -> ship',
      'started together -> inventory',
      'inventory -> ship',
      'ship -> End',
    ])
  })

  it('draws a step, a wait, an invoke and a Go branch together, where the first was started', () => {
    const graph = graphOf('mixedKinds')
    assert.deepEqual(top(graph), ['Start', 'validate', 'started together', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'charge', dynamic: false, nodes: ['charge'] },
      { name: 'cool-down', dynamic: false, nodes: ['cool-down'] },
      { name: 'score', dynamic: false, nodes: ['score'] },
      { name: 'audit', dynamic: false, nodes: ['audit'] },
    ])
    assert.deepEqual(group(graph).branches!.map((branch) => branch.nodes[0].kind), ['step', 'wait', 'invoke', 'runInChildContext'])
    assert.equal(group(graph).branches![2].nodes[0].target, 'scorer')
    assert.deepEqual(edgeLines(graph), [
      'Start -> validate',
      'validate -> started together',
      'started together -> charge',
      'charge -> End',
      'started together -> cool-down',
      'cool-down -> End',
      'started together -> score',
      'score -> End',
      'started together -> audit',
      'audit -> End',
    ])
  })

  it('draws one operation started early and the step before its await side by side (DV-68)', () => {
    const graph = graphOf('startedAlone')
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    const node = group(graph)
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.noOperation, true)
    assert.equal(node.label, 'started together')
    assert.deepEqual(members(node), [
      { name: 'slow', dynamic: false, nodes: ['slow'] },
      { name: 'prepare', dynamic: false, nodes: ['prepare'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> slow',
      'slow -> End',
      'started together -> prepare',
      'prepare -> End',
    ])
  })

  it('closes the group at the last await: a start after an await joins while an earlier one still runs (DV-50)', () => {
    const graph = graphOf('awaitBetween')
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'one', dynamic: false, nodes: ['one'] },
      { name: 'two', dynamic: false, nodes: ['two'] },
      { name: 'three', dynamic: false, nodes: ['three'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> one',
      'one -> End',
      'started together -> two',
      'two -> End',
      'started together -> three',
      'three -> End',
    ])
  })

  it('groups operations whose spans overlap through a member, and draws what follows after the group (DV-50)', () => {
    const graph = graphOf('overlapThroughMember')
    assert.deepEqual(top(graph), ['Start', 'started together', 'after', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'first', dynamic: false, nodes: ['first'] },
      { name: 'second', dynamic: false, nodes: ['second'] },
      { name: 'third', dynamic: false, nodes: ['third'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> first',
      'first -> after',
      'started together -> second',
      'second -> after',
      'started together -> third',
      'third -> after',
      'after -> End',
    ])
  })

  it('draws no group when each operation is awaited before the next starts (DV-50)', () => {
    const graph = graphOf('oneAtATime')
    assert.deepEqual(top(graph), ['Start', 'first', 'second', 'End'])
    assert.deepEqual(edgeLines(graph), ['Start -> first', 'first -> second', 'second -> End'])
  })

  it('draws two groups when the second starts after the first is awaited (DV-50)', () => {
    const graph = graphOf('twoGroups')
    assert.deepEqual(top(graph), ['Start', 'started together', 'started together', 'End'])
    const [first, second] = graph.nodes.filter((node) => node.startedTogether)
    assert.deepEqual(members(first), [
      { name: 'a', dynamic: false, nodes: ['a'] },
      { name: 'b', dynamic: false, nodes: ['b'] },
    ])
    assert.deepEqual(members(second), [
      { name: 'c', dynamic: false, nodes: ['c'] },
      { name: 'd', dynamic: false, nodes: ['d'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> a',
      'a -> started together',
      'started together -> b',
      'b -> started together',
      'started together -> c',
      'c -> End',
      'started together -> d',
      'd -> End',
    ])
  })

  it('leaves operations passed to a combinator to the combinator', () => {
    const graph = graphOf('withCombinator')
    // The combinator runs while `c` runs, so the two are one group (DV-68); `a` and `b` are drawn once, in the combinator.
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    const node = group(graph)
    assert.deepEqual(node.branches!.map((branch) => branch.name), ['c', 'ab'])
    const combinator = node.branches![1].nodes[0]
    assert.equal(combinator.startedTogether, undefined)
    assert.deepEqual(combinator.branches!.map((branch) => branch.name), ['a', 'b'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> c',
      'c -> End',
      'started together -> ab',
      'ab -> a',
      'a -> End',
      'ab -> b',
      'b -> End',
    ])
  })

  it('draws one start with nothing before its await as a plain node (DV-68)', () => {
    const graph = graphOf('startThenAwait')
    assert.deepEqual(top(graph), ['Start', 'only', 'after', 'End'])
    assert.deepEqual(edgeLines(graph), ['Start -> only', 'only -> after', 'after -> End'])
  })

  it('leaves one start and work after a condition in the sequence (DV-68)', () => {
    const graph = graphOf('workAfterCondition')
    assert.equal(graph.nodes.some((node) => node.startedTogether), false)
    assert.deepEqual(top(graph), ['Start', 'early', 'order.Mode == "fast"', 'in-if', 'late', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> early',
      'early -> order.Mode == "fast"',
      'order.Mode == "fast" -> in-if [yes]',
      'order.Mode == "fast" -> late [no]',
      'in-if -> late',
      'late -> End',
    ])
  })

  it('draws the work before a condition with the start, and the condition after the group (DV-68)', () => {
    const graph = graphOf('workBeforeCondition')
    assert.deepEqual(top(graph), ['Start', 'started together', 'order.Mode == "fast"', 'in-if', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'early', dynamic: false, nodes: ['early'] },
      { name: 'before', dynamic: false, nodes: ['before'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> early',
      'early -> order.Mode == "fast"',
      'started together -> before',
      'before -> order.Mode == "fast"',
      'order.Mode == "fast" -> in-if [yes]',
      'order.Mode == "fast" -> End [no]',
      'in-if -> End',
    ])
  })

  it('draws an operation between the starts and the awaits as one more branch of the group (DV-50)', () => {
    const graph = graphOf('inBetween')
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
      { name: 'meanwhile', dynamic: false, nodes: ['meanwhile'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> left',
      'left -> End',
      'started together -> right',
      'right -> End',
      'started together -> meanwhile',
      'meanwhile -> End',
    ])
  })

  it('chains the work between the starts and the last await in one branch, named after its first operation (DV-50)', () => {
    const graph = graphOf('meanwhile')
    assert.deepEqual(top(graph), ['Start', 'started together', 'after', 'End'])
    assert.deepEqual(members(group(graph)), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
      { name: 'prepare', dynamic: false, nodes: ['prepare', 'pause', 'order.Mode == "fast"', 'rush', 'between-awaits'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> left',
      'left -> after',
      'started together -> right',
      'right -> after',
      'started together -> prepare',
      'prepare -> pause',
      'pause -> order.Mode == "fast"',
      'order.Mode == "fast" -> rush [yes]',
      'order.Mode == "fast" -> between-awaits [no]',
      'rush -> between-awaits',
      'between-awaits -> after',
      'after -> End',
    ])
  })

  it('draws a group inside a child context and another inside an if branch', () => {
    const graph = graphOf('nested')
    assert.deepEqual(top(graph), ['Start', 'outer', 'order.Mode == "fast"', 'started together', 'End'])
    const outer = graph.nodes.find((node) => node.label === 'outer')!
    assert.deepEqual(outer.children!.map((node) => node.label), ['started together'])
    assert.deepEqual(members(outer.children![0]), [
      { name: 'x', dynamic: false, nodes: ['x'] },
      { name: 'y', dynamic: false, nodes: ['y'] },
    ])
    assert.deepEqual(members(group(graph)), [
      { name: 'p', dynamic: false, nodes: ['p'] },
      { name: 'q', dynamic: false, nodes: ['q'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> outer',
      'outer -> order.Mode == "fast"',
      'order.Mode == "fast" -> started together [yes]',
      'order.Mode == "fast" -> End [no]',
      'started together -> p',
      'p -> End',
      'started together -> q',
      'q -> End',
    ])
  })

  it('leaves operations awaited only in a branch or a loop, or never, as they are', () => {
    const graph = graphOf('notAwaitedTogether')
    assert.equal(graph.nodes.some((node) => node.startedTogether), false)
    assert.deepEqual(top(graph), ['Start', 'in-branch', 'in-loop', 'forgotten', 'End'])
  })

  it('leaves operations started in a loop into a list as they are', () => {
    const graph = graphOf('loopStarted')
    assert.equal(graph.nodes.some((node) => node.startedTogether), false)
    assert.deepEqual(top(graph), ['Start', 'loop: range order.IDs', 'each', 'End'])
  })
})

describe('GoParser a guard between operations started together (DV-3)', () => {
  it('starts a new group after a condition, since the operations after it may not run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_started_guard.go'))
    const shape = graph.nodes.map((n) => n.startedTogether ? `together[${n.branches?.map((b) => b.nodes[0].label).join(',')}]` : `${n.kind}:${n.label}`)
    assert.deepEqual(shape.slice(1, 4), ['step:audit', shape[2], 'together[charge,reserve]'])
    assert.equal(graph.nodes[2].kind, 'condition')
  })
})

describe('GoParser a map over a function with no durable work (DV-40)', () => {
  it('draws the map with no branch, for a function literal and for a function reference', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_map_no_work.go'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'map').map((n) => [n.label, n.branches]), [['score-inline', []], ['score-ref', []]])
  })
})

describe('GoParser a map whose item function has only a guard (DV-40)', () => {
  it('draws the map with no branch', () => {
    const graph = parseEntry('go_map_no_work.go', 'guarded')
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'map', 'end'])
    assert.deepEqual(graph.nodes[1].branches, [])
  })
})

describe('GoParser parallel branches built by a function (DV-45)', () => {
  it('draws one branch per call, with the name each call passes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_branch_factory.go'))
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(parallel?.branches?.map((b) => [b.name, b.nodes.map((n) => `${n.kind}:${n.label}`)]), [['branch-a', ['step:branch-a']], ['branch-b', ['step:branch-b']]])
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'parallel', 'end'])
  })
})

describe('GoParser pauses by a retry strategy (DV-61)', () => {
  const pausing = (graph: ReturnType<typeof parser.parseFile>) => {
    const found: string[] = []
    const visit = (nodes: WorkflowNode[]) => {
      for (const node of nodes) {
        if (node.pauses) found.push(node.label)
        visit(node.children ?? [])
      }
    }
    visit(graph.nodes)
    return found
  }

  it('marks what takes a pausing default retry strategy, and what sets a strategy that pauses', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_pause_default.go'))
    assert.deepEqual(pausing(graph), ['inherits', 'own-named', 'approval', 'inner'])
  })

  it('reads a strategy kept in a variable or written as a function', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_pause_named.go'))
    assert.deepEqual(pausing(graph), ['pauses', 'inline-decision'])
  })
})

describe('GoParser a branch that ends after an if or loop with durable work (DV-48)', () => {
  it('ends the run when a loop that ends a then-branch is done', () => {
    const graph = parseEntry('go_branch_end.go', 'loopThenReturn')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Bulk', 'loop: _, item := range order.Items', 'item', 'single', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Bulk',
      'order.Bulk -> loop: _, item := range order.Items [yes]',
      'order.Bulk -> single [no]',
      'loop: _, item := range order.Items -> item',
      'loop: _, item := range order.Items -> End [done]',
      'item -> loop: _, item := range order.Items [next]',
      'single -> End',
    ])
  })

  it('ends the run from the "no" side of an if that ends a then-branch', () => {
    const graph = parseEntry('go_branch_end.go', 'ifThenReturn')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Other', 'order.Flag', 'flagged', 'single', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Other',
      'order.Other -> order.Flag [yes]',
      'order.Other -> single [no]',
      'order.Flag -> flagged [yes]',
      'order.Flag -> End [no]',
      'flagged -> End',
      'single -> End',
    ])
  })

  it('ends the run from the "no" side of an if that ends an else', () => {
    const graph = parseEntry('go_branch_end.go', 'elseEndsWithIf')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Bulk', 'bulk', 'order.Flag', 'flagged', 'tail', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Bulk',
      'order.Bulk -> bulk [yes]',
      'order.Bulk -> order.Flag [no]',
      'bulk -> tail',
      'order.Flag -> flagged [yes]',
      'order.Flag -> End [no]',
      'flagged -> End',
      'tail -> End',
    ])
  })

  it('goes on to the outer loop when an inner loop that ends a branch is done', () => {
    const graph = parseEntry('go_branch_end.go', 'loopThenContinue')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range order.Items', 'order.Bulk', 'loop: _, part := range order.Items', 'part', 'single', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range order.Items',
      'loop: _, item := range order.Items -> order.Bulk',
      'loop: _, item := range order.Items -> End [done]',
      'order.Bulk -> loop: _, part := range order.Items [yes]',
      'order.Bulk -> single [no]',
      'loop: _, part := range order.Items -> part',
      'loop: _, part := range order.Items -> loop: _, item := range order.Items [done]',
      'part -> loop: _, part := range order.Items [next]',
      'single -> loop: _, item := range order.Items [next]',
    ])
  })
})

describe('GoParser labeled continue and break (DV-52)', () => {
  it('draws `continue Outer` and `break Outer` in an inner loop as jumps to the labeled loop', () => {
    const graph = parseEntry('go_labeled_jump.go', 'guards')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, group := range batch.Groups', 'loop: _, part := range group.Parts', 'part.Skip', 'part.Stop', 'part', 'group-tail', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, group := range batch.Groups',
      'loop: _, group := range batch.Groups -> loop: _, part := range group.Parts',
      'loop: _, group := range batch.Groups -> finish [done]',
      'loop: _, part := range group.Parts -> part.Skip',
      'loop: _, part := range group.Parts -> group-tail [done]',
      'part.Skip -> loop: _, group := range batch.Groups [yes]',
      'part.Skip -> part.Stop [no]',
      'part.Stop -> finish [yes]',
      'part.Stop -> part [no]',
      'part -> loop: _, part := range group.Parts [next]',
      'group-tail -> loop: _, group := range batch.Groups [next]',
      'finish -> End',
    ])
  })

  it('sends a branch that ends with `continue Outer` to the labeled loop and one that ends with `continue` to its own', () => {
    const graph = parseEntry('go_labeled_jump.go', 'branches')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, group := range batch.Groups', 'loop: _, part := range group.Parts', 'part.Bulk', 'bulk', 'part.Skip', 'skipped', 'part', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, group := range batch.Groups',
      'loop: _, group := range batch.Groups -> loop: _, part := range group.Parts',
      'loop: _, group := range batch.Groups -> End [done]',
      'loop: _, part := range group.Parts -> part.Bulk',
      'loop: _, part := range group.Parts -> loop: _, group := range batch.Groups [done]',
      'part.Bulk -> bulk [yes]',
      'part.Bulk -> part.Skip [no]',
      'bulk -> loop: _, group := range batch.Groups [next]',
      'part.Skip -> skipped [yes]',
      'part.Skip -> part [no]',
      'skipped -> loop: _, part := range group.Parts [next]',
      'part -> loop: _, part := range group.Parts [next]',
    ])
  })

  it('draws a label that names the innermost loop like a plain continue', () => {
    const graph = parseEntry('go_labeled_jump.go', 'innermost')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, group := range batch.Groups', 'loop: _, part := range group.Parts', 'part.Skip', 'part', 'group-tail', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, group := range batch.Groups',
      'loop: _, group := range batch.Groups -> loop: _, part := range group.Parts',
      'loop: _, group := range batch.Groups -> End [done]',
      'loop: _, part := range group.Parts -> part.Skip',
      'loop: _, part := range group.Parts -> group-tail [done]',
      'part.Skip -> loop: _, part := range group.Parts [yes]',
      'part.Skip -> part [no]',
      'part -> loop: _, part := range group.Parts [next]',
      'group-tail -> loop: _, group := range batch.Groups [next]',
    ])
  })
})

describe('GoParser an operation on the right of && or || (DV-53)', () => {
  it('draws the operation as running when the left side is true (&&) or false (||)', () => {
    const graph = parseEntry('go_condition_operand.go', 'andOr')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Enabled', 'check', 'order.Enabled && must(check)', 'act', 'not (order.Paid)', 'lookup', 'paid', 'ship', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Enabled',
      'order.Enabled -> check [yes]',
      'order.Enabled -> order.Enabled && must(check) [no]',
      'check -> order.Enabled && must(check)',
      'order.Enabled && must(check) -> act [yes]',
      'order.Enabled && must(check) -> not (order.Paid) [no]',
      'act -> not (order.Paid)',
      'not (order.Paid) -> lookup [yes]',
      'not (order.Paid) -> paid [no]',
      'lookup -> paid',
      'paid -> ship [yes]',
      'paid -> End [no]',
      'ship -> End',
    ])
  })

  it('draws the durable calls of a helper on the right of &&', () => {
    const graph = parseEntry('go_condition_operand.go', 'helperOperand')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Enabled', 'verify', 'order.Enabled && verify(ctx)', 'fallback', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Enabled',
      'order.Enabled -> verify [yes]',
      'order.Enabled -> order.Enabled && verify(ctx) [no]',
      'verify -> order.Enabled && verify(ctx)',
      'order.Enabled && verify(ctx) -> End [yes]',
      'order.Enabled && verify(ctx) -> fallback [no]',
      'fallback -> End',
    ])
  })

  it('draws an operation on the left as always running', () => {
    const graph = parseEntry('go_condition_operand.go', 'leftOperand')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'first', 'must(first) && order.Paid', 'act', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> first',
      'first -> must(first) && order.Paid',
      'must(first) && order.Paid -> act [yes]',
      'must(first) && order.Paid -> End [no]',
      'act -> End',
    ])
  })
})

describe('GoParser an else that only continues or breaks, switch and select (DV-54, DV-55)', () => {
  it('sends "no" back to the loop from an else with only continue', () => {
    const graph = parseEntry('go_else_jump.go', 'elseContinue')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range job.Items', 'item.Ready', 'run', 'after', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range job.Items',
      'loop: _, item := range job.Items -> item.Ready',
      'loop: _, item := range job.Items -> End [done]',
      'item.Ready -> run [yes]',
      'item.Ready -> loop: _, item := range job.Items [no]',
      'run -> after',
      'after -> loop: _, item := range job.Items [next]',
    ])
  })

  it('sends "no" to what follows the loop from an else with only break', () => {
    const graph = parseEntry('go_else_jump.go', 'elseBreak')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range job.Items', 'item.Ready', 'run', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range job.Items',
      'loop: _, item := range job.Items -> item.Ready',
      'loop: _, item := range job.Items -> finish [done]',
      'item.Ready -> run [yes]',
      'item.Ready -> finish [no]',
      'run -> loop: _, item := range job.Items [next]',
      'finish -> End',
    ])
  })

  it('keeps a break in a switch case in the switch, and a default that continues goes back to the loop', () => {
    const graph = parseEntry('go_else_jump.go', 'switchInLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range job.Items', 'item.Kind == "a"', 'do-a', 'item.Kind == "b"', 'do-b', 'after-switch', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range job.Items',
      'loop: _, item := range job.Items -> item.Kind == "a"',
      'loop: _, item := range job.Items -> End [done]',
      'item.Kind == "a" -> do-a [yes]',
      'item.Kind == "a" -> item.Kind == "b" [no]',
      'do-a -> after-switch',
      'item.Kind == "b" -> do-b [yes]',
      'item.Kind == "b" -> loop: _, item := range job.Items [no]',
      'do-b -> after-switch',
      'after-switch -> loop: _, item := range job.Items [next]',
    ])
  })

  it('draws each select case as a condition', () => {
    const graph = parseEntry('go_else_jump.go', 'selectCases')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', '<-job.Done', 'done', '<-job.Tick', 'tick', 'idle', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> <-job.Done',
      '<-job.Done -> done [yes]',
      '<-job.Done -> <-job.Tick [no]',
      'done -> finish',
      '<-job.Tick -> tick [yes]',
      '<-job.Tick -> idle [no]',
      'tick -> finish',
      'idle -> finish',
      'finish -> End',
    ])
  })

  it('keeps a break in a select case in the select', () => {
    const graph = parseEntry('go_else_jump.go', 'selectInLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: range job.Items', '<-job.Done', 'done', '<-job.Tick', 'tick', 'after-select', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: range job.Items',
      'loop: range job.Items -> <-job.Done',
      'loop: range job.Items -> End [done]',
      '<-job.Done -> done [yes]',
      '<-job.Done -> <-job.Tick [no]',
      'done -> after-select',
      '<-job.Tick -> tick [yes]',
      '<-job.Tick -> after-select [no]',
      'tick -> after-select',
      'after-select -> loop: range job.Items [next]',
    ])
  })
})

describe('GoParser if initializers and multi-line headers (DV-57)', () => {
  it('reads the condition after an initializer', () => {
    const graph = parseEntry('go_if_header.go', 'initializer')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'ok', 'known', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> ok',
      'ok -> known [yes]',
      'ok -> End [no]',
      'known -> End',
    ])
  })

  it('reads an if condition written over two lines', () => {
    const graph = parseEntry('go_if_header.go', 'multiLine')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.A && order.B', 'both', 'order.C || order.D', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.A && order.B',
      'order.A && order.B -> both [yes]',
      'order.A && order.B -> order.C || order.D [no]',
      'both -> order.C || order.D',
      'order.C || order.D -> End [yes]',
      'order.C || order.D -> finish [no]',
      'finish -> End',
    ])
  })

  it('draws no decision for error handling, in a multi-line header too', () => {
    const graph = parseEntry('go_if_header.go', 'errorHandling')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'first', 'second', 'third', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> first',
      'first -> second',
      'second -> third',
      'third -> End',
    ])
  })
})

describe('GoParser branches and futures added in a loop (DV-58)', () => {
  it('draws branches appended in a loop as a dynamic branch', () => {
    const graph = parseEntry('go_appended_in_loop.go', 'branchesInLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'fan-out', 'finish', 'End'])
    assert.deepEqual(graph.nodes.find((node) => node.label === 'fan-out')!.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((node) => node.label) })), [
      { name: 'prepare', dynamic: false, nodes: ['prepare-step'] },
      { name: 'handle-?', dynamic: true, nodes: ['handle'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> fan-out',
      'fan-out -> prepare-step [prepare]',
      'prepare-step -> finish',
      'fan-out -> handle [handle-?]',
      'handle -> finish',
      'finish -> End',
    ])
  })

  it('draws futures appended in a loop as a dynamic member of the combinator', () => {
    const graph = parseEntry('go_appended_in_loop.go', 'futuresInLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'gather', 'finish', 'End'])
    assert.deepEqual(graph.nodes.find((node) => node.label === 'gather')!.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((node) => node.label) })), [
      { name: 'fetch', dynamic: true, nodes: ['fetch'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> gather',
      'gather -> fetch',
      'fetch -> finish',
      'finish -> End',
    ])
  })

  it('draws a future started inside the append as a dynamic member and leaves the rest of the loop', () => {
    const graph = parseEntry('go_appended_in_loop.go', 'futuresStartedInAppend')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, id := range job.IDs', 'log', 'first', 'End'])
    assert.deepEqual(graph.nodes.find((node) => node.label === 'first')!.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((node) => node.label) })), [
      { name: 'audit', dynamic: true, nodes: ['audit'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, id := range job.IDs',
      'loop: _, id := range job.IDs -> log',
      'loop: _, id := range job.IDs -> first [done]',
      'log -> loop: _, id := range job.IDs [next]',
      'first -> audit',
      'audit -> End',
    ])
  })
})

describe('GoParser loops on one line and ForEach callbacks (DV-62)', () => {
  it('draws a loop written on one line', () => {
    const graph = parseEntry('go_loop_forms.go', 'oneLine')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range job.Items', 'each', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range job.Items',
      'loop: _, item := range job.Items -> each',
      'loop: _, item := range job.Items -> finish [done]',
      'each -> loop: _, item := range job.Items [next]',
      'finish -> End',
    ])
  })

  it('draws a ForEach callback as a loop, and a return in it as the next item', () => {
    const graph = parseEntry('go_loop_forms.go', 'forEachCallback')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: ForEach job.Items', 'item == ""', 'each', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: ForEach job.Items',
      'loop: ForEach job.Items -> item == ""',
      'loop: ForEach job.Items -> finish [done]',
      'item == "" -> loop: ForEach job.Items [yes]',
      'item == "" -> each [no]',
      'each -> loop: ForEach job.Items [next]',
      'finish -> End',
    ])
  })
})

/** The nodes with a `jumpDepth`, as [label, jump, depth], in the top level, child contexts and branches. */
function depths(graph: ReturnType<typeof parseEntry>): Array<[string, string | undefined, number]> {
  const found: Array<[string, string | undefined, number]> = []
  const visit = (nodes: WorkflowNode[]) => {
    for (const node of nodes) {
      if (node.jumpDepth) found.push([node.label, node.loopJump ?? node.elseJump ?? node.doneJump, node.jumpDepth])
      for (const branch of node.branches ?? []) visit(branch.nodes)
      visit(node.children ?? [])
    }
  }
  visit(graph.nodes)
  return found
}

/** The branches of a top-level node, with their names, whether they are dynamic and the labels of their nodes. */
function branchesOf(graph: ReturnType<typeof parseEntry>, label: string) {
  return graph.nodes.find((node) => node.label === label)!.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((node) => node.label) }))
}

describe('GoParser labeled jumps through jumpDepth (DV-52)', () => {
  it('counts the loops between a guard and its label (continue Outer, break Middle)', () => {
    const graph = parseEntry('go_labeled_depth.go', 'deep')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, region := range regions', 'loop: _, site := range region.Sites', 'loop: _, rack := range site.Racks', 'rack.Hot', 'rack.Broken', 'probe', 'site-done', 'region-done', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, region := range regions',
      'loop: _, region := range regions -> loop: _, site := range region.Sites',
      'loop: _, region := range regions -> End [done]',
      'loop: _, site := range region.Sites -> loop: _, rack := range site.Racks',
      'loop: _, site := range region.Sites -> region-done [done]',
      'loop: _, rack := range site.Racks -> rack.Hot',
      'loop: _, rack := range site.Racks -> site-done [done]',
      'rack.Hot -> loop: _, region := range regions [yes]',
      'rack.Hot -> rack.Broken [no]',
      'rack.Broken -> region-done [yes]',
      'rack.Broken -> probe [no]',
      'probe -> loop: _, rack := range site.Racks [next]',
      'site-done -> loop: _, site := range region.Sites [next]',
      'region-done -> loop: _, region := range regions [next]',
    ])
    assert.deepEqual(depths(graph), [['rack.Hot', "continue", 2], ['rack.Broken', "break", 1]])
  })

  it('draws a branch that ends with continue Outer and an else that breaks the outer loop', () => {
    const graph = parseEntry('go_labeled_depth.go', 'branches')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, site := range sites', 'loop: _, rack := range site.Racks', 'rack.Bulk', 'bulk', 'rack.Hot', 'cool', 'rack', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, site := range sites',
      'loop: _, site := range sites -> loop: _, rack := range site.Racks',
      'loop: _, site := range sites -> End [done]',
      'loop: _, rack := range site.Racks -> rack.Bulk',
      'loop: _, rack := range site.Racks -> loop: _, site := range sites [done]',
      'rack.Bulk -> bulk [yes]',
      'rack.Bulk -> rack.Hot [no]',
      'bulk -> loop: _, site := range sites [next]',
      'rack.Hot -> cool [yes]',
      'rack.Hot -> End [no]',
      'cool -> rack',
      'rack -> loop: _, rack := range site.Racks [next]',
    ])
    assert.deepEqual(depths(graph), [['bulk', "continue", 1], ['rack.Hot', "break", 1]])
  })

  it('reads a label on a switch: break Pick leaves the switch, continue Outer jumps out of the loops', () => {
    const graph = parseEntry('go_labeled_depth.go', 'labeledSwitch')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, site := range sites', 'loop: _, rack := range site.Racks', 'rack.Kind == "cold"', 'chill', 'rack.Kind == "skip"', 'other', 'after-pick', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, site := range sites',
      'loop: _, site := range sites -> loop: _, rack := range site.Racks',
      'loop: _, site := range sites -> End [done]',
      'loop: _, rack := range site.Racks -> rack.Kind == "cold"',
      'loop: _, rack := range site.Racks -> loop: _, site := range sites [done]',
      'rack.Kind == "cold" -> chill [yes]',
      'rack.Kind == "cold" -> rack.Kind == "skip" [no]',
      'chill -> after-pick',
      'rack.Kind == "skip" -> loop: _, site := range sites [yes]',
      'rack.Kind == "skip" -> other [no]',
      'other -> after-pick',
      'after-pick -> loop: _, rack := range site.Racks [next]',
    ])
    assert.deepEqual(depths(graph), [['rack.Kind == "skip"', "continue", 1]])
  })

  it('reads a label on a select', () => {
    const graph = parseEntry('go_labeled_depth.go', 'labeledSelect')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, site := range sites', '<-done', 'stop', 'go-on', 'next-site', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, site := range sites',
      'loop: _, site := range sites -> <-done',
      'loop: _, site := range sites -> End [done]',
      '<-done -> stop [yes]',
      '<-done -> go-on [no]',
      'stop -> next-site',
      'go-on -> next-site',
      'next-site -> loop: _, site := range sites [next]',
    ])
  })

  it('draws labeled loops inside a child context and a parallel branch', () => {
    const graph = parseEntry('go_labeled_depth.go', 'inChildren')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'scan', 'fan', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> scan',
      'scan -> fan',
      'fan -> loop: _, site := range sites [left]',
      'loop: _, site := range sites -> loop: _, rack := range site.Racks',
      'loop: _, site := range sites -> finish [done]',
      'loop: _, rack := range site.Racks -> rack.Broken',
      'loop: _, rack := range site.Racks -> loop: _, site := range sites [done]',
      'rack.Broken -> finish [yes]',
      'rack.Broken -> left-rack [no]',
      'left-rack -> loop: _, rack := range site.Racks [next]',
      'fan -> right-step [right]',
      'right-step -> finish',
      'finish -> End',
    ])
    assert.deepEqual(depths(graph), [['rack.Hot', "continue", 1], ['rack.Broken', "break", 1]])
  })
})

describe('GoParser a return in a ForEach callback at any depth (DV-62)', () => {
  it('reads a return in an if, a branch with work and a switch case of a ForEach callback as the next item', () => {
    const graph = parseEntry('go_foreach_returns.go', 'returnsAtDepth')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: ForEach job.Items', 'item.Skip', 'check', 'item.Bad', 'report', 'item.Kind == "free"', 'item.Kind == "paid"', 'charge', 'ship', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: ForEach job.Items',
      'loop: ForEach job.Items -> item.Skip',
      'loop: ForEach job.Items -> finish [done]',
      'item.Skip -> loop: ForEach job.Items [yes]',
      'item.Skip -> check [no]',
      'check -> item.Bad',
      'item.Bad -> report [yes]',
      'item.Bad -> item.Kind == "free" [no]',
      'report -> loop: ForEach job.Items [next]',
      'item.Kind == "free" -> loop: ForEach job.Items [yes]',
      'item.Kind == "free" -> item.Kind == "paid" [no]',
      'item.Kind == "paid" -> charge [yes]',
      'item.Kind == "paid" -> ship [no]',
      'charge -> ship',
      'ship -> loop: ForEach job.Items [next]',
      'finish -> End',
    ])
  })

  it('reads a return in a loop inside the callback as a jump one loop out, and a return in a plain for as the end of the run', () => {
    const graph = parseEntry('go_foreach_returns.go', 'returnsInNestedLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: ForEach job.Items', 'loop: _, part := range item.Parts', 'part == ""', 'part == "stop"', 'halt', 'part', 'loop: _, item := range job.Items', 'item.Bad', 'plain', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: ForEach job.Items',
      'loop: ForEach job.Items -> loop: _, part := range item.Parts',
      'loop: ForEach job.Items -> loop: _, item := range job.Items [done]',
      'loop: _, part := range item.Parts -> part == ""',
      'loop: _, part := range item.Parts -> loop: ForEach job.Items [done]',
      'part == "" -> loop: ForEach job.Items [yes]',
      'part == "" -> part == "stop" [no]',
      'part == "stop" -> halt [yes]',
      'part == "stop" -> part [no]',
      'halt -> loop: ForEach job.Items [next]',
      'part -> loop: _, part := range item.Parts [next]',
      'loop: _, item := range job.Items -> item.Bad',
      'loop: _, item := range job.Items -> End [done]',
      'item.Bad -> End [yes]',
      'item.Bad -> plain [no]',
      'plain -> loop: _, item := range job.Items [next]',
    ])
    assert.deepEqual(depths(graph), [['part == ""', "continue", 1], ['halt', "continue", 1]])
  })

  it('sends a return in a callback inside a for loop to the callback, not the outer loop', () => {
    const graph = parseEntry('go_foreach_returns.go', 'callbackInLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'loop: _, item := range job.Items', 'loop: ForEach item.Parts', 'part == ""', 'part', 'item-done', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> loop: _, item := range job.Items',
      'loop: _, item := range job.Items -> loop: ForEach item.Parts',
      'loop: _, item := range job.Items -> End [done]',
      'loop: ForEach item.Parts -> part == ""',
      'loop: ForEach item.Parts -> item-done [done]',
      'part == "" -> loop: ForEach item.Parts [yes]',
      'part == "" -> part [no]',
      'part -> loop: ForEach item.Parts [next]',
      'item-done -> loop: _, item := range job.Items [next]',
    ])
  })
})

describe('GoParser conditions with several operators and operation names (DV-53)', () => {
  it('gives an operation after a mix of && and || the exact condition, group by group', () => {
    const graph = parseEntry('go_condition_nesting.go', 'mixed')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'not (order.A && order.B)', 'or-after-and', 'not (order.A) && order.B', 'and-after-or', 'order.A && not (order.B)', 'in-group', '(order.A || order.B)', 'after-group', 'x || y || z || w', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> not (order.A && order.B)',
      'not (order.A && order.B) -> or-after-and [yes]',
      'not (order.A && order.B) -> not (order.A) && order.B [no]',
      'or-after-and -> not (order.A) && order.B',
      'not (order.A) && order.B -> and-after-or [yes]',
      'not (order.A) && order.B -> order.A && not (order.B) [no]',
      'and-after-or -> order.A && not (order.B)',
      'order.A && not (order.B) -> in-group [yes]',
      'order.A && not (order.B) -> (order.A || order.B) [no]',
      'in-group -> (order.A || order.B)',
      '(order.A || order.B) -> after-group [yes]',
      '(order.A || order.B) -> x || y || z || w [no]',
      'after-group -> x || y || z || w',
      'x || y || z || w -> End [yes]',
      'x || y || z || w -> End [no]',
    ])
  })

  it('starts a new operand list at a comma and ignores a group that closed before the call', () => {
    const graph = parseEntry('go_condition_nesting.go', 'arguments')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'second-argument', 'ok && (order.A || order.B)', 'guarded', 'ok && (order.A || order.B) && must(guarded)', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> second-argument',
      'second-argument -> ok && (order.A || order.B)',
      'ok && (order.A || order.B) -> guarded [yes]',
      'ok && (order.A || order.B) -> ok && (order.A || order.B) && must(guarded) [no]',
      'guarded -> ok && (order.A || order.B) && must(guarded)',
      'ok && (order.A || order.B) && must(guarded) -> End [yes]',
      'ok && (order.A || order.B) && must(guarded) -> End [no]',
    ])
  })

  it('names a durable operation in an if condition by its name', () => {
    const graph = parseEntry('go_condition_nesting.go', 'ifLabel')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.A', 'fetch', 'order.A && must(fetch)', 'act', 'order.B', 'fallback', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.A',
      'order.A -> fetch [yes]',
      'order.A -> order.A && must(fetch) [no]',
      'fetch -> order.A && must(fetch)',
      'order.A && must(fetch) -> act [yes]',
      'order.A && must(fetch) -> order.B [no]',
      'act -> End',
      'order.B -> fallback [yes]',
      'order.B -> End [no]',
      'fallback -> End',
    ])
  })
})

describe('GoParser slices that share a name (DV-58)', () => {
  it('reads the slice of its own function (first function)', () => {
    const graph = parseEntry('go_shadowed_slices.go', 'firstFunction')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'first-fan', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> first-fan',
      'first-fan -> one-step [one]',
      'one-step -> End',
    ])
    assert.deepEqual(branchesOf(graph, 'first-fan'), [{'name':'one','dynamic':false,'nodes':['one-step']}])
  })

  it('reads the slice of its own function when another function has one of the same name', () => {
    const graph = parseEntry('go_shadowed_slices.go', 'secondFunction')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'second-fan', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> second-fan',
      'second-fan -> two-step [two]',
      'two-step -> End',
    ])
    assert.deepEqual(branchesOf(graph, 'second-fan'), [{'name':'two','dynamic':false,'nodes':['two-step']}])
  })

  it('tells a slice declared again in an inner block from the outer one (branches)', () => {
    const graph = parseEntry('go_shadowed_slices.go', 'shadowedBranches')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'job.Extra', 'inner-fan', 'outer-fan', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> job.Extra',
      'job.Extra -> inner-fan [yes]',
      'job.Extra -> outer-fan [no]',
      'inner-fan -> inner-step [inner]',
      'inner-step -> outer-fan',
      'outer-fan -> outer-step [outer-?]',
      'outer-step -> End',
    ])
    assert.deepEqual(branchesOf(graph, 'inner-fan'), [{'name':'inner','dynamic':false,'nodes':['inner-step']}])
    assert.deepEqual(branchesOf(graph, 'outer-fan'), [{'name':'outer-?','dynamic':true,'nodes':['outer-step']}])
  })

  it('tells a slice declared again in an inner block from the outer one (futures)', () => {
    const graph = parseEntry('go_shadowed_slices.go', 'shadowedFutures')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'job.Extra', 'inner-gather', 'outer-gather', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> job.Extra',
      'job.Extra -> inner-gather [yes]',
      'job.Extra -> outer-gather [no]',
      'inner-gather -> inner-fetch',
      'inner-fetch -> outer-gather',
      'outer-gather -> outer-fetch',
      'outer-fetch -> finish',
      'finish -> End',
    ])
    assert.deepEqual(branchesOf(graph, 'inner-gather'), [{'name':'inner-fetch','dynamic':false,'nodes':['inner-fetch']}])
    assert.deepEqual(branchesOf(graph, 'outer-gather'), [{'name':'outer-fetch','dynamic':true,'nodes':['outer-fetch']}])
  })

  it('keeps the slices of two sibling blocks apart', () => {
    const graph = parseEntry('go_shadowed_slices.go', 'siblingFutures')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'job.Extra', 'left-race', 'right-race', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> job.Extra',
      'job.Extra -> left-race [yes]',
      'job.Extra -> right-race [no]',
      'left-race -> left-fetch',
      'left-fetch -> End',
      'right-race -> right-fetch',
      'right-fetch -> End',
    ])
    assert.deepEqual(branchesOf(graph, 'left-race'), [{'name':'left-fetch','dynamic':false,'nodes':['left-fetch']}])
    assert.deepEqual(branchesOf(graph, 'right-race'), [{'name':'right-fetch','dynamic':false,'nodes':['right-fetch']}])
  })
})

describe('GoParser durable calls in an else if condition (DV-59)', () => {
  it('draws each call before its condition, on the path where the earlier conditions failed', () => {
    const graph = parseEntry('go_else_if_calls.go', 'chain')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'check-stock', 'check-stock', 'ship', 'check-supplier', 'check-supplier', 'backorder', 'refund', 'done', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> check-stock',
      'check-stock -> check-stock',
      'check-stock -> ship [yes]',
      'check-stock -> check-supplier [no]',
      'ship -> done',
      'check-supplier -> check-supplier',
      'check-supplier -> backorder [yes]',
      'check-supplier -> refund [no]',
      'backorder -> done',
      'refund -> done',
      'done -> End',
    ])
    assert.equal(graph.nodes[2].thenSkip, 4)
    assert.equal(graph.nodes[5].thenSkip, 1)
  })

  it('draws the call of an else if that has no durable body', () => {
    const graph = parseEntry('go_else_if_calls.go', 'noBody')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Express', 'express', 'check-slot', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Express',
      'order.Express -> express [yes]',
      'order.Express -> check-slot [no]',
      'express -> finish',
      'check-slot -> finish',
      'finish -> End',
    ])
  })

  it('draws the call of an else if whose body returns', () => {
    const graph = parseEntry('go_else_if_calls.go', 'returning')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Express', 'rush', 'check-credit', 'check-credit', 'standard', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Express',
      'order.Express -> rush [yes]',
      'order.Express -> check-credit [no]',
      'rush -> End',
      'check-credit -> check-credit',
      'check-credit -> End [yes]',
      'check-credit -> standard [no]',
      'standard -> End',
    ])
  })
})

describe('GoParser break Label out of a switch further out (DV-52)', () => {
  it('leaves the loop and the switch', () => {
    const graph = parseEntry('go_labeled_switch_out.go', 'outOfLoop')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'mode == "scan"', 'loop: _, rack := range racks', 'rack.Hot', 'probe', 'after', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> mode == "scan"',
      'mode == "scan" -> loop: _, rack := range racks [yes]',
      'mode == "scan" -> after [no]',
      'loop: _, rack := range racks -> rack.Hot',
      'loop: _, rack := range racks -> after [done]',
      'rack.Hot -> after [yes]',
      'rack.Hot -> probe [no]',
      'probe -> loop: _, rack := range racks [next]',
      'after -> End',
    ])
    assert.deepEqual(depths(graph), [])
  })

  it('leaves two loops with the outer one as the target', () => {
    const graph = parseEntry('go_labeled_switch_out.go', 'outOfTwoLoops')
    assert.deepEqual(edgeLines(graph), [
      'Start -> mode == "scan"',
      'mode == "scan" -> loop: _, row := range racks [yes]',
      'mode == "scan" -> report [no]',
      'loop: _, row := range racks -> loop: _, rack := range row',
      'loop: _, row := range racks -> report [done]',
      'loop: _, rack := range row -> rack.Hot',
      'loop: _, rack := range row -> loop: _, row := range racks [done]',
      'rack.Hot -> report [yes]',
      'rack.Hot -> inspect [no]',
      'inspect -> loop: _, rack := range row [next]',
      'report -> End',
    ])
    // The jump leaves the switch, so it counts switches, not loops: none in between.
    assert.deepEqual(depths(graph), [])
  })
})

describe('GoParser break at any depth leaves the switch or select (DV-55, DV-52)', () => {
  const breakers = (graph: ReturnType<typeof parseEntry>) =>
    graph.nodes.filter((node) => node.breaksSwitch).map((node) => [node.label, node.jumpDepth ?? 0])

  it('leaves the switch from an if inside a case', () => {
    const graph = parseEntry('go_switch_breaks.go', 'deepBreak')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Kind == "rush"', 'pick', 'order.Fragile', 'wrap', 'label', 'order.Kind == "slow"', 'queue', 'done', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "rush"',
      'order.Kind == "rush" -> pick [yes]',
      'order.Kind == "rush" -> order.Kind == "slow" [no]',
      'pick -> order.Fragile',
      'order.Fragile -> wrap [yes]',
      'order.Fragile -> label [no]',
      'wrap -> done [break]',
      'label -> done',
      'order.Kind == "slow" -> queue [yes]',
      'order.Kind == "slow" -> done [no]',
      'queue -> done',
      'done -> End',
    ])
    assert.equal(graph.nodes[1].breakable, true)
    assert.equal(graph.nodes[1].breakSpan, 6)
    assert.deepEqual(breakers(graph), [['wrap', 0]])
  })

  it('lets the region start at a guard that leaves it', () => {
    const graph = parseEntry('go_switch_breaks.go', 'guardFirst')
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "rush"',
      'order.Kind == "rush" -> order.Fragile [yes]',
      'order.Kind == "rush" -> order.Kind == "slow" [no]',
      'order.Fragile -> done [yes]',
      'order.Fragile -> label [no]',
      'label -> done',
      'order.Kind == "slow" -> queue [yes]',
      'order.Kind == "slow" -> done [no]',
      'queue -> done',
      'done -> End',
    ])
  })

  it('leaves only the inner switch with a plain break', () => {
    const graph = parseEntry('go_switch_breaks.go', 'innerBreak')
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "a"',
      'order.Kind == "a" -> order.Region == "eu" [yes]',
      'order.Kind == "a" -> order.Kind == "b" [no]',
      'order.Region == "eu" -> eu [yes]',
      'order.Region == "eu" -> after-inner [no]',
      'eu -> order.Fragile',
      'order.Fragile -> after-inner [yes]',
      'order.Fragile -> eu-more [no]',
      'eu-more -> after-inner',
      'after-inner -> done',
      'order.Kind == "b" -> b [yes]',
      'order.Kind == "b" -> done [no]',
      'b -> done',
      'done -> End',
    ])
  })

  it('leaves the outer switch with break Label from an inner switch with no loop between', () => {
    const graph = parseEntry('go_switch_breaks.go', 'labeledNested')
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "a"',
      'order.Kind == "a" -> order.Region == "eu" [yes]',
      'order.Kind == "a" -> order.Kind == "b" [no]',
      'order.Region == "eu" -> eu [yes]',
      'order.Region == "eu" -> after-inner [no]',
      'eu -> order.Fragile',
      'order.Fragile -> done [yes]',
      'order.Fragile -> eu-more [no]',
      'eu-more -> after-inner',
      'after-inner -> done',
      'order.Kind == "b" -> b [yes]',
      'order.Kind == "b" -> done [no]',
      'b -> done',
      'done -> End',
    ])
    assert.deepEqual(breakers(graph), [['order.Fragile', 1]])
  })

  it('leaves the switch with break Label from a loop that is not last in its case', () => {
    const graph = parseEntry('go_switch_breaks.go', 'loopNotLast')
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "scan"',
      'order.Kind == "scan" -> loop: _, rack := range order.Racks [yes]',
      'order.Kind == "scan" -> order.Kind == "other" [no]',
      'loop: _, rack := range order.Racks -> order.Hot',
      'loop: _, rack := range order.Racks -> report [done]',
      'order.Hot -> done [yes]',
      'order.Hot -> probe [no]',
      'probe -> loop: _, rack := range order.Racks [next]',
      'report -> done',
      'order.Kind == "other" -> other [yes]',
      'order.Kind == "other" -> done [no]',
      'other -> done',
      'done -> End',
    ])
  })

  it('leaves a select from an if inside a case', () => {
    const graph = parseEntry('go_switch_breaks.go', 'selectBreak')
    assert.deepEqual(edgeLines(graph), [
      'Start -> <-events',
      '<-events -> event [yes]',
      '<-events -> idle [no]',
      'event -> order.Fragile',
      'order.Fragile -> alert [yes]',
      'order.Fragile -> handle [no]',
      'alert -> done [break]',
      'handle -> done',
      'idle -> done',
      'done -> End',
    ])
  })
})

describe('GoParser fallthrough (DV-55)', () => {
  it('goes on into the first node of the next case', () => {
    const graph = parseEntry('go_switch_breaks.go', 'falls')
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Kind == "gold"',
      'order.Kind == "gold" -> gift [yes]',
      'order.Kind == "gold" -> order.Kind == "silver" [no]',
      'gift -> discount',
      'order.Kind == "silver" -> discount [yes]',
      'order.Kind == "silver" -> order.Kind == "bronze" [no]',
      'discount -> done',
      'order.Kind == "bronze" -> thanks [yes]',
      'order.Kind == "bronze" -> done [no]',
      'thanks -> done',
      'done -> End',
    ])
  })
})

describe('GoParser an else that only returns after an else if call (DV-59)', () => {
  it('keeps the call of the last else if on the path to End', () => {
    const graph = parseEntry('go_switch_breaks.go', 'elseReturns')
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'order.Fragile', 'express', 'check-slot', 'not (check-slot)', 'finish', 'End'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> order.Fragile',
      'order.Fragile -> express [yes]',
      'order.Fragile -> check-slot [no]',
      'express -> finish',
      'check-slot -> not (check-slot)',
      'not (check-slot) -> End [yes]',
      'not (check-slot) -> finish [no]',
      'finish -> End',
    ])
  })
})

describe('GoParser map branch (DV-74)', () => {
  it('names the branch of a map after its first operation and marks it dynamic', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'go_map_branch_name.go'))
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.deepEqual(map?.branches?.map((branch) => [branch.name, branch.dynamic]), [['reserve-item', true]])
  })
})
