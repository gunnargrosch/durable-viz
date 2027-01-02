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
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('JavaParser', () => {
  it('parses the OrderProcessor example', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

    assert.equal(graph.name, 'OrderProcessor')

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
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

    const stepLabels = graph.nodes
      .filter((n) => n.kind === 'step')
      .map((n) => n.label)

    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('send-confirmation'))
  })

  it('extracts invoke target', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke)
    assert.equal(invoke.target, 'fulfillment-service')
  })

  it('extracts parallel branches', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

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
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.thenCount)

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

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
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('throws for non-durable files', () => {
    assert.throws(
      () => parser.parseFile(resolve(examplesDir, 'order_processor.py')),
      /No DurableHandler/
    )
  })

  it('detects DurableFuture.allOf', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const allOf = graph.nodes.find((n) => n.kind === 'promiseAll')
    assert.ok(allOf, 'Should detect DurableFuture.allOf')
  })

  it('detects DurableFuture.anyOf', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const anyOf = graph.nodes.find((n) => n.kind === 'promiseRace')
    assert.ok(anyOf, 'Should detect DurableFuture.anyOf')
    assert.equal(anyOf.label, 'anyOf')
  })

  it('extracts stepSemantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.ok(step, 'Should find validate-order step')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('extracts nestingType from parallel config', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.nestingType, 'FLAT')
  })

  it('extracts completionConfig from parallel config', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.completionConfig, 'first successful')
  })

  it('extracts tenantId from invoke config', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke' && n.target === 'tenant-fulfillment')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('extracts nestingType from map config', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should find map node')
    assert.equal(map.nestingType, 'FLAT')
    assert.equal(map.completionConfig, 'all completed')
  })

  it('extracts nestingType from runInChildContext with isVirtual', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))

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
  for (const node of graph.nodes) {
    labels.set(node.id, node.label)
    for (const branch of node.branches ?? []) {
      for (const inner of branch.nodes) labels.set(inner.id, inner.label)
    }
  }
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
    const order = parser.parseFile(resolve(examplesDir, 'OrderProcessor.java'))
    const orderParallel = order.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(orderParallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [['reserve'], ['charge']])
    assert.ok(!order.nodes.some((n) => n.label === 'reserve' || n.label === 'charge'))
  })

  it('keeps placeholder branches for lambdas without durable calls', () => {
    const futures = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))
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
        ['own-retry', 'AtMostOncePerRetry', undefined],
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

  it('leaves a list filled by a loop as it is', () => {
    assert.equal(combinators[7].branches, undefined)
    assert.ok(graph.nodes.some((n) => n.kind === 'loop'))
    assert.ok(sequenceLabels.includes('score-?'))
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
    const futures = parser.parseFile(resolve(examplesDir, 'OrderProcessorFutures.java'))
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
      ['Start', 'validate', 'poll', 'input.containsKey("notify")', 'notify', 'each', 'End'],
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
      'started together', 'slow', 'prepare', 'extra', 'allOf',
      'started together', 'between',
      'inner', 'loop: var line : order.getLines()', 'started together',
      'audit', 'notify', 'fire', 'forget', 'End',
    ])
    assert.equal(groups.length, 4)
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

  it('keeps one operation started early and awaited late as a plain node', () => {
    const slow = graph.nodes.find((node) => node.label === 'slow')!
    assert.equal(slow.kind, 'step')
    assert.equal(groups.some((node) => node.branches!.some((branch) => branch.name === 'slow')), false)
  })

  it('draws futures passed to allOf as the combinator and not again as a group', () => {
    const all = graph.nodes.find((node) => node.label === 'allOf')!
    assert.deepEqual(members(all), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
    ])
    assert.equal(all.startedTogether, undefined)
    assert.equal(groups.some((node) => node.branches!.some((branch) => ['left', 'right', 'extra'].includes(branch.name))), false)
    assert.ok(graph.nodes.some((node) => node.label === 'extra' && node.kind === 'step'))
  })

  it('draws an operation between the starts and the awaits in sequence after the group', () => {
    const node = groups[2]
    assert.deepEqual(members(node), [
      { name: 'first', dynamic: false, nodes: ['first'] },
      { name: 'second', dynamic: false, nodes: ['second'] },
    ])
    const at = graph.nodes.indexOf(node)
    assert.equal(graph.nodes[at + 1].label, 'between')
  })

  it('draws a group inside a child context and inside a loop body', () => {
    const inner = graph.nodes.find((node) => node.label === 'inner')!
    assert.deepEqual(inner.children!.map((node) => node.label), ['started together'])
    assert.equal(inner.children![0].startedTogether, true)
    assert.deepEqual(members(inner.children![0]), [
      { name: 'inner-one', dynamic: false, nodes: ['inner-one'] },
      { name: 'inner-two', dynamic: false, nodes: ['inner-two'] },
    ])
    assert.deepEqual(members(groups[3]), [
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
      'charge -> slow',
      'started together -> cool-down',
      'cool-down -> slow',
      'started together -> score',
      'score -> slow',
      'started together -> approval',
      'approval -> slow',
      'slow -> prepare',
      'prepare -> extra',
      'extra -> allOf',
      'allOf -> left',
      'left -> started together',
      'allOf -> right',
      'right -> started together',
      'started together -> first',
      'first -> between',
      'started together -> second',
      'second -> between',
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
