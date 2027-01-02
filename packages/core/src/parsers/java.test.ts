import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { JavaParser } from './java.js'
import { buildEdges } from '../graph.js'
import type { WorkflowNode } from '../graph.js'

const parser = new JavaParser()
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('JavaParser', () => {
  it('parses the OrderProcessor example', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    assert.equal(graph.name, 'JavaOrderProcessorOld')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('invoke'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names from string literals', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    const stepLabels = graph.nodes
      .filter((n) => n.kind === 'step')
      .map((n) => n.label)

    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('send-confirmation'))
  })

  it('extracts invoke target', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke)
    assert.equal(invoke.target, 'fulfillment-service')
  })

  it('extracts parallel branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare')
    assert.ok(parallel.branches)
    assert.equal(parallel.branches.length, 2)

    const branchNames = parallel.branches.map((b) => b.name)
    assert.ok(branchNames.includes('reserve-inventory'))
    assert.ok(branchNames.includes('process-payment'))
  })

  it('detects condition with waitForCallback', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.thenCount)

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    const nodesWithLines = graph.nodes.filter((n) => n.sourceLine != null)
    assert.ok(nodesWithLines.length >= 5, `Expected at least 5 nodes with source lines, got ${nodesWithLines.length}`)

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')
    assert.equal(end!.sourceLine, 59, 'End should land on the last statement, not the closing brace')
  })

  it('detects the OpenTelemetry plugin registration', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'OtelPluginExample.java'))

    assert.equal(graph.otel?.mode, 'invocation')
    assert.equal(graph.otel?.source, 'code')
    assert.equal(graph.otel?.sourceLine, 12)
  })

  it('detects the async variants of every durable operation', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DurableAsyncOperations.java'))

    const kinds = graph.nodes.map((n) => n.kind)
    for (const kind of ['step', 'wait', 'invoke', 'runInChildContext', 'map', 'waitForCallback', 'waitForCondition', 'withRetry'] as const) {
      assert.ok(kinds.includes(kind), `Expected kind ${kind}, got ${kinds.join(', ')}`)
    }

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.equal(invoke?.target, 'target')
  })

  it('attaches operations inside child contexts and retry blocks', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'NestedJavaOperations.java'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['child-step', 'child-wait'])

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry)
    assert.deepEqual(retry.children?.map((n) => n.label), ['retry-step'])
  })

  it('generates valid edges', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('throws for non-durable files', () => {
    assert.throws(
      () => parser.parseFile(resolve(fixturesDir, 'order_processor_old.py')),
      /No DurableHandler/
    )
  })

  it('detects DurableFuture.allOf', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const allOf = graph.nodes.find((n) => n.kind === 'promiseAll')
    assert.ok(allOf, 'Should detect DurableFuture.allOf')
  })

  it('detects DurableFuture.anyOf', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const anyOf = graph.nodes.find((n) => n.kind === 'promiseRace')
    assert.ok(anyOf, 'Should detect DurableFuture.anyOf')
    assert.equal(anyOf.label, 'anyOf')
  })

  it('extracts stepSemantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.ok(step, 'Should find validate-order step')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('extracts nestingType from parallel config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.nestingType, 'FLAT')
  })

  it('extracts completionConfig from parallel config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.completionConfig, 'first successful')
  })

  it('extracts tenantId from invoke config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke' && n.target === 'tenant-fulfillment')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('extracts nestingType from map config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should find map node')
    assert.equal(map.nestingType, 'FLAT')
    assert.equal(map.completionConfig, 'all completed')
  })

  it('extracts nestingType from runInChildContext with isVirtual', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext' && n.label === 'isolated-logic')
    assert.ok(child, 'Should find runInChildContext node')
    assert.equal(child.nestingType, 'FLAT')
  })

  it('extracts step name from dotted identifier (comp.name)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DynamicNames.java'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('comp.name'), 'Should extract dotted identifier comp.name')
  })

  it('extracts step name from function call (getName())', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DynamicNames.java'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('getCompName'), 'Should extract function name getCompName')
  })

  it('extracts step name from variable reference', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DynamicNames.java'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('compName'), 'Should extract variable compName')
  })

  it('extracts step names from multi-line calls', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DynamicNames.java'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('multi-line-name'), 'Should extract name from multi-line call')
  })

  it('parses files with nested generics in class declaration', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'NestedGenerics.java'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('nested-generics-step'), 'Should parse nested generics file')
    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('step'))
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'Loops.java'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for for, enhanced for, while and do-while loops', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), [
        'Order order : input.getOrders()',
        'int attempt = 0; attempt < 3; attempt++',
        'String region : regions(input.getRegions())',
        '!isDone()',
        'hasMore(input)',
      ])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('ignored')))
    })

    it('should include a nested condition, its branch and the step after it in the body count', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order.isVip()', 'vip-perk', 'charge'])
    })

    it('should keep a header that contains a call intact', () => {
      assert.equal(loops[2].bodyCount, 1)
      assert.equal(loops[2].label, 'loop: String region : regions(input.getRegions())')
    })

    it('should detect literal iteration counts', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[0].iterations, undefined)
    })

    it('should report source lines for the loop and the steps inside it', () => {
      const lines = Object.fromEntries(graph.nodes.map((n) => [n.label, n.sourceLine]))

      assert.equal(loops[0].sourceLine, 9)
      assert.equal(lines['validate'], 10)
      assert.equal(lines['vip-perk'], 12)
      assert.equal(lines['charge'], 14)
    })

    it('should keep steps after the loops', () => {
      const steps = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
      assert.equal(steps[steps.length - 1], 'finish')
    })

    it('should connect each loop with a back-edge and a done edge', () => {
      for (const loop of loops) {
        assert.ok(graph.edges.some((e) => e.to === loop.id && e.style === 'back'))
        assert.equal(graph.edges.filter((e) => e.from === loop.id && e.label === 'done').length, 1)
      }
    })
  })
})

/** Edges as "from -> to [label]" strings, using node labels (branch nodes included). */
function edgeLines(graph: ReturnType<JavaParser['parseFile']>): string[] {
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

function sourceLinesOf(fileName: string): string[] {
  return readFileSync(resolve(fixturesDir, fileName), 'utf-8').split('\n')
}

describe('JavaParser parallel and map branches', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaParallelBranches.java'))
  const sourceLines = sourceLinesOf('JavaParallelBranches.java')
  const parallel = graph.nodes.find((n) => n.kind === 'parallel')

  it('labels the parallel node from its own name argument', () => {
    assert.equal(parallel?.label, 'run-checks')
    assert.equal(graph.nodes.find((n) => n.kind === 'map')?.label, 'enrich-lines')
  })

  it('resolves method references, block lambdas, expression lambdas and factories', () => {
    assert.deepEqual(parallel?.branches?.map((b) => b.name), ['stock', 'fraud', 'tax', 'audit', 'shipping'])
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [
      ['check-stock'],
      ['load-profile', 'score-fraud'],
      ['compute-tax'],
      ['audit'],
      ['quote-shipping'],
    ])
  })

  it('does not repeat branch steps at the top level', () => {
    const top = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['load-basket', 'finish'])
  })

  it('gives real source lines to resolved branch steps', () => {
    for (const branch of parallel?.branches ?? []) {
      if (branch.name === 'audit') continue
      for (const node of branch.nodes) {
        assert.ok(node.sourceLine, `${node.label} should have a source line`)
        assert.ok(sourceLines[(node.sourceLine ?? 1) - 1].includes(`step("${node.label}"`), node.label)
      }
    }
  })

  it('points an unresolved branch at the method definition', () => {
    const audit = parallel?.branches?.find((b) => b.name === 'audit')
    assert.ok(sourceLines[(audit?.nodes[0].sourceLine ?? 1) - 1].includes('Boolean auditBranch('))
  })

  it('chains the steps inside a branch and joins every branch at the next node', () => {
    const edges = edgeLines(graph)
    assert.ok(edges.includes('load-profile -> score-fraud'))
    assert.ok(edges.includes('check-stock -> enrich-lines'))
    assert.ok(edges.includes('score-fraud -> enrich-lines'))
    assert.ok(edges.includes('quote-shipping -> enrich-lines'))
  })

  it('shows the steps of a map lambda as one dynamic branch', () => {
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.equal(map?.branches?.length, 1)
    assert.equal(map?.branches?.[0].dynamic, true)
    assert.ok(sourceLines[(map?.branches?.[0].nodes[0].sourceLine ?? 1) - 1].includes('lineCtx.step('))
  })

  it('shows the steps inside the branches of the OrderProcessor example', () => {
    const order = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java'))
    const orderParallel = order.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(orderParallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [['reserve'], ['charge']])
    assert.ok(!order.nodes.some((n) => n.label === 'reserve' || n.label === 'charge'))
  })

  it('keeps placeholder branches for lambdas without durable calls', () => {
    const futures = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))
    const futuresParallel = futures.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(futuresParallel?.branches?.map((b) => b.nodes[0].label), ['reserve-inventory', 'process-payment'])
    for (const branch of futuresParallel?.branches ?? []) assert.ok(branch.nodes[0].sourceLine)
  })
})

describe('JavaParser if / else if / else and try / catch', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaElseIfTry.java'))
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'basket.isVip()',
      'basket.getTotal() > 100',
      'not (basket.isGift())',
    ])
  })

  it('sends a catch block that returns to End', () => {
    assert.ok(edges.includes('try -> refund [PaymentException]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('charge -> basket.isVip()'))
  })

  it('lets each if and else if body rejoin at the step after the chain', () => {
    assert.ok(edges.includes('basket.isVip() -> vip-perk [yes]'))
    assert.ok(edges.includes('basket.isVip() -> basket.getTotal() > 100 [no]'))
    assert.ok(edges.includes('basket.getTotal() > 100 -> discount [yes]'))
    assert.ok(edges.includes('basket.getTotal() > 100 -> standard [no]'))
    assert.ok(edges.includes('vip-perk -> not (basket.isGift())'))
    assert.ok(edges.includes('standard -> not (basket.isGift())'))
  })

  it('rejoins after a nested catch chain that ends an else if body', () => {
    assert.ok(edges.includes('try -> notify'))
    assert.ok(edges.includes('try -> log-failure [NotifyException]'))
    assert.ok(edges.includes('try -> log-other [QueueException, TimeoutException]'))
    assert.ok(edges.includes('notify -> not (basket.isGift())'))
    assert.ok(edges.includes('log-failure -> not (basket.isGift())'))
    assert.ok(edges.includes('log-other -> not (basket.isGift())'))
    assert.ok(!edges.includes('log-failure -> standard'))
  })

  it('wraps an else that has durable calls when the if body has none', () => {
    assert.ok(edges.includes('not (basket.isGift()) -> plain-wrap [yes]'))
    assert.ok(edges.includes('not (basket.isGift()) -> finish [no]'))
    assert.ok(edges.includes('plain-wrap -> finish'))
  })

  it('keeps every node reachable', () => {
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
  })
})

describe('JavaParser source lines for End', () => {
  it('points End at the start of a multi-line return statement', () => {
    const lines = sourceLinesOf('JavaParallelBranches.java')
    const end = parser.parseFile(resolve(fixturesDir, 'JavaParallelBranches.java')).nodes.find((n) => n.kind === 'end')
    assert.ok(lines[(end?.sourceLine ?? 1) - 1].includes('return new BasketResult('))
  })

  it('points End at the final return of the else if fixture', () => {
    const lines = sourceLinesOf('JavaElseIfTry.java')
    const end = parser.parseFile(resolve(fixturesDir, 'JavaElseIfTry.java')).nodes.find((n) => n.kind === 'end')
    assert.ok(lines[(end?.sourceLine ?? 1) - 1].includes('return new BasketResult("completed"'))
  })
})

describe('step semantics names', () => {
  it('shows old and new SDK names the same way and hides the default', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaStepSemantics.java'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics]),
      [['most-old', 'AtMostOncePerRetry'], ['most-new', 'AtMostOncePerRetry'], ['async', 'AtLeastOnceAsync'], ['least', undefined]],
    )
  })
})

describe('handler-level defaults', () => {
  const stepsOf = (file: string) => {
    const graph = parser.parseFile(resolve(fixturesDir, file))
    const out: Array<{ label: string; stepSemantics?: string; retryStrategy?: string; semanticsExplicit?: boolean }> = []
    const walk = (list: typeof graph.nodes): void => {
      for (const n of list) {
        if (n.kind === 'step') out.push({ label: n.label, stepSemantics: n.stepSemantics, retryStrategy: n.retryStrategy, semanticsExplicit: n.semanticsExplicit })
        if (n.children) walk(n.children)
      }
    }
    walk(graph.nodes)
    return out
  }

  it('hides the deprecated AT_LEAST_ONCE_PER_RETRY name like the default', () => {
    const steps = stepsOf('JavaStepSemanticsDeprecated.java')
    assert.deepEqual(steps.map((s) => [s.label, s.stepSemantics]), [['least-old', undefined]])
  })

  it('applies withDefaultStepSemantics and withDefaultRetryStrategy from createConfiguration()', () => {
    const steps = stepsOf('JavaDefaultSemantics.java')
    assert.deepEqual(
      steps.map((s) => [s.label, s.stepSemantics, s.retryStrategy]),
      [
        ['inherits', 'AtMostOncePerRetry', 'NO_RETRY'],
        ['explicit-least', undefined, 'NO_RETRY'],
        ['explicit-async', 'AtLeastOnceAsync', 'NO_RETRY'],
        ['nested', 'AtMostOncePerRetry', 'NO_RETRY'],
      ],
    )
  })

  it('keeps an explicit AT_LEAST_ONCE step on the default and strips the marker', () => {
    const steps = stepsOf('JavaDefaultSemantics.java')
    assert.ok(steps.every((s) => s.semanticsExplicit === undefined))
    assert.equal(steps.find((s) => s.label === 'explicit-least')?.stepSemantics, undefined)
  })

  it('reads deprecated default names, a lambda strategy and an explicit deprecated AT_LEAST_ONCE_PER_RETRY', () => {
    const steps = stepsOf('JavaDefaultsDeprecated.java')
    assert.deepEqual(
      steps.map((s) => [s.label, s.stepSemantics, s.retryStrategy]),
      [['inherits', 'AtMostOncePerRetry', 'custom'], ['explicit-old', undefined, 'custom']],
    )
  })

  it('leaves steps alone when the handler sets no defaults', () => {
    const steps = stepsOf('JavaStepSemantics.java')
    assert.ok(steps.every((s) => s.retryStrategy === undefined))
  })
})

describe('JavaParser handler defaults and unreadable options', () => {
  it('keeps a default off steps that set their own retry or take a config it cannot read', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaDefaultSemanticsOpaque.java'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['inherits', 'AtMostOncePerRetry', 'NO_RETRY'],
        ['own-retry', 'AtMostOncePerRetry', 'DEFAULT'],
        ['config-variable', undefined, undefined],
      ],
    )
    assert.ok(!JSON.stringify(graph).includes('Explicit'))
  })
})

describe('JavaParser combinators', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'Combinators.java'))
  const combinators = graph.nodes.filter((n) => n.kind === 'promiseAll' || n.kind === 'promiseRace')
  const branchNames = (node: (typeof combinators)[number]) => node.branches?.map((b) => b.name)
  const sequenceLabels = graph.nodes.map((n) => n.label)

  it('emits allOf as promiseAll and anyOf as promiseRace, both without an operation', () => {
    assert.deepEqual(combinators.map((n) => [n.kind, n.label, n.noOperation]), [
      ['promiseAll', 'allOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseRace', 'anyOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseAll', 'allOf', true],
      ['promiseRace', 'anyOf', true],
    ])
    assert.ok(!graph.nodes.some((n) => n.kind === 'promiseAny'))
    for (const node of combinators) assert.equal(node.completionConfig, undefined)
  })

  it('reads members assigned to variables, in argument order', () => {
    assert.deepEqual(branchNames(combinators[0]), ['order', 'inventory', 'shipping'])
    assert.deepEqual(combinators[0].branches?.map((b) => b.nodes[0].kind), ['runInChildContext', 'step', 'invoke'])
    assert.equal(combinators[0].branches?.[2].nodes[0].target, 'shipping-service')
    assert.ok(combinators[0].branches?.every((b) => !b.dynamic && b.nodes.length === 1))
  })

  it('keeps the children of a child-context member', () => {
    const order = combinators[0].branches?.[0].nodes[0]
    assert.deepEqual(order?.children?.map((n) => n.label), ['reserve-stock'])
  })

  it('reads inline members from an argument list that wraps over several lines', () => {
    assert.deepEqual(branchNames(combinators[1]), ['charge-card', 'settle-delay', 'bank-approval'])
    assert.deepEqual(combinators[1].branches?.map((b) => b.nodes[0].kind), ['step', 'wait', 'waitForCallback'])
    assert.deepEqual(combinators[1].branches?.map((b) => b.nodes[0].sourceLine), [29, 30, 31])
    assert.equal(combinators[1].sourceLine, 28)
  })

  it('reads List.of and Arrays.asList of named futures', () => {
    assert.deepEqual(branchNames(combinators[2]), ['send-email', 'send-sms'])
    assert.deepEqual(branchNames(combinators[4]), ['send-push', 'send-slack'])
  })

  it('reads anyOf members', () => {
    assert.deepEqual(branchNames(combinators[3]), ['primary-carrier', 'backup-carrier'])
  })

  it('removes members from the sequence and keeps the nodes around them in order', () => {
    for (const label of ['order', 'inventory', 'shipping', 'charge-card', 'send-email', 'primary-carrier', 'send-push', 'print-label']) {
      assert.ok(!sequenceLabels.includes(label), `${label} should only be in a branch`)
    }
    const order = graph.nodes.map((n) => n.id)
    const audit = graph.nodes.find((n) => n.label === 'audit-start')
    const first = combinators[0]
    assert.ok(order.indexOf(audit!.id) < order.indexOf(first.id))
    assert.ok(order.indexOf(graph.nodes.find((n) => n.label === 'validate-order')!.id) < order.indexOf(audit!.id))
  })

  it('reads a stream map, inline or through a variable, as one dynamic branch', () => {
    assert.deepEqual(combinators[5].branches?.map((b) => [b.name, b.dynamic]), [['price-?', true]])
    assert.deepEqual(combinators[6].branches?.map((b) => [b.name, b.dynamic]), [['tax-?', true]])
    assert.ok(!sequenceLabels.includes('price-?'))
    assert.ok(!sequenceLabels.includes('tax-?'))
  })

  it('reads a list filled by a loop as one dynamic branch, and drops the loop that only filled it (DV-58)', () => {
    assert.deepEqual(combinators[7].branches!.map((b) => ({ name: b.name, dynamic: b.dynamic, nodes: b.nodes.map((n) => n.label) })), [
      { name: 'score-?', dynamic: true, nodes: ['score-?'] },
    ])
    assert.equal(sequenceLabels.includes('score-?'), false)
    assert.equal(graph.nodes.some((n) => n.kind === 'loop'), false)
  })

  it('leaves out a member it cannot resolve and keeps the ones it can', () => {
    assert.deepEqual(branchNames(combinators[8]), ['print-label'])
  })

  it('reads a statically imported allOf only when the file imports it', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'java-combinators-'))
    const body = (imports: string) => `${imports}
public class Notify extends DurableHandler<Order, String> {
    public String handleRequest(Order order, DurableContext ctx) {
        var mail = ctx.stepAsync("mail", Void.class, c -> null);
        var text = ctx.stepAsync("text", Void.class, c -> null);
        allOf(mail, text);
        return "ok";
    }
}`
    const withImport = resolve(dir, 'Notify.java')
    writeFileSync(withImport, body('import static software.amazon.lambda.durable.DurableFuture.allOf;'))
    const imported = parser.parseFile(withImport).nodes.find((n) => n.kind === 'promiseAll')
    assert.deepEqual(imported?.branches?.map((b) => b.name), ['mail', 'text'])
    assert.equal(imported?.label, 'allOf')

    const without = resolve(dir, 'Other.java')
    writeFileSync(without, body('').replace('Notify', 'Other'))
    const other = parser.parseFile(without)
    assert.ok(!other.nodes.some((n) => n.kind === 'promiseAll'))
    rmSync(dir, { recursive: true })
  })

  it('turns the futures of OrderProcessorFutures into branches', () => {
    const futures = parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))
    const all = futures.nodes.find((n) => n.kind === 'promiseAll')
    const race = futures.nodes.find((n) => n.kind === 'promiseRace')
    assert.deepEqual(all?.branches?.map((b) => b.name), ['async-validate', 'async-fulfillment'])
    assert.deepEqual(race?.branches?.map((b) => b.name), ['any-fulfillment'])
    const labels = futures.nodes.map((n) => n.label)
    assert.ok(!labels.includes('async-validate') && !labels.includes('any-fulfillment'))
  })
})

describe('JavaParser combinator members from enclosing blocks', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaCombinatorBlocks.java'))
  const combinators = graph.nodes.filter((n) => n.kind === 'promiseAll' || n.kind === 'promiseRace')
  const branchNames = (node: (typeof combinators)[number]) => node.branches?.map((b) => b.name)
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
  const edge = (from: string, to: string) => graph.edges.find((e) => e.from === from && e.to === to)

  it('takes outer members into a combinator inside try/catch and keeps the edges', () => {
    assert.deepEqual(branchNames(combinators[0]), ['charge', 'notify'])
    const sequence = graph.nodes.filter((n) => n.id !== 'node_start' && n.id !== 'node_end')
    assert.deepEqual(
      sequence.slice(0, 5).map((n) => n.label),
      ['start', 'try', 'allOf', 'compensate', 'input.isEmpty()'],
    )
    const tryNode = sequence[1]
    assert.equal(tryNode.kind, 'try')
    assert.equal(tryNode.bodyCount, 1)
    assert.deepEqual(tryNode.catches?.map((c) => [c.label, c.count]), [['RuntimeException', 1]])
    const [charge, notify] = combinators[0].branches!.map((b) => b.nodes[0].id)
    assert.ok(edge(tryNode.id, combinators[0].id))
    assert.ok(edge(combinators[0].id, charge) && edge(combinators[0].id, notify))
    assert.ok(edge(charge, sequence[4].id) && edge(notify, sequence[4].id))
    assert.equal(edge(tryNode.id, byLabel('compensate').id)?.label, 'RuntimeException')
    assert.ok(edge(byLabel('compensate').id, sequence[4].id))
  })

  it('takes outer members into a combinator inside an if', () => {
    assert.equal(combinators[1].kind, 'promiseRace')
    assert.deepEqual(branchNames(combinators[1]), ['audit', 'index'])
    const cond = graph.nodes.find((n) => n.label === 'input.isEmpty()')!
    assert.equal(cond.thenCount, 1)
    assert.equal(edge(cond.id, combinators[1].id)?.label, 'yes')
    assert.ok(graph.nodes.indexOf(cond) + 1 === graph.nodes.indexOf(combinators[1]))
    assert.ok(!graph.nodes.some((n) => n.label === 'audit' || n.label === 'index'))
  })

  it('prefers the nearest declaration and ignores sibling blocks', () => {
    assert.deepEqual(branchNames(combinators[2]), ['block-pick'])
    assert.deepEqual(branchNames(combinators[3]), ['outer-pick'])
    assert.ok(!graph.nodes.some((n) => n.label === 'block-pick' || n.label === 'outer-pick'))
  })

  it('leaves a member started in a loop unresolved', () => {
    const unresolved = combinators[4]
    assert.equal(unresolved.branches, undefined)
    const loop = graph.nodes.find((n) => n.kind === 'loop')!
    assert.equal(loop.bodyCount, 1)
    assert.ok(graph.nodes.some((n) => n.label === 'in-loop'))
    const tryNode = graph.nodes[graph.nodes.indexOf(unresolved) - 1]
    assert.equal(tryNode.kind, 'try')
    assert.ok(edge(loop.id, tryNode.id))
    assert.ok(edge(tryNode.id, unresolved.id))
  })

  it('mixes an outer member with an inline one', () => {
    assert.deepEqual(branchNames(combinators[5]), ['outer-one', 'inline-one'])
    const tryNode = graph.nodes.find((n) => n.kind === 'try' && (n.sourceLine ?? 0) < (combinators[5].sourceLine ?? 0) && graph.nodes.indexOf(n) + 1 === graph.nodes.indexOf(combinators[5]))!
    assert.equal(tryNode.bodyCount, 1)
    assert.equal(edge(tryNode.id, combinators[5].id)?.label, undefined)
    assert.equal(edge(tryNode.id, byLabel('mixed-failed').id)?.label, 'RuntimeException')
    assert.ok(edge(byLabel('mixed-failed').id, byLabel('finish').id))
  })

})

describe('JavaParser published samples (aws-samples/serverless-patterns)', () => {
  const published = resolve(
    fixturesDir,
    'published/serverless-patterns/lambda-durable-patterns/java/sam/durable-functions-sam/durable-functions/src/main/java/com/amazonaws/samples/durable',
  )
  const labels = (nodes: { label: string }[]) => nodes.map((node) => node.label)
  const edgeOf = (graph: ReturnType<typeof parser.parseFile>, from: string, to: string) =>
    graph.edges.find((e) => e.from === from && e.to === to)

  it('draws the operations of the helper methods a child context calls (DV-4)', () => {
    const graph = parser.parseFile(resolve(published, 'suborchestration/OrderFulfillmentHandler.java'))
    // The first two are started together (DV-3), so they are the branches of one node.
    const together = graph.nodes.find((n) => n.startedTogether)!
    const children = [
      ...together.branches!.flatMap((branch) => branch.nodes),
      ...graph.nodes.filter((n) => n.kind === 'runInChildContext'),
    ]
    assert.deepEqual(children.map((n) => n.label), [
      'payment-workflow', 'inventory-workflow', 'shipping-workflow', 'notification-workflow',
    ])
    assert.deepEqual(labels(children[0].children ?? []), ['authorize-card', 'fraud-check-delay', 'fraud-check', 'capture-payment'])
    assert.deepEqual(labels(children[1].children ?? []), ['check-availability', 'reserve-stock'])
    assert.deepEqual(labels(children[2].children ?? []), ['create-shipping-label', 'schedule-pickup', 'generate-tracking'])
    assert.deepEqual(labels(children[3].children ?? []), ['send-order-confirmation', 'send-shipping-notification', 'notification-summary'])
    // The helper operations are inside the children, not also on the main path.
    assert.ok(!graph.nodes.some((n) => n.label === 'authorize-card'))
  })

  it('draws the operation in the ternary as a condition (DV-27)', () => {
    const graph = parser.parseFile(resolve(published, 'suborchestration/OrderFulfillmentHandler.java'))
    const [, cond, generate, validate] = graph.nodes
    assert.equal(cond.kind, 'condition')
    assert.equal(cond.label, 'not (event.containsKey("orderId"))')
    assert.equal(generate.label, 'generate-order-id')
    assert.equal(edgeOf(graph, cond.id, generate.id)?.label, 'yes')
    assert.equal(edgeOf(graph, cond.id, validate.id)?.label, 'no')
    assert.ok(edgeOf(graph, generate.id, validate.id))
  })

  it('draws the ternary in the other handlers too (DV-27)', () => {
    for (const file of ['monitoring/JobMonitorHandler.java', 'humaninteraction/ApprovalWorkflowHandler.java']) {
      const graph = parser.parseFile(resolve(published, file))
      const cond = graph.nodes[1]
      assert.equal(cond.kind, 'condition', file)
      assert.match(cond.label, /^not \(event\.containsKey\("\w+"\)\)$/)
      assert.match(graph.nodes[2].label, /^generate-/)
    }
    const processor = parser.parseFile(resolve(
      fixturesDir,
      'published/serverless-patterns/lambda-durable-order-workflow/java/cdk/src/main/java/com/example/OrderProcessor.java',
    ))
    assert.deepEqual(processor.nodes.map((n) => [n.kind, n.label]), [
      ['start', 'Start'],
      ['condition', 'not (input.containsKey("orderId"))'],
      ['step', 'generate-order-id'],
      ['step', 'validate-order'],
      ['step', 'reserve-inventory'],
      ['step', 'process-payment'],
      ['wait', 'warehouse-processing'],
      ['step', 'confirm-shipment'],
      ['end', 'End'],
    ])
  })

  it('draws no checks from inside a step function (DV-22)', () => {
    const chaining = parser.parseFile(resolve(published, 'chaining/OrderProcessingHandler.java'))
    assert.deepEqual(labels(chaining.nodes), [
      'Start', 'validate-order', 'reserve-inventory', 'process-payment', 'ship-order', 'notify-customer', 'End',
    ])
    assert.equal(chaining.edges.length, 6)
    assert.ok(chaining.edges.every((e) => e.label === undefined))

    const batch = parser.parseFile(resolve(published, 'mapprocessing/BatchDataProcessorHandler.java'))
    const map = batch.nodes.find((n) => n.kind === 'map')!
    assert.deepEqual(labels(map.branches?.[0].nodes ?? []), ['validate-?', 'transform-?', 'store-?'])
    assert.ok(!batch.nodes.some((n) => n.kind === 'condition'))
  })

  it('draws no checks from a retry strategy, a wait strategy or a condition check (DV-22)', () => {
    const monitor = parser.parseFile(resolve(published, 'monitoring/JobMonitorHandler.java'))
    assert.ok(monitor.nodes.some((n) => n.label === 'poll-job-status'))
    assert.deepEqual(monitor.nodes.filter((n) => n.kind === 'condition').map((n) => n.label), ['not (event.containsKey("jobId"))'])

    const payment = parser.parseFile(resolve(published, 'errorhandling/ResilientPaymentHandler.java'))
    assert.deepEqual(
      payment.nodes.filter((n) => n.kind === 'try').flatMap((n) => n.catches?.map((c) => c.label) ?? []),
      ['StepInterruptedException', 'StepFailedException, PaymentGatewayException', 'StepFailedException, InventoryUnavailableException'],
    )
    assert.ok(!payment.nodes.some((n) => n.kind === 'condition'))
    assert.deepEqual(
      payment.nodes.filter((n) => n.kind === 'step').map((n) => n.label),
      ['validate-payment', 'charge-payment', 'check-payment-status', 'reserve-inventory', 'refund-payment'],
    )
  })
})

describe('JavaParser helper methods', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaHelperMethods.java'))
  const child = (label: string) => graph.nodes.find((n) => n.label === label)!

  it('follows a helper that returns a generic type into a child context', () => {
    assert.deepEqual(child('pay').children?.map((n) => n.label), ['authorize', 'capture'])
  })

  it('follows a helper called from a block lambda, and a helper that calls another helper', () => {
    assert.deepEqual(child('ship').children?.map((n) => n.label), ['pack', 'label'])
  })

  it('follows a helper called straight from the handler, once', () => {
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label),
      ['audit', 'finish'],
    )
  })
})

describe('JavaParser checks inside step functions and strategies', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaStepChecks.java'))

  it('keeps only the condition in the handler flow', () => {
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label),
      ['input.containsKey("notify")'],
    )
  })

  it('still reads operations in a lambda that uses the context', () => {
    assert.ok(graph.nodes.some((n) => n.label === 'each'))
    assert.deepEqual(
      graph.nodes.map((n) => n.label),
      ['Start', 'validate', 'poll', 'input.containsKey("notify")', 'notify', 'loop: item : items', 'each', 'End'],
    )
  })
})

describe('JavaParser ternary operations', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaTernary.java'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
  const edge = (from: string, to: string) => graph.edges.find((e) => e.from === from && e.to === to)

  it('draws an operation in the else branch under the negated condition', () => {
    const cond = byLabel('not (input.containsKey("id"))')
    assert.equal(edge(cond.id, byLabel('generate-id').id)?.label, 'yes')
    assert.equal(edge(cond.id, byLabel('input.isEmpty()').id)?.label, 'no')
  })

  it('draws an operation in the then branch under the condition', () => {
    const cond = byLabel('input.isEmpty()')
    assert.equal(cond.thenCount, 1)
    assert.equal(edge(cond.id, byLabel('default-mode').id)?.label, 'yes')
    assert.equal(edge(cond.id, byLabel('input.containsKey("eu")').id)?.label, 'no')
  })

  it('draws operations in both branches with one condition', () => {
    const cond = byLabel('input.containsKey("eu")')
    assert.equal(graph.nodes.filter((n) => n.kind === 'condition' && n.label.includes('eu')).length, 1)
    assert.equal(edge(cond.id, byLabel('eu-region').id)?.label, 'yes')
    assert.equal(edge(cond.id, byLabel('us-region').id)?.label, 'no')
    assert.equal(edge(byLabel('eu-region').id, byLabel('last').id)?.from, byLabel('eu-region').id)
    assert.equal(edge(byLabel('eu-region').id, byLabel('us-region').id), undefined)
  })

  it('leaves a wildcard and a ternary in a call argument alone', () => {
    assert.equal(graph.nodes.filter((n) => n.kind === 'condition').length, 3)
  })
})

describe('JavaParser try blocks that return', () => {
  it('sends the try path to End and the error path into the catch', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaTryReturns.java'))
    const find = (label: string) => graph.nodes.find((n) => n.label === label)!
    const tryNode = graph.nodes.find((n) => n.kind === 'try')!
    const end = graph.nodes.find((n) => n.kind === 'end')!
    assert.ok(graph.edges.find((e) => e.from === find('resolve-incident').id && e.to === end.id))
    assert.equal(graph.edges.find((e) => e.from === tryNode.id && e.to === find('resolve-unacknowledged').id)?.label, 'CallbackException')
    // The operation that only runs from the catch has no edge from the try's operation.
    assert.equal(graph.edges.find((e) => e.from === find('resolve-incident').id && e.to === find('resolve-unacknowledged').id), undefined)
  })

  it('connects a catch that only returns to the flow', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaTryReturnsGuard.java'))
    const tryNode = graph.nodes.find((n) => n.kind === 'try')!
    const end = graph.nodes.find((n) => n.kind === 'end')!
    assert.equal(graph.edges.find((e) => e.from === tryNode.id && e.to === end.id)?.label, 'StepFailedException')
    assert.ok(!graph.nodes.some((n) => n.kind === 'condition'))
  })

  it('draws no decision for a try with no durable work inside', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaTryNoDurable.java'))
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'work', 'End'])
  })
})

describe('JavaParser continue and break in loops', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLoopJumps.java'))
  const find = (label: string) => graph.nodes.find((n) => n.label === label)!
  const edgeBetween = (from: string, to: string) => graph.edges.find((e) => e.from === from && e.to === to)
  const loops = graph.nodes.filter((n) => n.kind === 'loop')

  it('sends a guard continue back to the loop header', () => {
    const guard = graph.nodes.find((n) => n.label === 'order.isCancelled()')!
    assert.equal(guard.thenExits, true)
    assert.equal(guard.loopJump, 'continue')
    assert.equal(edgeBetween(guard.id, loops[0].id)?.label, 'yes')
    assert.equal(graph.edges.some((e) => e.from === guard.id && e.to === graph.nodes.find((n) => n.kind === 'end')!.id), false)
  })

  it('sends a guard break to whatever follows the loop', () => {
    const guard = graph.nodes.find((n) => n.label === 'order.isPoisoned()')!
    assert.equal(guard.loopJump, 'break')
    assert.equal(edgeBetween(guard.id, loops[1].id)?.label, 'yes')
    assert.equal(edgeBetween(guard.id, find('charge').id)?.label, 'no')
  })

  it('sends a branch that works and then continues back to the loop header', () => {
    const refresh = find('refresh')
    assert.equal(refresh.loopJump, 'continue')
    assert.ok(edgeBetween(refresh.id, loops[1].id))
    assert.equal(edgeBetween(refresh.id, find('ship').id), undefined)
  })

  it('sends a branch that works and then breaks past the loop', () => {
    const quarantine = find('quarantine')
    assert.equal(quarantine.loopJump, 'break')
    assert.equal(edgeBetween(quarantine.id, find('ship').id), undefined)
    assert.ok(graph.edges.some((e) => e.from === quarantine.id && e.to !== loops[1].id && e.to !== find('ship').id))
  })

  it('draws a continue in a loop inside a child context', () => {
    const child = find('batch')
    const inner = child.children!
    const loop = inner.find((n) => n.kind === 'loop')!
    const guard = inner.find((n) => n.label === 'skipThis()')!
    assert.equal(guard.loopJump, 'continue')
    const edges = buildEdges(inner)
    assert.equal(edges.find((e) => e.from === guard.id && e.to === loop.id)?.label, 'yes')
  })

  it('does not treat a break in a switch as a loop break', () => {
    const quick = graph.nodes.find((n) => n.label === 'quick()')
    assert.equal(quick?.loopJump, undefined)
  })

  it('keeps the steps after the loops', () => {
    assert.ok(find('finish'))
  })
})

describe('JavaParser try blocks (DV-38)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaTryBlocks.java'))
  // A try node is named after the first operation in its block.
  const nameOf = (nodes: typeof graph.nodes) => new Map(nodes.map((n, i) => [
    n.id, n.kind === 'try' ? `try:${nodes[i + 1].label}` : n.kind === 'start' ? 'Start' : n.kind === 'end' ? 'End' : n.label,
  ]))
  const edgeStrings = (nodes: typeof graph.nodes, edges: typeof graph.edges) => {
    const names = nameOf(nodes)
    return edges.map((e) => `${names.get(e.from)}>${names.get(e.to)}${e.label ? `:${e.label}` : ''}`)
  }
  const tryOf = (first: string) => graph.nodes.find((n) => n.kind === 'try' && graph.nodes[graph.nodes.indexOf(n) + 1].label === first)!
  const catchesOf = (first: string) => tryOf(first).catches!.map((c) => [c.label, c.count, c.exits ?? false, c.loopJump ?? null])
  const node = (label: string) => graph.nodes.find((n) => n.label === label)!

  it('draws every edge of the fixture', () => {
    assert.deepEqual(edgeStrings(graph.nodes, graph.edges), [
      'Start>try:load',
      'try:load>load',
      'try:load>reject:ValidationException',
      'load>validate',
      'validate>try:charge',
      'reject>try:charge',
      'try:charge>charge',
      'try:charge>refund:PaymentException',
      'charge>try:reserve',
      'refund>End',
      'try:reserve>reserve',
      'try:reserve>End:IllegalStateException',
      'reserve>try:notify',
      'try:notify>notify',
      'try:notify>try:sync:Exception',
      'notify>try:sync',
      'try:sync>sync',
      'try:sync>fallback:TimeoutException, CallbackException',
      'try:sync>order.isDryRun():RuntimeException',
      'sync>order.isDryRun()',
      'fallback>order.isDryRun()',
      'order.isDryRun()>try:simulate:yes',
      'order.isDryRun()>try:ship:no',
      'try:simulate>simulate',
      'try:simulate>simulate-failed:SimulationException',
      'simulate>End',
      'simulate-failed>try:ship',
      'try:ship>ship',
      'try:ship>reroute:ShippingException',
      'ship>release',
      'reroute>release',
      'release>loop: Item item : order.getItems()',
      'loop: Item item : order.getItems()>try:pack',
      'loop: Item item : order.getItems()>audit:done',
      'try:pack>pack',
      'try:pack>flag-item:PackingException',
      'pack>label',
      'flag-item>loop: Item item : order.getItems():next',
      'label>loop: Item item : order.getItems():next',
      'audit>try:outer',
      'try:outer>outer',
      'try:outer>outer-fix:OuterException',
      'outer>try:inner',
      'try:inner>inner',
      'try:inner>inner-fix:InnerException',
      'inner>on AuditException',
      'inner-fix>on AuditException',
      'outer-fix>on AuditException',
      'on AuditException>audit-fallback:yes',
      'on AuditException>End:no',
      'audit-fallback>End',
    ])
  })

  it('draws one catch with work as an error edge from the try', () => {
    assert.equal(tryOf('load').bodyCount, 2)
    assert.deepEqual(catchesOf('load'), [['ValidationException', 1, false, null]])
    assert.equal(graph.edges.find((e) => e.from === tryOf('load').id && e.to === node('reject').id)?.label, 'ValidationException')
  })

  it('ends the run after a catch that works and rethrows', () => {
    assert.equal(node('refund').exits, true)
    assert.deepEqual(catchesOf('charge'), [['PaymentException', 1, false, null]])
  })

  it('sends an empty catch that rethrows to End, and one that swallows past the try', () => {
    assert.deepEqual(catchesOf('reserve'), [['IllegalStateException', 0, true, null]])
    assert.deepEqual(catchesOf('notify'), [['Exception', 0, false, null]])
  })

  it('joins the types of a multi-catch and keeps one clause per catch', () => {
    assert.deepEqual(catchesOf('sync'), [['TimeoutException, CallbackException', 1, false, null], ['RuntimeException', 0, false, null]])
  })

  it('marks the last node of a try block that returns', () => {
    assert.equal(node('simulate').exits, true)
    assert.equal(node('simulate-failed').exits, undefined)
  })

  it('follows a try with the finally nodes, unmarked', () => {
    assert.equal(tryOf('ship').bodyCount, 1)
    assert.equal(node('release').exits, undefined)
    assert.ok(graph.edges.some((e) => e.from === node('ship').id && e.to === node('release').id))
    assert.ok(graph.edges.some((e) => e.from === node('reroute').id && e.to === node('release').id))
  })

  it('draws a continue in a catch back to the loop', () => {
    const loop = graph.nodes.find((n) => n.kind === 'loop')!
    assert.equal(loop.bodyCount, 4)
    assert.equal(node('flag-item').loopJump, 'continue')
    assert.equal(node('flag-item').exits, true)
  })

  it('draws a try inside a child context', () => {
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')!
    assert.deepEqual(child.children!.map((n) => n.kind === 'try' ? `try:${n.bodyCount}:${n.catches![0].label}` : n.label), [
      'try:1:AuditException', 'audit-write', 'audit-retry',
    ])
    assert.deepEqual(edgeStrings(child.children!, buildEdges(child.children!)), [
      'try:audit-write>audit-write',
      'try:audit-write>audit-retry:AuditException',
    ])
  })

  it('counts a nested try in the bodyCount of the try around it', () => {
    assert.equal(tryOf('outer').bodyCount, 4)
    assert.deepEqual(catchesOf('outer'), [['OuterException', 1, false, null]])
    assert.deepEqual(catchesOf('inner'), [['InnerException', 1, false, null]])
  })

  it('keeps a catch with work as an "on" condition when the try has no durable work', () => {
    const cond = graph.nodes.find((n) => n.label === 'on AuditException')!
    assert.equal(cond.kind, 'condition')
    assert.equal(cond.thenCount, 1)
    assert.equal(graph.nodes.filter((n) => n.kind === 'try').length, 10)
  })

  it('draws the published ResilientPaymentHandler with error edges from the try', () => {
    const published = parser.parseFile(resolve(
      fixturesDir,
      'published/serverless-patterns/lambda-durable-patterns/java/sam/durable-functions-sam/durable-functions/src/main/java/com/amazonaws/samples/durable/errorhandling/ResilientPaymentHandler.java',
    ))
    assert.deepEqual(edgeStrings(published.nodes, published.edges), [
      'Start>validate-payment',
      'validate-payment>try:charge-payment',
      'try:charge-payment>charge-payment',
      'try:charge-payment>check-payment-status:StepInterruptedException',
      'try:charge-payment>End:StepFailedException, PaymentGatewayException',
      'charge-payment>try:reserve-inventory',
      'check-payment-status>End',
      'try:reserve-inventory>reserve-inventory',
      'try:reserve-inventory>refund-payment:StepFailedException, InventoryUnavailableException',
      'reserve-inventory>End',
      'refund-payment>End',
    ])
  })

  it('draws a try-with-resources as a try', () => {
    const resources = parser.parseFile(resolve(fixturesDir, 'JavaTryWithResources.java'))
    const tryNode = resources.nodes.find((n) => n.kind === 'try')!
    assert.ok(tryNode.bodyCount! >= 1)
    assert.deepEqual(tryNode.catches?.map((c) => [c.label, c.count]), [['Exception', 1]])
    assert.ok(!resources.nodes.some((n) => n.kind === 'condition'))
  })

  it('draws no try node for a try with no catch', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'java-try-'))
    try {
      const file = resolve(dir, 'Closing.java')
      writeFileSync(file, `public class Closing extends DurableHandler<Order, String> {
    public String handleRequest(Order order, DurableContext ctx) {
        try (var resource = open()) {
            ctx.step("use", String.class, c -> "a");
        } finally {
            ctx.step("close", String.class, c -> "b");
        }
        return "ok";
    }
}`)
      const closing = parser.parseFile(file)
      assert.deepEqual(closing.nodes.map((n) => n.label), ['Start', 'use', 'close', 'End'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('JavaParser operations started together (DV-3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaStartedTogether.java'))
  const groups = graph.nodes.filter((node) => node.startedTogether)
  const members = (node: WorkflowNode) =>
    node.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((n) => n.label) }))

  it('draws the whole handler in order, with a group where operations were started together', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'started together', 'ship',
      'started together', 'started together', 'started together', 'started together',
      'inner', 'loop: var line : order.getLines()', 'started together',
      'audit', 'notify', 'fire', 'forget', 'End',
    ])
    assert.equal(groups.length, 6)
  })

  it('draws two child contexts started and then awaited one at a time as one fan-out', () => {
    const node = groups[0]
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.noOperation, true)
    assert.equal(node.label, 'started together')
    assert.equal(node.sourceLine, 12)
    assert.deepEqual(members(node), [
      { name: 'payment', dynamic: false, nodes: ['payment'] },
      { name: 'inventory', dynamic: false, nodes: ['inventory'] },
    ])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].kind), ['runInChildContext', 'runInChildContext'])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].children!.map((n) => n.label)), [['authorize'], ['reserve']])
  })

  it('draws a step, a wait, an invoke and a callback together, awaited in another order', () => {
    const node = groups[1]
    assert.equal(node.sourceLine, 19)
    assert.deepEqual(members(node), [
      { name: 'charge', dynamic: false, nodes: ['charge'] },
      { name: 'cool-down', dynamic: false, nodes: ['cool-down'] },
      { name: 'score', dynamic: false, nodes: ['score'] },
      { name: 'approval', dynamic: false, nodes: ['approval'] },
    ])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].kind), ['step', 'wait', 'invoke', 'createCallback'])
    assert.equal(node.branches![2].nodes[0].target, 'scorer')
  })

  it('draws one operation started early and the step before its await side by side (DV-68)', () => {
    const node = groups[2]
    assert.equal(node.label, 'started together')
    assert.equal(node.sourceLine, 29)
    assert.deepEqual(members(node), [
      { name: 'slow', dynamic: false, nodes: ['slow'] },
      { name: 'prepare', dynamic: false, nodes: ['prepare'] },
    ])
    assert.equal(graph.nodes.some((n) => n.label === 'slow' || n.label === 'prepare'), false)
  })

  it('draws futures passed to allOf as the combinator and not again as a group', () => {
    const node = groups[3]
    // The combinator runs while `extra` runs, so it is the work in between (DV-68).
    assert.deepEqual(members(node).map((branch) => branch.name), ['extra', 'allOf'])
    const all = node.branches![1].nodes[0]
    assert.deepEqual(members(all), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
    ])
    assert.equal(all.startedTogether, undefined)
    assert.equal(groups.some((g) => g.branches!.some((branch) => ['left', 'right'].includes(branch.name))), false)
  })

  it('draws an operation between the starts and the awaits as one more branch of the group (DV-50)', () => {
    const node = groups[4]
    assert.deepEqual(members(node), [
      { name: 'first', dynamic: false, nodes: ['first'] },
      { name: 'second', dynamic: false, nodes: ['second'] },
      { name: 'between', dynamic: false, nodes: ['between'] },
    ])
    assert.equal(graph.nodes.some((n) => n.label === 'between'), false)
  })

  it('draws a group inside a child context and inside a loop body', () => {
    const inner = graph.nodes.find((node) => node.label === 'inner')!
    assert.deepEqual(inner.children!.map((node) => node.label), ['started together'])
    assert.equal(inner.children![0].startedTogether, true)
    assert.deepEqual(members(inner.children![0]), [
      { name: 'inner-one', dynamic: false, nodes: ['inner-one'] },
      { name: 'inner-two', dynamic: false, nodes: ['inner-two'] },
    ])
    assert.deepEqual(members(groups[5]), [
      { name: 'pick', dynamic: false, nodes: ['pick'] },
      { name: 'pack', dynamic: false, nodes: ['pack'] },
    ])
  })

  it('leaves operations awaited only in a branch, or never awaited, as plain nodes', () => {
    for (const label of ['audit', 'notify', 'fire', 'forget']) {
      assert.equal(graph.nodes.find((node) => node.label === label)!.kind, 'step')
    }
  })

  it('connects every branch from the group and to the next operation', () => {
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> payment',
      'payment -> ship',
      'started together -> inventory',
      'inventory -> ship',
      'ship -> started together',
      'started together -> charge',
      'charge -> started together',
      'started together -> cool-down',
      'cool-down -> started together',
      'started together -> score',
      'score -> started together',
      'started together -> approval',
      'approval -> started together',
      'started together -> slow',
      'slow -> started together',
      'started together -> prepare',
      'prepare -> started together',
      'started together -> extra',
      'extra -> started together',
      'started together -> allOf',
      'allOf -> left',
      'left -> started together',
      'allOf -> right',
      'right -> started together',
      'started together -> first',
      'first -> inner',
      'started together -> second',
      'second -> inner',
      'started together -> between',
      'between -> inner',
      'inner -> loop: var line : order.getLines()',
      'loop: var line : order.getLines() -> started together',
      'loop: var line : order.getLines() -> audit [done]',
      'started together -> pick',
      'pick -> loop: var line : order.getLines() [next]',
      'started together -> pack',
      'pack -> loop: var line : order.getLines() [next]',
      'audit -> notify',
      'notify -> fire',
      'fire -> forget',
      'forget -> End',
    ])
  })
})

describe('JavaParser operations started together: overlap and work in between (DV-50)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaStartedOverlap.java'))

  it('closes a group at the last await and joins an operation that overlaps a member', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'started together', 'after-overlap', 'started together', 'd', 'e', 'End',
    ])
    const [overlap, between] = graph.nodes.filter((n) => n.startedTogether)
    assert.deepEqual(overlap.branches!.map((b) => b.nodes.map((n) => n.label)), [['a'], ['b'], ['c']])
    assert.deepEqual(overlap.branches!.map((b) => b.name), ['a', 'b', 'c'])
    // d is awaited before e starts, so the two don't overlap.
    assert.equal(graph.nodes.filter((n) => n.label === 'd' || n.label === 'e').every((n) => n.kind === 'step'), true)
    assert.deepEqual(between.branches!.map((b) => b.name), ['x', 'y', 'mid-one'])
  })

  it('draws the work in between as one chain, with its condition, named after its first operation', () => {
    const between = graph.nodes.filter((n) => n.startedTogether)[1]
    const chain = between.branches![2]
    assert.deepEqual(chain.nodes.map((n) => n.label), ['mid-one', 'order.isRush()', 'mid-rush', 'mid-two'])
    assert.deepEqual(chain.nodes.map((n) => n.kind), ['step', 'condition', 'step', 'step'])
    assert.equal(chain.nodes[1].thenCount, 1)
  })

  it('connects the group to each branch and on to the next operation', () => {
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> a',
      'a -> after-overlap',
      'started together -> b',
      'b -> after-overlap',
      'started together -> c',
      'c -> after-overlap',
      'after-overlap -> started together',
      'started together -> x',
      'x -> d',
      'started together -> y',
      'y -> d',
      'started together -> mid-one',
      'mid-one -> order.isRush()',
      'order.isRush() -> mid-rush [yes]',
      'order.isRush() -> mid-two [no]',
      'mid-rush -> mid-two',
      'mid-two -> d',
      'd -> e',
      'e -> End',
    ])
  })
})

describe('JavaParser a guard between operations started together (DV-3)', () => {
  it('starts a new group after a condition, since the operations after it may not run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaStartedGuard.java'))
    const shape = graph.nodes.map((n) => n.startedTogether ? `together[${n.branches?.map((b) => b.nodes[0].label).join(',')}]` : `${n.kind}:${n.label}`)
    assert.deepEqual(shape.slice(1, 4), ['step:audit', shape[2], 'together[charge,reserve]'])
    assert.equal(graph.nodes[2].kind, 'condition')
  })
})

describe('JavaParser a map whose item function has only a guard (DV-40)', () => {
  it('draws the map with no branch', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaMapGuard.java'))
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'map', 'end'])
    assert.deepEqual(graph.nodes[1].branches, [])
  })
})

/** Edges as "from -> to [label] ~back !error" strings. A label that repeats gets #2, #3 in node order. */
function flowLines(graph: ReturnType<JavaParser['parseFile']>): string[] {
  const names = new Map<string, string>()
  const seen = new Map<string, number>()
  const name = (node: WorkflowNode): void => {
    const count = seen.get(node.label) ?? 0
    seen.set(node.label, count + 1)
    names.set(node.id, count === 0 ? node.label : `${node.label}#${count + 1}`)
    for (const branch of node.branches ?? []) branch.nodes.forEach(name)
  }
  graph.nodes.forEach(name)
  return graph.edges.map((edge) =>
    `${names.get(edge.from)} -> ${names.get(edge.to)}${edge.label ? ` [${edge.label}]` : ''}${edge.style === 'back' ? ' ~back' : ''}${edge.toError ? ' !error' : ''}`)
}

function flowNodes(graph: ReturnType<JavaParser['parseFile']>): string[] {
  return graph.nodes.map((node) => node.label)
}

describe('JavaParser a throw inside a try block goes to the catch (DV-47)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaThrowInTry.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'order.isBad()', 'reserve', 'order.isRisky()', 'review', 'not (order.isOk())', 'charge', 'ship', 'compensate', 'try', 'try', 'inner', 'middle', 'outer-recover', 'order.isBroken()', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> order.isBad()',
      'try -> compensate [IllegalStateException]',
      'order.isBad() -> try [yes] !error',
      'order.isBad() -> reserve [no]',
      'reserve -> order.isRisky()',
      'order.isRisky() -> review [yes]',
      'order.isRisky() -> not (order.isOk()) [no]',
      'review -> try !error',
      'not (order.isOk()) -> try [yes] !error',
      'not (order.isOk()) -> charge [no]',
      'charge -> ship',
      'ship -> try#2',
      'compensate -> try#2',
      'try#2 -> try#3',
      'try#2 -> outer-recover [RuntimeException]',
      'try#3 -> inner',
      'try#3 -> try#2 [IllegalStateException] !error',
      'inner -> middle',
      'middle -> order.isBroken()',
      'outer-recover -> order.isBroken()',
      'order.isBroken() -> End [yes]',
      'order.isBroken() -> finish [no]',
      'finish -> End',
    ])
  })

  it('marks the guard, the branch end and the else that throw', () => {
    const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
    assert.equal(byLabel('order.isBad()').throws, true)
    assert.equal(byLabel('order.isBad()').thenExits, true)
    assert.equal(byLabel('review').throws, true)
    assert.equal(byLabel('review').exits, true)
    const elseThrow = byLabel('not (order.isOk())')
    assert.equal(elseThrow.thenExits, true)
    assert.equal(elseThrow.throws, true)
    assert.equal(byLabel('order.isBroken()').throws, true)
  })

  it('sends a rethrow from an inner catch to the outer try, and a throw outside a try to End', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('try#3 -> try#2 [IllegalStateException] !error'))
    assert.ok(lines.includes('order.isBroken() -> End [yes]'))
    assert.equal(graph.edges.filter((edge) => edge.toError).length, 4)
  })
})

describe('JavaParser a branch that ends after an if, a loop or a try (DV-48)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaBranchEnds.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.isPrepaid()', 'mark-paid', 'order.isRush()', 'expedite', 'try', 'load', 'order.isLarge()', 'split', 'recover', 'loop: String line : order.getLines()', 'restore', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.isPrepaid()',
      'order.isPrepaid() -> mark-paid [yes]',
      'order.isPrepaid() -> try [no]',
      'mark-paid -> order.isRush()',
      'order.isRush() -> expedite [yes]',
      'order.isRush() -> End [no]',
      'expedite -> End',
      'try -> load',
      'try -> recover [IllegalStateException]',
      'load -> order.isLarge()',
      'order.isLarge() -> split [yes]',
      'order.isLarge() -> End [no]',
      'split -> End',
      'recover -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> restore',
      'loop: String line : order.getLines() -> End [done]',
      'restore -> loop: String line : order.getLines() [next] ~back',
    ])
  })

  it('ends every way out of the if, the loop and the block before the return or throw', () => {
    const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
    assert.equal(byLabel('expedite').exits, true)
    assert.equal(byLabel('order.isRush()').elseReturns, true)
    assert.equal(byLabel('split').exits, true)
    assert.equal(byLabel('order.isLarge()').elseReturns, true)
    const loop = graph.nodes.find((n) => n.kind === 'loop')!
    assert.equal(loop.doneExits, true)
    assert.equal(loop.throws, true)
  })
})

describe('JavaParser a continue or break after an if or a loop (DV-48)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaBranchJumps.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String line : order.getLines()', 'check', 'order.isStale()', 'refresh', 'order.isBroken()', 'quarantine', 'order.isDone()', 'loop: String part : order.getParts()', 'close', 'pack', 'ship', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> check',
      'loop: String line : order.getLines() -> ship [done]',
      'check -> order.isStale()',
      'order.isStale() -> refresh [yes]',
      'order.isStale() -> order.isDone() [no]',
      'refresh -> order.isBroken()',
      'order.isBroken() -> quarantine [yes]',
      'order.isBroken() -> loop: String line : order.getLines() [no] ~back',
      'quarantine -> loop: String line : order.getLines() [next] ~back',
      'order.isDone() -> loop: String part : order.getParts() [yes]',
      'order.isDone() -> pack [no]',
      'loop: String part : order.getParts() -> close',
      'loop: String part : order.getParts() -> ship [done]',
      'close -> loop: String part : order.getParts() [next] ~back',
      'pack -> loop: String line : order.getLines() [next] ~back',
      'ship -> End',
    ])
  })

  it('goes back to the loop from both ways out of an if that ends with continue', () => {
    const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
    assert.equal(byLabel('order.isBroken()').elseJump, 'continue')
    assert.equal(byLabel('quarantine').loopJump, 'continue')
    assert.equal(graph.nodes.find((n) => n.label === 'loop: String part : order.getParts()')!.doneJump, 'break')
  })
})

describe('JavaParser labeled continue and break (DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLabeledLoops.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String line : order.getLines()', 'open', 'loop: String part : order.getParts()', 'inspect', 'order.isSkippable()', 'order.isBlocked()', 'order.isDuplicate()', 'merge', 'pick', 'close', 'ship', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> open',
      'loop: String line : order.getLines() -> ship [done]',
      'open -> loop: String part : order.getParts()',
      'loop: String part : order.getParts() -> inspect',
      'loop: String part : order.getParts() -> close [done]',
      'inspect -> order.isSkippable()',
      'order.isSkippable() -> loop: String line : order.getLines() [yes] ~back',
      'order.isSkippable() -> order.isBlocked() [no]',
      'order.isBlocked() -> ship [yes]',
      'order.isBlocked() -> order.isDuplicate() [no]',
      'order.isDuplicate() -> merge [yes]',
      'order.isDuplicate() -> pick [no]',
      'merge -> loop: String part : order.getParts() [next] ~back',
      'pick -> loop: String part : order.getParts() [next] ~back',
      'close -> loop: String line : order.getLines() [next] ~back',
      'ship -> End',
    ])
  })

  it('sends continue outer back to the outer loop and break outer past it', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.isSkippable() -> loop: String line : order.getLines() [yes] ~back'))
    assert.ok(lines.includes('order.isBlocked() -> ship [yes]'))
    assert.ok(lines.includes('merge -> loop: String part : order.getParts() [next] ~back'))
  })
})

describe('JavaParser an operation on the right of && or || (DV-53) and in an if condition (DV-59)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaShortCircuit.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'ok', 'audit', 'not (ok)', 'recheck', 'ok and order.isPaid()', 'both', 'approve', 'ctx.step("approve")', 'approved', 'ok', 'score', 'ok && ctx.step("score")', 'scored', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> ok',
      'ok -> audit [yes]',
      'ok -> not (ok) [no]',
      'audit -> not (ok)',
      'not (ok) -> recheck [yes]',
      'not (ok) -> ok and order.isPaid() [no]',
      'recheck -> ok and order.isPaid()',
      'ok and order.isPaid() -> both [yes]',
      'ok and order.isPaid() -> approve [no]',
      'both -> approve',
      'approve -> ctx.step("approve")',
      'ctx.step("approve") -> approved [yes]',
      'ctx.step("approve") -> ok#2 [no]',
      'approved -> ok#2',
      'ok#2 -> score [yes]',
      'ok#2 -> ok && ctx.step("score") [no]',
      'score -> ok && ctx.step("score")',
      'ok && ctx.step("score") -> scored [yes]',
      'ok && ctx.step("score") -> End [no]',
      'scored -> End',
    ])
  })

  it('draws an operation on the right of && under the condition, and || under its negation', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => [n.label, n.thenCount])
    assert.deepEqual(conditions.slice(0, 3), [['ok', 1], ['not (ok)', 1], ['ok and order.isPaid()', 1]])
  })

  it('draws an operation in an if condition before the decision', () => {
    const labels = flowNodes(graph)
    assert.equal(labels.indexOf('approve') + 1, labels.indexOf('ctx.step("approve")'))
  })
})

describe('JavaParser an else that only continues, breaks or returns (DV-54)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaElseJumps.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String line : order.getLines()', 'load', 'order.isGood()', 'use', 'save', 'loop: String line : order.getRetries()', 'try-load', 'order.isFresh()', 'try-use', 'try-save', 'order.isPaid()', 'paid', 'done', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> load',
      'loop: String line : order.getLines() -> loop: String line : order.getRetries() [done]',
      'load -> order.isGood()',
      'order.isGood() -> use [yes]',
      'order.isGood() -> loop: String line : order.getLines() [no] ~back',
      'use -> save',
      'save -> loop: String line : order.getLines() [next] ~back',
      'loop: String line : order.getRetries() -> try-load',
      'loop: String line : order.getRetries() -> order.isPaid() [done]',
      'try-load -> order.isFresh()',
      'order.isFresh() -> try-use [yes]',
      'order.isFresh() -> order.isPaid() [no]',
      'try-use -> try-save',
      'try-save -> loop: String line : order.getRetries() [next] ~back',
      'order.isPaid() -> paid [yes]',
      'order.isPaid() -> End [no]',
      'paid -> done',
      'done -> End',
    ])
  })

  it('marks the no side of the condition with the jump', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition')
    assert.deepEqual(conditions.map((n) => [n.elseJump, n.elseReturns]), [['continue', undefined], ['break', undefined], [undefined, true]])
  })
})

describe('JavaParser switch statements and expressions (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaSwitch.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.getKind() == "card"', 'charge-card', 'order.getKind() == "invoice" or order.getKind() == "transfer"', 'send-invoice', 'reject', 'order.getSize() == 1', 'small', 'order.getSize() == 2 or order.getSize() == 3', 'medium', 'loop: String line : order.getLines()', 'read', 'line == "skip"', 'line == "stop"', 'line == "pack"', 'pack', 'mark', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.getKind() == "card"',
      'order.getKind() == "card" -> charge-card [yes]',
      'order.getKind() == "card" -> order.getKind() == "invoice" or order.getKind() == "transfer" [no]',
      'charge-card -> order.getSize() == 1',
      'order.getKind() == "invoice" or order.getKind() == "transfer" -> send-invoice [yes]',
      'order.getKind() == "invoice" or order.getKind() == "transfer" -> reject [no]',
      'send-invoice -> order.getSize() == 1',
      'reject -> order.getSize() == 1',
      'order.getSize() == 1 -> small [yes]',
      'order.getSize() == 1 -> order.getSize() == 2 or order.getSize() == 3 [no]',
      'small -> loop: String line : order.getLines()',
      'order.getSize() == 2 or order.getSize() == 3 -> medium [yes]',
      'order.getSize() == 2 or order.getSize() == 3 -> loop: String line : order.getLines() [no]',
      'medium -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> read',
      'loop: String line : order.getLines() -> End [done]',
      'read -> line == "skip"',
      'line == "skip" -> loop: String line : order.getLines() [yes] ~back',
      'line == "skip" -> line == "stop" [no]',
      'line == "stop" -> End [yes]',
      'line == "stop" -> line == "pack" [no]',
      'line == "pack" -> pack [yes]',
      'line == "pack" -> mark [no]',
      'pack -> mark',
      'mark -> loop: String line : order.getLines() [next] ~back',
    ])
  })

  it('reads a case as a condition, a default as the rest, and a return or continue as a guard', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'order.getKind() == "card"',
      'order.getKind() == "invoice" or order.getKind() == "transfer"',
      'order.getSize() == 1',
      'order.getSize() == 2 or order.getSize() == 3',
      'line == "skip"',
      'line == "stop"',
      'line == "pack"',
    ])
    assert.equal(graph.nodes.find((n) => n.label === 'line == "skip"')!.loopJump, 'continue')
    assert.equal(graph.nodes.find((n) => n.label === 'line == "stop"')!.loopJump, undefined)
  })

  it('does not take the break of a case for the break of the loop', () => {
    assert.equal(graph.nodes.some((n) => n.loopJump === 'break'), false)
  })
})

describe('JavaParser loop bodies without braces, on one line, and forEach callbacks (DV-62)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLoopBodies.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String line : order.getLines()', 'one', 'loop: String line : order.getLines()', 'two', 'loop: order.hasMore()', 'order.isOpen()', 'three', 'loop: String line : order.getLines()', 'four', 'loop: line : order.getLines()', 'five', 'loop: part : order.getParts()', 'six', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> one',
      'loop: String line : order.getLines() -> loop: String line : order.getLines()#2 [done]',
      'one -> loop: String line : order.getLines() [next] ~back',
      'loop: String line : order.getLines()#2 -> two',
      'loop: String line : order.getLines()#2 -> loop: order.hasMore() [done]',
      'two -> loop: String line : order.getLines()#2 [next] ~back',
      'loop: order.hasMore() -> order.isOpen()',
      'loop: order.hasMore() -> loop: String line : order.getLines()#3 [done]',
      'order.isOpen() -> three [yes]',
      'order.isOpen() -> loop: order.hasMore() [no] ~back',
      'three -> loop: order.hasMore() [next] ~back',
      'loop: String line : order.getLines()#3 -> four',
      'loop: String line : order.getLines()#3 -> loop: line : order.getLines() [done]',
      'four -> loop: String line : order.getLines()#3 [next] ~back',
      'loop: line : order.getLines() -> five',
      'loop: line : order.getLines() -> loop: part : order.getParts() [done]',
      'five -> loop: line : order.getLines() [next] ~back',
      'loop: part : order.getParts() -> six',
      'loop: part : order.getParts() -> End [done]',
      'six -> loop: part : order.getParts() [next] ~back',
    ])
  })

  it('reads the header of a forEach callback as the item and what it runs over', () => {
    const loops = graph.nodes.filter((n) => n.kind === 'loop').map((n) => n.loopHeader)
    assert.deepEqual(loops.slice(-2), ['line : order.getLines()', 'part : order.getParts()'])
  })
})

describe('JavaParser the finally block is drawn once (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyPaths.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'reserve', 'order.isDuplicate()', 'charge', 'refund', 'reject', 'cleanup', 'try', 'lock', 'order.isBroken()', 'work', 'unlock', 'after', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> reserve',
      'try -> refund [IllegalStateException]',
      'try -> reject [IllegalArgumentException]',
      'reserve -> order.isDuplicate()',
      'order.isDuplicate() -> cleanup [yes]',
      'order.isDuplicate() -> charge [no]',
      'charge -> cleanup',
      'refund -> cleanup',
      'reject -> cleanup',
      'cleanup -> try#2',
      'try#2 -> lock',
      'lock -> order.isBroken()',
      'order.isBroken() -> unlock [yes]',
      'order.isBroken() -> work [no]',
      'work -> unlock',
      'unlock -> after',
      'after -> End',
      'cleanup -> End',
      'unlock -> End',
    ])
  })

  it('draws the finally once, after the clauses, and counts it on the try node', () => {
    const [tryNode, secondTry] = graph.nodes.filter((n) => n.kind === 'try')
    assert.equal(tryNode.finallyCount, 1)
    assert.equal(secondTry.finallyCount, 1)
    assert.deepEqual(tryNode.catches!.map((clause) => clause.count), [1, 1])
    assert.deepEqual(secondTry.catches, [])
    assert.equal(graph.nodes.filter((n) => n.label === 'cleanup').length, 1)
    assert.equal(graph.nodes.filter((n) => n.label === 'unlock').length, 1)
  })

  it('sends a return in the try block and a catch that returns through the finally to End, and the rest on', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.isDuplicate() -> cleanup [yes]'))
    assert.ok(lines.includes('refund -> cleanup'))
    assert.ok(lines.includes('cleanup -> End'))
    assert.ok(lines.includes('cleanup -> try#2'))
    assert.equal(graph.nodes.find((n) => n.label === 'refund')!.exits, true)
    assert.equal(graph.nodes.find((n) => n.label === 'cleanup')!.exits, undefined)
  })

  it('sends a throw in a try with only a finally through it and on', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.isBroken() -> unlock [yes]'))
    assert.ok(lines.includes('unlock -> End'))
    assert.ok(lines.includes('unlock -> after'))
    assert.equal(graph.nodes.find((n) => n.label === 'order.isBroken()')!.throws, true)
  })
})

describe('JavaParser a try block and a catch that both return (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyEnds.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'first', 'recover', 'close', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> first',
      'try -> recover [IllegalStateException]',
      'first -> close',
      'recover -> close',
      'close -> End',
    ])
  })

  it('ends the run after the finally, with nothing past it', () => {
    assert.equal(graph.nodes.find((n) => n.kind === 'try')!.finallyCount, 1)
    assert.equal(flowLines(graph).filter((line) => line.startsWith('close ->')).length, 1)
  })
})

describe('JavaParser a try with no durable work and a catch that returns (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyNoWork.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'on IllegalStateException', 'recover', 'cleanup', 'after', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> on IllegalStateException',
      'on IllegalStateException -> recover [yes]',
      'on IllegalStateException -> cleanup [no]',
      'recover -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('draws the finally once, in a try node with no catches that holds the on-error condition', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.label === 'cleanup').length, 1)
    const tryNode = graph.nodes.find((n) => n.kind === 'try')!
    assert.deepEqual([tryNode.bodyCount, tryNode.catches, tryNode.finallyCount], [2, [], 1])
  })
})

describe('JavaParser branches and list members added in a loop (DV-58)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLoopCombinators.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'regions', 'between', 'zones', 'allOf', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> regions',
      'regions -> sync [region-?]',
      'sync -> between',
      'between -> zones',
      'zones -> scan [zone-?]',
      'scan -> allOf',
      'allOf -> fetch-?',
      'fetch-? -> finish',
      'finish -> End',
    ])
  })

  it('draws a branch added in a loop or a callback as a dynamic branch, and the list members as one', () => {
    const [regions, zones] = graph.nodes.filter((n) => n.kind === 'parallel')
    assert.deepEqual(regions.branches!.map((b) => [b.name, b.dynamic]), [['region-?', true]])
    assert.deepEqual(zones.branches!.map((b) => [b.name, b.dynamic]), [['zone-?', true]])
    const all = graph.nodes.find((n) => n.label === 'allOf')!
    assert.deepEqual(all.branches!.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['fetch-?', true, ['fetch-?']]])
    assert.equal(graph.nodes.some((n) => n.kind === 'loop'), false)
  })
})

describe('JavaParser pause marks (DV-61)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaPauses.java'))

  it('marks a step whose retry strategy can pause, and the submitter step of a callback', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.pauses).map((n) => n.label), ['decision', 'every', 'constant', 'approval'])
  })

  it('leaves a step whose strategy never pauses, or has no pause argument, unmarked', () => {
    const unmarked = graph.nodes.filter((n) => n.kind === 'step' && !n.pauses).map((n) => n.label)
    assert.deepEqual(unmarked, ['plain-helper', 'zero', 'never', 'one-argument', 'preset', 'no-config'])
    assert.equal(graph.nodes.find((n) => n.label === 'plain-approval')!.pauses, undefined)
  })

  it('draws the steps in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'decision', 'every', 'constant', 'plain-helper', 'zero', 'never', 'one-argument', 'preset', 'no-config', 'approval', 'plain-approval', 'End'])
    assert.equal(flowLines(graph).length, 12)
  })
})

describe('JavaParser a pausing default retry strategy (DV-61)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaPausingDefault.java'))
  const child = graph.nodes.find((n) => n.kind === 'runInChildContext')!

  it('marks the steps that inherit it, in child contexts too', () => {
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.pauses, n.retryStrategy]),
      [['inherits', true, 'fixedDelay'], ['own-strategy', undefined, 'NO_RETRY']],
    )
    assert.deepEqual(child.children!.map((n) => [n.label, n.pauses, n.retryStrategy]), [['nested', true, 'fixedDelay']])
  })

  it('draws the steps in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'inherits', 'own-strategy', 'child', 'End'])
    assert.deepEqual(flowLines(graph), ['Start -> inherits', 'inherits -> own-strategy', 'own-strategy -> child', 'child -> End'])
  })
})

describe('JavaParser the config of the handler class being drawn (DV-63)', () => {
  it('reads the defaults of the first handler, not the last chain in the file', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaTwoConfigs.java'))
    const step = graph.nodes.find((n) => n.label === 'first-step')!
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(step.retryStrategy, undefined)
    assert.deepEqual(flowLines(graph), ['Start -> first-step', 'first-step -> End'])
  })

  it('does not take the config of another class for a handler that has none', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaSecondConfig.java'))
    const step = graph.nodes.find((n) => n.label === 'quiet-step')!
    assert.equal(step.stepSemantics, undefined)
    assert.equal(step.retryStrategy, undefined)
  })

  it('reads the config of the second handler when that is the one being drawn', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'java-two-configs-'))
    try {
      const file = resolve(dir, 'Second.java')
      writeFileSync(file, `public class Second extends DurableHandler<String, String> {
    @Override
    protected DurableConfig createConfiguration() {
        return DurableConfig.builder().withDefaultStepSemantics(StepSemantics.AT_MOST_ONCE).build();
    }

    @Override
    public String handleRequest(String input, DurableContext ctx) {
        ctx.step("one", String.class, s -> input);
        return input;
    }

    static class Other extends DurableHandler<String, String> {
        @Override
        protected DurableConfig createConfiguration() {
            return DurableConfig.builder().withDefaultStepSemantics(StepSemantics.AT_LEAST_ONCE_ASYNC).build();
        }
    }
}`)
      const graph = parser.parseFile(file)
      assert.equal(graph.nodes.find((n) => n.label === 'one')!.stepSemantics, 'AtMostOncePerRetry')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('JavaParser labeled jumps to outer loops, in branches, catches and child contexts (DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLabeledDepth.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String line : order.getLines()', 'open', 'loop: String part : order.getParts()', 'loop: String item : order.getItems()', 'scan', 'order.isSkippable()', 'order.isBlocked()', 'order.isDuplicate()', 'merge', 'try', 'seal', 'close-part', 'close-line', 'nested', 'checks', 'ship', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String line : order.getLines()',
      'loop: String line : order.getLines() -> open',
      'loop: String line : order.getLines() -> nested [done]',
      'open -> loop: String part : order.getParts()',
      'loop: String part : order.getParts() -> loop: String item : order.getItems()',
      'loop: String part : order.getParts() -> close-line [done]',
      'loop: String item : order.getItems() -> scan',
      'loop: String item : order.getItems() -> try [done]',
      'scan -> order.isSkippable()',
      'order.isSkippable() -> loop: String line : order.getLines() [yes] ~back',
      'order.isSkippable() -> order.isBlocked() [no]',
      'order.isBlocked() -> close-line [yes]',
      'order.isBlocked() -> order.isDuplicate() [no]',
      'order.isDuplicate() -> merge [yes]',
      'order.isDuplicate() -> nested [no]',
      'merge -> loop: String part : order.getParts() [next] ~back',
      'try -> seal',
      'try -> loop: String line : order.getLines() [IllegalStateException] ~back',
      'seal -> close-part',
      'close-part -> loop: String part : order.getParts() [next] ~back',
      'close-line -> loop: String line : order.getLines() [next] ~back',
      'nested -> checks',
      'checks -> loop: String page : order.getPages() [scan]',
      'loop: String page : order.getPages() -> fetch-page',
      'loop: String page : order.getPages() -> ship [done]',
      'fetch-page -> loop: String link : order.getLinks()',
      'loop: String link : order.getLinks() -> order.isDeadLink()',
      'loop: String link : order.getLinks() -> loop: String page : order.getPages() [done] ~back',
      'order.isDeadLink() -> ship [yes]',
      'order.isDeadLink() -> follow [no]',
      'follow -> loop: String link : order.getLinks() [next] ~back',
      'ship -> End',
    ])
  })

  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!

  it('counts the loops a guard jumps out of', () => {
    assert.deepEqual([byLabel('order.isSkippable()').loopJump, byLabel('order.isSkippable()').jumpDepth], ['continue', 2])
    assert.deepEqual([byLabel('order.isBlocked()').loopJump, byLabel('order.isBlocked()').jumpDepth], ['break', 1])
  })

  it('counts the loops for the end of a branch with work, and for an else that only jumps', () => {
    assert.deepEqual([byLabel('merge').exits, byLabel('merge').loopJump, byLabel('merge').jumpDepth], [true, 'continue', 1])
    assert.deepEqual([byLabel('order.isDuplicate()').elseJump, byLabel('order.isDuplicate()').jumpDepth], ['break', 2])
  })

  it('counts the loops for a catch with no durable work', () => {
    const [clause] = graph.nodes.find((n) => n.kind === 'try')!.catches!
    assert.deepEqual([clause.count, clause.loopJump, clause.jumpDepth], [0, 'continue', 1])
  })

  it('draws a labeled loop and its jump inside a child context', () => {
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')!
    const cond = child.children!.find((n) => n.label === 'order.isEmptyCell()')!
    assert.deepEqual([cond.loopJump, cond.jumpDepth], ['continue', 1])
    const start: WorkflowNode = { id: 'start', kind: 'start', label: 'Start' }
    const end: WorkflowNode = { id: 'end', kind: 'end', label: 'End' }
    const label = (id: string) => [start, ...child.children!, end].find((n) => n.id === id)!.label
    const lines = buildEdges([start, ...child.children!, end]).map((edge) => `${label(edge.from)} -> ${label(edge.to)}${edge.label ? ` [${edge.label}]` : ''}${edge.style === 'back' ? ' ~back' : ''}`)
    assert.deepEqual(lines, [
      'Start -> loop: String row : order.getRows()',
      'loop: String row : order.getRows() -> read-row',
      'loop: String row : order.getRows() -> End [done]',
      'read-row -> loop: String cell : order.getCells()',
      'loop: String cell : order.getCells() -> order.isEmptyCell()',
      'loop: String cell : order.getCells() -> loop: String row : order.getRows() [done] ~back',
      'order.isEmptyCell() -> loop: String row : order.getRows() [yes] ~back',
      'order.isEmptyCell() -> read-cell [no]',
      'read-cell -> loop: String cell : order.getCells() [next] ~back',
    ])
  })

  it('draws a labeled loop and its break inside a parallel branch', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.isDeadLink() -> ship [yes]'))
    assert.ok(lines.includes('follow -> loop: String link : order.getLinks() [next] ~back'))
  })
})

describe('JavaParser a case that falls through, and a break inside an if in a case (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaSwitchFlow.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.getLevel() == "gold"', 'gold-perk', 'order.getLevel() == "silver"', 'silver-perk', 'order.getLevel() == "bronze"', 'bronze-perk', 'basic', 'order.getKind() == "a"', 'a', 'not (order.getKind() == "a" or order.getKind() == "b")', 'rest', 'order.getMode() == "fast"', 'first', 'order.skipRest()', 'second', 'order.getMode() == "slow"', 'order.isQuiet()', 'work', 'order.getMode() == "full"', 'order.isPartial()', 'partial', 'whole', 'order.isRetired()', 'archive', 'other', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.getLevel() == "gold"',
      'order.getLevel() == "gold" -> gold-perk [yes]',
      'order.getLevel() == "gold" -> order.getLevel() == "silver" [no]',
      'gold-perk -> silver-perk',
      'order.getLevel() == "silver" -> silver-perk [yes]',
      'order.getLevel() == "silver" -> order.getLevel() == "bronze" [no]',
      'silver-perk -> order.getKind() == "a"',
      'order.getLevel() == "bronze" -> bronze-perk [yes]',
      'order.getLevel() == "bronze" -> basic [no]',
      'bronze-perk -> order.getKind() == "a"',
      'basic -> order.getKind() == "a"',
      'order.getKind() == "a" -> a [yes]',
      'order.getKind() == "a" -> not (order.getKind() == "a" or order.getKind() == "b") [no]',
      'a -> rest',
      'not (order.getKind() == "a" or order.getKind() == "b") -> rest [yes]',
      'not (order.getKind() == "a" or order.getKind() == "b") -> order.getMode() == "fast" [no]',
      'rest -> order.getMode() == "fast"',
      'order.getMode() == "fast" -> first [yes]',
      'order.getMode() == "fast" -> order.getMode() == "slow" [no]',
      'first -> order.skipRest()',
      'order.skipRest() -> finish [yes]',
      'order.skipRest() -> second [no]',
      'second -> finish',
      'order.getMode() == "slow" -> order.isQuiet() [yes]',
      'order.getMode() == "slow" -> order.getMode() == "full" [no]',
      'order.isQuiet() -> finish [yes]',
      'order.isQuiet() -> work [no]',
      'work -> finish',
      'order.getMode() == "full" -> order.isPartial() [yes]',
      'order.getMode() == "full" -> other [no]',
      'order.isPartial() -> partial [yes]',
      'order.isPartial() -> whole [no]',
      'partial -> finish [break]',
      'whole -> order.isRetired()',
      'order.isRetired() -> finish [yes]',
      'order.isRetired() -> archive [no]',
      'archive -> End',
      'other -> finish',
      'finish -> End',
    ])
  })

  it('draws a case with no break into the next case, and past a case with no durable work into default', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('gold-perk -> silver-perk'))
    assert.ok(lines.includes('a -> rest'))
    assert.ok(!lines.includes('gold-perk -> order.getKind() == "a"'))
  })

  it('draws if (x) break as a jump past the switch, and a branch that ends with break as a jump too (DV-55)', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.skipRest() -> finish [yes]'))
    assert.ok(lines.includes('order.skipRest() -> second [no]'))
    assert.ok(lines.includes('order.isQuiet() -> finish [yes]'))
    assert.ok(lines.includes('partial -> finish [break]'))
    assert.ok(lines.includes('order.isRetired() -> finish [yes]'))
    assert.ok(lines.includes('archive -> End'))
    const guard = graph.nodes.find((n) => n.label === 'order.skipRest()')!
    assert.deepEqual([guard.thenExits, guard.loopJump, guard.breaksSwitch], [true, 'break', true])
    // The first case's condition starts the region the break leaves, and covers the later cases.
    const head = graph.nodes.find((n) => n.label === 'order.getMode() == "fast"')!
    assert.deepEqual([head.breakable, head.breakSpan], [true, 13])
  })
})

describe('JavaParser a return in a forEach callback is the next item (DV-62)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaForEachReturn.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: line : order.getLines()', 'line.isEmpty()', 'handle', 'order.isUrgent()', 'escalate', 'archive', 'loop: part : order.getParts()', 'loop: String item : part.getItems()', 'item.isBroken()', 'check', 'loop: String tag : order.getTags()', 'tag.isEmpty()', 'tag', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: line : order.getLines()',
      'loop: line : order.getLines() -> line.isEmpty()',
      'loop: line : order.getLines() -> loop: part : order.getParts() [done]',
      'line.isEmpty() -> loop: line : order.getLines() [yes] ~back',
      'line.isEmpty() -> handle [no]',
      'handle -> order.isUrgent()',
      'order.isUrgent() -> escalate [yes]',
      'order.isUrgent() -> archive [no]',
      'escalate -> loop: line : order.getLines() [next] ~back',
      'archive -> loop: line : order.getLines() [next] ~back',
      'loop: part : order.getParts() -> loop: String item : part.getItems()',
      'loop: part : order.getParts() -> loop: String tag : order.getTags() [done]',
      'loop: String item : part.getItems() -> item.isBroken()',
      'loop: String item : part.getItems() -> loop: part : order.getParts() [done] ~back',
      'item.isBroken() -> loop: part : order.getParts() [yes] ~back',
      'item.isBroken() -> check [no]',
      'check -> loop: String item : part.getItems() [next] ~back',
      'loop: String tag : order.getTags() -> tag.isEmpty()',
      'loop: String tag : order.getTags() -> finish [done]',
      'tag.isEmpty() -> End [yes]',
      'tag.isEmpty() -> tag [no]',
      'tag -> loop: String tag : order.getTags() [next] ~back',
      'finish -> End',
    ])
  })

  it('marks the return of a callback as a continue, and a return in a for loop as the end of the run', () => {
    const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!
    assert.equal(byLabel('line.isEmpty()').loopJump, 'continue')
    assert.equal(byLabel('escalate').loopJump, 'continue')
    assert.deepEqual([byLabel('item.isBroken()').loopJump, byLabel('item.isBroken()').jumpDepth], ['continue', 1])
    assert.equal(byLabel('tag.isEmpty()').loopJump, undefined)
    assert.equal(byLabel('tag.isEmpty()').thenExits, true)
  })
})

describe('JavaParser durable calls in else-if heads and loop conditions (DV-59, DV-51)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaConditionCalls.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.isVip()', 'vip', 'check-credit', 'ctx.step("check-credit")', 'credit', 'cash', 'order.isGold()', 'gold', 'check-stock', 'loop: ctx.step("poll")', 'poll', 'drain', 'loop: ctx.step("more")', 'more', 'start', 'loop: int i = ctx.step("start"); ctx.step("limit"); i = ctx.step("advance")', 'limit', 'page', 'advance', 'items', 'loop: String item : ctx.step("items")', 'item', 'loop: ctx.step("again")', 'try', 'again', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.isVip()',
      'order.isVip() -> vip [yes]',
      'order.isVip() -> check-credit [no]',
      'vip -> order.isGold()',
      'check-credit -> ctx.step("check-credit")',
      'ctx.step("check-credit") -> credit [yes]',
      'ctx.step("check-credit") -> cash [no]',
      'credit -> order.isGold()',
      'cash -> order.isGold()',
      'order.isGold() -> gold [yes]',
      'order.isGold() -> check-stock [no]',
      'gold -> loop: ctx.step("poll")',
      'check-stock -> loop: ctx.step("poll")',
      'loop: ctx.step("poll") -> poll',
      'loop: ctx.step("poll") -> loop: ctx.step("more") [done]',
      'poll -> drain',
      'drain -> loop: ctx.step("poll") [next] ~back',
      'loop: ctx.step("more") -> more',
      'loop: ctx.step("more") -> start [done]',
      'more -> loop: ctx.step("more") [next] ~back',
      'start -> loop: int i = ctx.step("start"); ctx.step("limit"); i = ctx.step("advance")',
      'loop: int i = ctx.step("start"); ctx.step("limit"); i = ctx.step("advance") -> limit',
      'loop: int i = ctx.step("start"); ctx.step("limit"); i = ctx.step("advance") -> items [done]',
      'limit -> page',
      'page -> advance',
      'advance -> loop: int i = ctx.step("start"); ctx.step("limit"); i = ctx.step("advance") [next] ~back',
      'items -> loop: String item : ctx.step("items")',
      'loop: String item : ctx.step("items") -> item',
      'loop: String item : ctx.step("items") -> loop: ctx.step("again") [done]',
      'item -> loop: String item : ctx.step("items") [next] ~back',
      'loop: ctx.step("again") -> try',
      'loop: ctx.step("again") -> End [done]',
      'try -> again',
      'again -> loop: ctx.step("again") [next] ~back',
    ])
  })

  it('draws an else-if call before its condition, on the path where the first condition failed', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.isVip() -> check-credit [no]'))
    assert.ok(lines.includes('vip -> order.isGold()'))
  })

  it('draws the call of a while condition first in the body, and the update of a for last', () => {
    const labels = graph.nodes.map((n) => n.label)
    assert.deepEqual(labels.slice(labels.indexOf('loop: ctx.step("poll")'), labels.indexOf('loop: ctx.step("poll")') + 3), ['loop: ctx.step("poll")', 'poll', 'drain'])
    assert.equal(graph.nodes.find((n) => n.label === 'loop: ctx.step("more")')!.bodyCount, 1)
    assert.deepEqual(labels.slice(labels.indexOf('start'), labels.indexOf('start') + 5).filter((label) => !label.startsWith('loop')), ['start', 'limit', 'page', 'advance'])
  })
})

describe('JavaParser a labeled switch and block (DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaLabeledBlocks.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'loop: String item : order.getItems()', 'item == "a"', 'a1', 'order.stop()', 'a-stop', 'a2', 'other', 'each', 'b1', 'order.skip()', 'b2', 'c1', 'order.flag()', 'c2', 'c3', 'loop: String part : order.getParts()', '!part.isEmpty()', 'part', 'tally', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> loop: String item : order.getItems()',
      'loop: String item : order.getItems() -> item == "a"',
      'loop: String item : order.getItems() -> b1 [done]',
      'item == "a" -> a1 [yes]',
      'item == "a" -> other [no]',
      'a1 -> order.stop()',
      'order.stop() -> a-stop [yes]',
      'order.stop() -> a2 [no]',
      'a-stop -> each [break]',
      'a2 -> each',
      'other -> each',
      'each -> loop: String item : order.getItems() [next] ~back',
      'b1 -> order.skip()',
      'order.skip() -> c1 [yes]',
      'order.skip() -> b2 [no]',
      'b2 -> c1',
      'c1 -> order.flag()',
      'order.flag() -> c2 [yes]',
      'order.flag() -> c3 [no]',
      'c2 -> loop: String part : order.getParts() [break]',
      'c3 -> loop: String part : order.getParts()',
      'loop: String part : order.getParts() -> !part.isEmpty()',
      'loop: String part : order.getParts() -> finish [done]',
      '!part.isEmpty() -> part [yes]',
      '!part.isEmpty() -> tally [no]',
      'part -> tally',
      'tally -> loop: String part : order.getParts() [next] ~back',
      'finish -> End',
    ])
  })

  it('draws break sw and break blk as leaving the switch or block, not the loop', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('a-stop -> each [break]'))
    assert.ok(lines.includes('order.skip() -> c1 [yes]'))
    assert.ok(lines.includes('c2 -> loop: String part : order.getParts() [break]'))
    // The block that starts with its guard reads it as a condition on what follows.
    assert.ok(lines.includes('!part.isEmpty() -> tally [no]'))
    for (const label of ['a-stop', 'order.skip()', 'c2']) assert.equal(graph.nodes.find((n) => n.label === label)!.breaksSwitch, true, label)
  })

  it('keeps each node on its own line', () => {
    const source = readFileSync(resolve(fixturesDir, 'JavaLabeledBlocks.java'), 'utf8').split('\n')
    for (const node of graph.nodes.filter((n) => n.kind === 'step')) {
      assert.ok(source[(node.sourceLine ?? 0) - 1].includes(`"${node.label}"`), node.label)
    }
  })
})

describe('JavaParser a break guard after another statement and in a nested block of a case (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaSwitchGuards.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.getMode() == "same"', 's1', 'order.stop()', 's2', 'order.getMode() == "nested"', 'n1', 'order.flag()', 'n2', 'order.stop()', 'n3', 'n4', 'order.quit()', 'n5', 'n6', 'order.getMode() == "block"', 'k1', 'order.stop()', 'k2', 'order.getMode() == "after"', 'order.flag()', 'order.stop()', 'f1', 'f2', 'other', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.getMode() == "same"',
      'order.getMode() == "same" -> s1 [yes]',
      'order.getMode() == "same" -> order.getMode() == "nested" [no]',
      's1 -> order.stop()',
      'order.stop() -> finish [yes]',
      'order.stop() -> s2 [no]',
      's2 -> finish',
      'order.getMode() == "nested" -> n1 [yes]',
      'order.getMode() == "nested" -> order.getMode() == "block" [no]',
      'n1 -> order.flag()',
      'order.flag() -> n2 [yes]',
      'order.flag() -> n4 [no]',
      'n2 -> order.stop()#2',
      'order.stop()#2 -> finish [yes]',
      'order.stop()#2 -> n3 [no]',
      'n3 -> finish',
      'n4 -> order.quit()',
      'order.quit() -> n5 [yes]',
      'order.quit() -> n6 [no]',
      'n5 -> finish [break]',
      'n6 -> finish',
      'order.getMode() == "block" -> k1 [yes]',
      'order.getMode() == "block" -> order.getMode() == "after" [no]',
      'k1 -> order.stop()#3',
      'order.stop()#3 -> finish [yes]',
      'order.stop()#3 -> k2 [no]',
      'k2 -> finish',
      'order.getMode() == "after" -> order.flag()#2 [yes]',
      'order.getMode() == "after" -> other [no]',
      'order.flag()#2 -> order.stop()#4 [yes]',
      'order.flag()#2 -> f2 [no]',
      'order.stop()#4 -> finish [yes]',
      'order.stop()#4 -> f1 [no]',
      'f1 -> f2',
      'f2 -> finish',
      'other -> finish',
      'finish -> End',
    ])
  })

  it('draws a guard that follows a statement on its line, and one nested in a branch with more of the case after it', () => {
    const stops = graph.nodes.filter((n) => n.label === 'order.stop()')
    assert.equal(stops.length, 4)
    for (const stop of stops) assert.deepEqual([stop.thenExits, stop.loopJump, stop.breaksSwitch], [true, 'break', true])
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.stop()#4 -> finish [yes]'))
    assert.ok(lines.includes('order.stop()#4 -> f1 [no]'))
    assert.ok(lines.includes('f1 -> f2'))
  })

  it('keeps every node on its own source line, also a guard and what follows it on the line of another statement', () => {
    const source = readFileSync(resolve(fixturesDir, 'JavaSwitchGuards.java'), 'utf8').split('\n')
    for (const node of graph.nodes.filter((n) => n.kind === 'step')) {
      assert.ok(source[(node.sourceLine ?? 0) - 1].includes(`"${node.label}"`), node.label)
    }
    for (const node of graph.nodes.filter((n) => n.label === 'order.stop()' || n.label === 'order.quit()')) {
      assert.ok(source[(node.sourceLine ?? 0) - 1].includes(node.label), `${node.label} line ${node.sourceLine}`)
    }
    assert.equal(graph.nodes.find((n) => n.label === 'order.stop()')!.sourceLine, 12)
  })
})

describe('JavaParser the finally of a catch-only try is drawn once when the paths leave differently (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyOnce.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'on IllegalStateException', 'recover', 'cleanup', 'try', 'on IllegalArgumentException', 'reject', 'on IllegalStateException', 'retry', 'release', 'loop: String item : order.getItems()', 'try', 'on IllegalStateException', 'skip', 'tick', 'applied', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> on IllegalStateException',
      'on IllegalStateException -> recover [yes]',
      'on IllegalStateException -> cleanup [no]',
      'recover -> cleanup',
      'cleanup -> try#2',
      'try#2 -> on IllegalArgumentException',
      'on IllegalArgumentException -> reject [yes]',
      'on IllegalArgumentException -> on IllegalStateException#2 [no]',
      'reject -> release',
      'on IllegalStateException#2 -> retry [yes]',
      'on IllegalStateException#2 -> release [no]',
      'retry -> release',
      'release -> loop: String item : order.getItems()',
      'loop: String item : order.getItems() -> try#3',
      'loop: String item : order.getItems() -> finish [done]',
      'try#3 -> on IllegalStateException#3',
      'on IllegalStateException#3 -> skip [yes]',
      'on IllegalStateException#3 -> tick [no]',
      'skip -> tick',
      'tick -> applied',
      'applied -> loop: String item : order.getItems() [next] ~back',
      'finish -> End',
      'tick -> loop: String item : order.getItems() [next] ~back',
      'cleanup -> End',
      'release -> End',
    ])
  })

  it('draws each finally once, in a try node with no catches', () => {
    for (const label of ['cleanup', 'release', 'tick']) assert.equal(graph.nodes.filter((n) => n.label === label).length, 1, label)
    const tries = graph.nodes.filter((n) => n.kind === 'try')
    assert.deepEqual(tries.map((n) => [n.bodyCount, n.catches, n.finallyCount]), [[2, [], 1], [4, [], 1], [2, [], 1]])
  })
})

describe('JavaParser a finally that ends with return overrides the paths, after a try with work and a catch (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyOverride.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'work', 'recover', 'audit', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> work',
      'try -> recover [IllegalStateException]',
      'work -> audit',
      'recover -> audit',
      'audit -> End',
    ])
  })
})


describe('JavaParser a finally that throws, with no catch (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyOverrideFlat.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'work', 'seal', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> work',
      'work -> seal',
      'seal -> End',
    ])
  })
})


describe('JavaParser a finally that returns, on a try with no durable work (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaFinallyOverrideNoWork.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'try', 'on IllegalStateException', 'recover', 'close', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> try',
      'try -> on IllegalStateException',
      'on IllegalStateException -> recover [yes]',
      'on IllegalStateException -> close [no]',
      'recover -> close',
      'close -> End',
    ])
  })
})

describe('JavaParser a break at any depth leaves the switch or labeled block, and break outer leaves an outer one (DV-55, DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaBreakRegions.java'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.getMode() == "branch"', 'b1', 'order.flag()', 'b2', 'order.stop()', 'b3', 'b4', 'order.getMode() == "else"', 'order.flag()', 'e1', 'e2', 'e3', 'order.getMode() == "loop"', 'loop: String part : order.getParts()', 'l1', 'part.isEmpty()', 'l2', 'l3', 'order.getMode() == "catch"', 'try', 'c1', 'c2', 'other', 'after-switch', 'loop: String item : order.getItems()', 'i1', 'item.isEmpty()', 'i2', 'order.done()', 'i3', 'after-block', 'order.getKind() == "x"', 'x1', 'order.getMode() == "inner"', 'n1', 'order.stop()', 'n2', 'n3', 'x2', 'y1', 'after-outer', 'f1', 'order.getKind() == "z"', 'z1', 'order.stop()', 'z2', 'z3', 'f2', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.getMode() == "branch"',
      'order.getMode() == "branch" -> b1 [yes]',
      'order.getMode() == "branch" -> order.getMode() == "else" [no]',
      'b1 -> order.flag()',
      'order.flag() -> b2 [yes]',
      'order.flag() -> b4 [no]',
      'b2 -> order.stop()',
      'order.stop() -> after-switch [yes]',
      'order.stop() -> b3 [no]',
      'b3 -> b4',
      'b4 -> after-switch',
      'order.getMode() == "else" -> order.flag()#2 [yes]',
      'order.getMode() == "else" -> order.getMode() == "loop" [no]',
      'order.flag()#2 -> e1 [yes]',
      'order.flag()#2 -> e2 [no]',
      'e1 -> e3',
      'e2 -> after-switch [break]',
      'e3 -> after-switch',
      'order.getMode() == "loop" -> loop: String part : order.getParts() [yes]',
      'order.getMode() == "loop" -> order.getMode() == "catch" [no]',
      'loop: String part : order.getParts() -> l1',
      'loop: String part : order.getParts() -> l3 [done]',
      'l1 -> part.isEmpty()',
      'part.isEmpty() -> after-switch [yes]',
      'part.isEmpty() -> l2 [no]',
      'l2 -> loop: String part : order.getParts() [next] ~back',
      'l3 -> after-switch',
      'order.getMode() == "catch" -> try [yes]',
      'order.getMode() == "catch" -> other [no]',
      'try -> c1',
      'try -> after-switch [IllegalStateException]',
      'c1 -> c2',
      'c2 -> after-switch',
      'other -> after-switch',
      'after-switch -> loop: String item : order.getItems()',
      'loop: String item : order.getItems() -> i1',
      'loop: String item : order.getItems() -> i2 [done]',
      'i1 -> item.isEmpty()',
      'item.isEmpty() -> after-block [yes]',
      'item.isEmpty() -> loop: String item : order.getItems() [no] ~back',
      'i2 -> order.done()',
      'order.done() -> after-block [yes]',
      'order.done() -> i3 [no]',
      'i3 -> after-block',
      'after-block -> order.getKind() == "x"',
      'order.getKind() == "x" -> x1 [yes]',
      'order.getKind() == "x" -> y1 [no]',
      'x1 -> order.getMode() == "inner"',
      'order.getMode() == "inner" -> n1 [yes]',
      'order.getMode() == "inner" -> n3 [no]',
      'n1 -> order.stop()#2',
      'order.stop()#2 -> after-outer [yes]',
      'order.stop()#2 -> n2 [no]',
      'n2 -> x2',
      'n3 -> x2',
      'x2 -> after-outer',
      'y1 -> after-outer',
      'after-outer -> f1',
      'f1 -> order.getKind() == "z"',
      'order.getKind() == "z" -> z1 [yes]',
      'order.getKind() == "z" -> z3 [no]',
      'z1 -> order.stop()#3',
      'order.stop()#3 -> finish [yes]',
      'order.stop()#3 -> z2 [no]',
      'z2 -> f2',
      'z3 -> f2',
      'f2 -> finish',
      'finish -> End',
    ])
  })

  it('leaves the switch from a branch, an else and a loop of a case with more of the case after it', () => {
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.stop() -> after-switch [yes]'))
    assert.ok(lines.includes('order.stop() -> b3 [no]'))
    assert.ok(lines.includes('e2 -> after-switch [break]'))
    assert.ok(lines.includes('part.isEmpty() -> after-switch [yes]'))
    assert.ok(lines.includes('part.isEmpty() -> l2 [no]'))
    assert.deepEqual([byLabel('order.getMode() == "branch"').breakable, byLabel('order.getMode() == "branch"').breakSpan], [true, 22])
    for (const label of ['order.stop()', 'e2', 'part.isEmpty()']) assert.equal(byLabel(label).breaksSwitch, true, label)
  })

  it('leaves the switch from a catch clause with no durable work', () => {
    const tryNode = graph.nodes.find((n) => n.label === 'try')!
    assert.deepEqual(tryNode.catches!.map((c) => [c.label, c.count, c.loopJump, c.breaksSwitch]), [['IllegalStateException', 0, 'break', true]])
    assert.ok(flowLines(graph).includes('try -> after-switch [IllegalStateException]'))
  })

  it('leaves a labeled block of several units from a loop in it, and from a guard after the loop', () => {
    const head = graph.nodes.find((n) => n.label === 'loop: String item : order.getItems()')!
    assert.deepEqual([head.breakable, head.breakSpan], [true, 5])
    const lines = flowLines(graph)
    assert.ok(lines.includes('item.isEmpty() -> after-block [yes]'))
    assert.ok(lines.includes('item.isEmpty() -> loop: String item : order.getItems() [no] ~back'))
    assert.ok(lines.includes('order.done() -> after-block [yes]'))
    assert.ok(lines.includes('order.done() -> i3 [no]'))
  })

  it('leaves the outer switch or block from an inner switch, one region further out', () => {
    const stops = graph.nodes.filter((n) => n.label === 'order.stop()')
    assert.deepEqual(stops.map((n) => n.jumpDepth), [undefined, 1, 1])
    const lines = flowLines(graph)
    assert.ok(lines.includes('order.stop()#2 -> after-outer [yes]'))
    assert.ok(lines.includes('order.stop()#2 -> n2 [no]'))
    assert.ok(lines.includes('order.stop()#3 -> finish [yes]'))
    assert.ok(lines.includes('z3 -> f2'))
    // Both the inner and the outer region start a breakable node.
    assert.equal(byLabel('order.getMode() == "inner"').breakable, true)
    assert.equal(byLabel('order.getKind() == "x"').breakable, true)
    assert.equal(byLabel('f1').breakable, true)
  })

  it('keeps each node on its own line', () => {
    const source = readFileSync(resolve(fixturesDir, 'JavaBreakRegions.java'), 'utf8').split('\n')
    for (const node of graph.nodes.filter((n) => n.kind === 'step')) {
      assert.ok(source[(node.sourceLine ?? 0) - 1].includes(`"${node.label}"`), node.label)
    }
  })
})

describe('JavaParser a region that starts with the guard that leaves it, two regions at one node, a switch of only guards (DV-55, DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaBreakEdges.java'))

  it('draws the nodes in order', () => {
    assert.deepEqual(flowNodes(graph), ['Start', 'order.getKind() == "x"', 'order.getMode() == "quit"', 'inner', 'x1', 'y1', 'order.getKind() == "k"', 'k1', 'order.stop()', 'k2', 'k3', 'finish', 'End'])
  })

  it('draws every edge', () => {
    assert.deepEqual(flowLines(graph), [
      'Start -> order.getKind() == "x"',
      'order.getKind() == "x" -> order.getMode() == "quit" [yes]',
      'order.getKind() == "x" -> y1 [no]',
      'order.getMode() == "quit" -> order.getKind() == "k" [yes]',
      'order.getMode() == "quit" -> inner [no]',
      'inner -> x1',
      'x1 -> order.getKind() == "k"',
      'y1 -> order.getKind() == "k"',
      'order.getKind() == "k" -> k1 [yes]',
      'order.getKind() == "k" -> k3 [no]',
      'k1 -> order.stop()',
      'order.stop() -> finish [yes]',
      'order.stop() -> k2 [no]',
      'k2 -> finish',
      'k3 -> finish',
      'finish -> End',
    ])
  })

  it('takes a leading guard that leaves the outer switch out of the inner one', () => {
    const guard = graph.nodes.find((n) => n.label === 'order.getMode() == "quit"')!
    assert.deepEqual([guard.loopJump, guard.breaksSwitch, guard.jumpDepth], ['break', true, undefined])
    assert.equal(graph.nodes.filter((n) => n.breakable).length, 2)
  })

  it('draws a block that starts with a switch as one region, and a switch of only guards as nothing', () => {
    const head = graph.nodes.find((n) => n.label === 'order.getKind() == "k"')!
    assert.deepEqual([head.breakable, head.breakSpan], [true, 4])
    assert.equal(graph.nodes.find((n) => n.label === 'order.stop()')!.jumpDepth, undefined)
    assert.equal(graph.nodes.some((n) => n.label === 'order.getMode() == "a"'), false)
  })
})

describe('JavaParser one start and the work before its await (DV-68)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaStartedSingle.java'))

  it('draws a plain start, a start with work only after a condition, and a start with work before it', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'only', 'early', 'order.isRush()', 'in-if', 'late', 'started together', 'order.isRush()', 'after-if', 'End'])
    const group = graph.nodes.find((node) => node.startedTogether)!
    assert.deepEqual(group.branches!.map((branch) => ({ name: branch.name, nodes: branch.nodes.map((n) => n.label) })), [
      { name: 'slow', nodes: ['slow'] },
      { name: 'before', nodes: ['before'] },
    ])
    assert.equal(graph.nodes.filter((node) => node.startedTogether).length, 1)
  })

  it('has the edges of each', () => {
    assert.deepEqual(edgeLines(graph), [
      'Start -> only',
      'only -> early',
      'early -> order.isRush()',
      'order.isRush() -> in-if [yes]',
      'order.isRush() -> late [no]',
      'in-if -> late',
      'late -> started together',
      'started together -> slow',
      'slow -> order.isRush()',
      'started together -> before',
      'before -> order.isRush()',
      'order.isRush() -> after-if [yes]',
      'order.isRush() -> End [no]',
      'after-if -> End',
    ])
  })
})

describe('JavaParser completion thresholds and retry strategy (DV-73, DV-75)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'JavaCompletionThresholds.java'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)

  it('writes a threshold completion config like the other parsers', () => {
    assert.equal(byLabel('at-least')?.completionConfig, 'minSuccessful:3')
    assert.equal(byLabel('tolerate-count')?.completionConfig, 'toleratedFailures:2')
    assert.equal(byLabel('tolerate-ratio')?.completionConfig, 'toleratedPct:25%')
    assert.equal(byLabel('constructed')?.completionConfig, 'minSuccessful:1 toleratedFailures:2 toleratedPct:50%')
    assert.equal(byLabel('preset')?.completionConfig, 'first successful')
  })

  it('labels the strategy of a retry block, and leaves a block without one unlabelled', () => {
    assert.equal(byLabel('with-strategy')?.retryStrategy, 'exponentialBackoff')
    assert.equal(byLabel('default-strategy')?.retryStrategy, undefined)
  })
})

describe('JavaParser the retry strategy of a step (DV-71)', () => {
  it('reads it from the step\'s own StepConfig and from a config passed as a local variable', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'JavaStepRetryStrategy.java'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.retryStrategy]),
      [
        ['inline', 'DEFAULT'],
        ['by-variable', 'NO_RETRY'],
        ['none', undefined],
      ],
    )
  })
})
