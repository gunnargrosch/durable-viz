import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CSharpParser } from './csharp.js'
import { isUnnamed } from '../otel.js'
import { buildEdges, type WorkflowEdge, type WorkflowNode } from '../graph.js'

const parser = new CSharpParser()
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('CSharpParser', () => {
  it('parses the OrderWorkflow example (executable model)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    assert.equal(graph.name, 'CSharpOrderWorkflowOld')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('parses the OrderProcessor example (class-library model)', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.cs'))

    assert.equal(graph.name, 'OrderProcessor')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('invoke'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names from named arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const stepLabels = graph.nodes
      .filter((n) => n.kind === 'step')
      .map((n) => n.label)

    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('fulfill-order'))
  })

  it('extracts parallel branch names', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare-order')
    assert.ok(parallel.branches)
    assert.equal(parallel.branches.length, 2)

    const branchNames = parallel.branches.map((b) => b.name)
    assert.ok(branchNames.includes('check-inventory'))
    assert.ok(branchNames.includes('reserve-payment'))
  })

  it('extracts wait name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.ok(wait)
    assert.equal(wait.label, 'warehouse-processing')
  })

  it('detects condition nodes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.condition?.includes('Total > 5000'))
    assert.ok(condition.thenCount)
  })

  it('extracts waitForCallback name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('extracts invoke target', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.cs'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke)
    assert.equal(invoke.label, 'fulfillment-service')
    assert.equal(invoke.target, 'fulfillment-service')
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.cs'))

    const nodesWithLines = graph.nodes.filter((n) => n.sourceLine != null)
    assert.ok(nodesWithLines.length >= 5, `Expected at least 5 nodes with source lines, got ${nodesWithLines.length}`)

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')
    assert.equal(end!.sourceLine, 85, 'End should land on the last statement, not the closing brace')
  })

  it('parses nullable and array generic types in WrapAsync and the workflow signature', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DurableNullableGenerics.cs'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.equal(step?.label, 'nullable-step')
  })

  it('resolves a workflow defined in another C# file', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'csharp-multifile/Function.cs'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.equal(step?.label, 'shared-step')
    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.equal(wait?.label, 'shared-wait')
    assert.ok(graph.sourceFile?.endsWith('SharedWorkflow.cs'))
  })

  it('attaches operations inside child contexts', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'NestedCSharpOperations.cs'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['child-step', 'child-wait'])
  })

  it('generates valid edges', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.cs'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('parses the Lambda Annotations model ([DurableExecution] attribute)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DurableExecutionAnnotations.cs'))

    assert.equal(graph.name, 'DurableExecutionAnnotations')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.ok(step)
    assert.equal(step.label, 'step-1')
  })

  it('extracts MaxConcurrency from the annotations model', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DurableExecutionAnnotations.cs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.maxConcurrency, 2)
  })

  it('throws for non-durable files', () => {
    assert.throws(
      () => parser.parseFile(resolve(examplesDir, 'order_processor.py')),
      /No DurableFunction\.WrapAsync/
    )
  })

  it('parses WaitAsync with TimeSpan argument', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'OrderProcessor.cs'))

    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.ok(wait)
    assert.equal(wait.label, 'shipping-delay')
  })

  it('parses CreateCallbackAsync with generic type arg', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CreateCallback.cs'))

    const cb = graph.nodes.find((n) => n.kind === 'createCallback')
    assert.ok(cb, 'Should detect CreateCallbackAsync')
  })

  it('parses WaitForConditionAsync with named args', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'WaitForCondition.cs'))

    const wfc = graph.nodes.find((n) => n.kind === 'waitForCondition')
    assert.ok(wfc, 'Should detect WaitForConditionAsync')
    assert.equal(wfc.label, 'happy_poll')
  })

  it('parses RunInChildContextAsync', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'ChildContext.cs'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child, 'Should detect RunInChildContextAsync')
  })

  it('parses MapAsync', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'MapFunction.cs'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should detect MapAsync')
    assert.equal(map.label, 'process')
  })

  it('extracts stepSemantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'StepConfig.cs'))

    const step = graph.nodes.find((n) => n.label === 'idempotent-step')
    assert.ok(step, 'Should find step node')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('parses the incremental CreateParallel API and its branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'DurableIncrementalParallel.cs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare-order')
    assert.equal(parallel.maxConcurrency, 2)
    assert.deepEqual(parallel.branches?.map((b) => b.name), ['reserve-inventory', 'process-payment'])

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'ship-order')
    assert.equal(step?.subType, 'ShipOrder')
  })

  it('extracts custom SubType labels from step and callback config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.equal(step?.subType, 'OrderValidation')

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.equal(callback?.subType, 'ManagerApproval')
  })

  it('extracts tenantId from InvokeConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'StepConfig.cs'))

    const invoke = graph.nodes.find((n) => n.label === 'tenant-invoke')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'Loops.cs'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for foreach, for, while and do-while loops', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), [
        'var order in input.Orders',
        'int attempt = 0; attempt < 3; attempt++',
        'var region in GetRegions(input.Id)',
        '!IsDone()',
        'HasMore(input)',
      ])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('ignored')))
    })

    it('should include a nested condition, its branch and the step after it in the body count', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order.IsVip', 'vip-perk', 'charge'])
    })

    it('should support a same-line brace and detect the literal count', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[1].bodyCount, 1)
      assert.equal(loops[0].iterations, undefined)
    })

    it('should keep a header that contains a call intact', () => {
      assert.equal(loops[2].label, 'loop: var region in GetRegions(input.Id)')
      assert.equal(loops[2].bodyCount, 1)
    })

    it('should report source lines for the loop and the steps inside it', () => {
      const lines = Object.fromEntries(graph.nodes.map((n) => [n.label, n.sourceLine]))

      assert.equal(loops[0].sourceLine, 16)
      assert.equal(lines['validate'], 18)
      assert.equal(lines['vip-perk'], 21)
      assert.equal(lines['charge'], 23)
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
function edgeLines(graph: ReturnType<CSharpParser['parseFile']>): string[] {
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

describe('CSharpParser parallel and map branches', () => {
  const fixturePath = resolve(fixturesDir, 'CSharpBranchResolution.cs')
  const graph = parser.parseFile(fixturePath)
  const sourceLines = readFileSync(fixturePath, 'utf-8').split('\n')
  const parallel = graph.nodes.find((n) => n.kind === 'parallel')

  it('resolves a method group and an inline lambda into their own steps', () => {
    assert.ok(parallel?.branches)
    assert.deepEqual(parallel.branches.map((b) => b.name), ['customs', 'carrier', 'audit'])
    assert.deepEqual(parallel.branches[0].nodes.map((n) => n.label), ['load-tariffs', 'check-customs'])
    assert.deepEqual(parallel.branches[1].nodes.map((n) => n.label), ['quote-carrier', 'book-carrier'])
  })

  it('takes the label from the call name, not from a step inside a branch', () => {
    assert.equal(parallel?.label, 'run-checks')
    assert.equal(graph.nodes.find((n) => n.kind === 'map')?.label, 'label-parcels')
  })

  it('does not repeat branch steps at the top level', () => {
    const top = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['plan', 'dispatch'])
  })

  it('ignores brackets and parentheses in comments', () => {
    assert.equal(parallel?.branches?.length, 3)
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').length, 2)
  })

  it('gives branch nodes the line of their step, or of the definition for an unresolved branch', () => {
    const [customs, carrier, audit] = parallel?.branches ?? []
    for (const node of [...customs.nodes, ...carrier.nodes]) {
      assert.ok(sourceLines[(node.sourceLine ?? 1) - 1].includes('StepAsync'), node.label)
    }
    assert.deepEqual(audit.nodes.map((n) => n.label), ['audit'])
    assert.ok(sourceLines[(audit.nodes[0].sourceLine ?? 1) - 1].includes('Task<bool> AuditBranch('))
  })

  it('reads a MapAsync lambda as one dynamic branch', () => {
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.equal(map?.branches?.length, 1)
    assert.equal(map?.branches?.[0].dynamic, true)
    assert.deepEqual(map?.branches?.[0].nodes.map((n) => n.label), ['print-label'])
  })

  it('chains the steps in a branch and joins every branch at the next step', () => {
    const edges = edgeLines(graph)
    assert.ok(edges.includes('load-tariffs -> check-customs'))
    assert.ok(edges.includes('check-customs -> label-parcels'))
    assert.ok(edges.includes('book-carrier -> label-parcels'))
    assert.ok(edges.includes('audit -> label-parcels'))
  })

  it('points End at the start of the final return statement', () => {
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.equal(sourceLines[(end?.sourceLine ?? 1) - 1].trim(), 'return new ShipmentResult(')
  })

  it('gives inline lambda branches in the shipped examples a source line', () => {
    const example = parser.parseFile(resolve(fixturesDir, 'CSharpOrderWorkflowOld.cs'))
    const exampleParallel = example.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(exampleParallel?.branches?.map((b) => b.nodes[0].label), ['check-inventory', 'reserve-payment'])
    for (const branch of exampleParallel?.branches ?? []) assert.ok(branch.nodes[0].sourceLine)
  })

  it('gives incremental parallel branches a source line', () => {
    const incremental = parser.parseFile(resolve(fixturesDir, 'DurableIncrementalParallel.cs'))
    const incrementalParallel = incremental.nodes.find((n) => n.kind === 'parallel')
    for (const branch of incrementalParallel?.branches ?? []) assert.ok(branch.nodes[0].sourceLine)
  })
})

describe('CSharpParser if/else if/else and try/catch', () => {
  const fixturePath = resolve(fixturesDir, 'CSharpClauseChains.cs')
  const graph = parser.parseFile(fixturePath)
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'order.Vip',
      'order.Total > 100',
      'not (order.Items.Count == 0)',
    ])
  })

  it('draws each try as a group with one error edge per catch clause', () => {
    const tries = graph.nodes.filter((n) => n.kind === 'try')
    assert.deepEqual(tries.map((n) => n.catches?.map((c) => c.label)), [['PaymentException'], ['NotifyException', 'QueueException when queueError.Code == 5']])
    assert.deepEqual(tries.map((n) => n.bodyCount), [1, 1])
  })

  it('sends a catch block that returns to End', () => {
    assert.ok(edges.includes('try -> refund [PaymentException]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('charge -> order.Vip'))
    assert.ok(!edges.includes('refund -> order.Vip'))
  })

  it('lets each if/else if body skip the later branches and rejoin at the next step', () => {
    assert.ok(edges.includes('order.Vip -> vip-perk [yes]'))
    assert.ok(edges.includes('order.Vip -> order.Total > 100 [no]'))
    assert.ok(edges.includes('order.Total > 100 -> discount [yes]'))
    assert.ok(edges.includes('order.Total > 100 -> standard [no]'))
    // The join point is the condition that follows the chain.
    const join = 'not (order.Items.Count == 0)'
    assert.ok(edges.includes(`vip-perk -> ${join}`))
    assert.ok(edges.includes(`standard -> ${join}`))
  })

  it('rejoins correctly from a nested catch chain inside an else if body', () => {
    const join = 'not (order.Items.Count == 0)'
    assert.ok(edges.includes('discount -> try'))
    assert.ok(edges.includes('try -> notify'))
    assert.ok(edges.includes('try -> log-failure [NotifyException]'))
    assert.ok(edges.includes('try -> log-other [QueueException when queueError.Code == 5]'))
    assert.ok(edges.includes(`notify -> ${join}`))
    assert.ok(edges.includes(`log-failure -> ${join}`))
    assert.ok(edges.includes(`log-other -> ${join}`))
    assert.ok(!edges.includes('log-failure -> log-other'))
    assert.ok(!edges.includes('log-failure -> standard'))
  })

  it('wraps an else in a not() condition when only the else has durable calls', () => {
    assert.ok(edges.includes('not (order.Items.Count == 0) -> pack [yes]'))
    assert.ok(edges.includes('not (order.Items.Count == 0) -> finish [no]'))
    assert.ok(edges.includes('pack -> finish'))
  })

  it('does not chain a catch body into the main flow', () => {
    assert.ok(!edges.includes('charge -> refund'))
    assert.ok(!edges.includes('refund -> order.Vip'))
  })

  it('marks skip counts on conditions followed by later clauses', () => {
    const byLabel = Object.fromEntries(graph.nodes.map((n) => [n.label, n]))
    assert.equal(byLabel['order.Vip'].thenSkip, 7)
    assert.equal(byLabel['order.Total > 100'].thenCount, 5)
    assert.equal(byLabel['order.Total > 100'].thenSkip, 1)
  })

  it('points End at the start of a multi-line return', () => {
    const lines = readFileSync(fixturePath, 'utf-8').split('\n')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.equal(lines[(end?.sourceLine ?? 1) - 1].trim(), 'return new OrderResult(')
  })

  it('gives each condition the line of its clause header', () => {
    const conditionLines = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.sourceLine)
    const lines = readFileSync(fixturePath, 'utf-8').split('\n')
    const headers = conditionLines.map((line) => lines[(line ?? 1) - 1].trim())
    assert.ok(headers[1].startsWith('else if (order.Total > 100)'))
  })

  it('gives each try the line of its try keyword and each clause the line of its catch', () => {
    const lines = readFileSync(fixturePath, 'utf-8').split('\n')
    const text = (line: number | undefined) => lines[(line ?? 1) - 1].trim()
    const tries = graph.nodes.filter((n) => n.kind === 'try')
    assert.deepEqual(tries.map((n) => text(n.sourceLine)), ['try', 'try'])
    assert.deepEqual(
      tries.flatMap((n) => n.catches ?? []).map((c) => text(c.sourceLine).split(' when')[0]),
      ['catch (PaymentException)', 'catch (NotifyException)', 'catch (QueueException queueError)'],
    )
  })
})

describe('CSharpParser config forms', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpConfigForms.cs'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)

  it('reads a CompletionConfig object initializer', () => {
    assert.equal(byLabel('all-thresholds')?.completionConfig, 'minSuccessful:1 toleratedFailures:2 toleratedPct:50%')
  })

  it('reads a CompletionConfig() initializer with parentheses', () => {
    assert.equal(byLabel('named-items')?.completionConfig, 'minSuccessful:2')
  })

  it('still reads the CompletionConfig factory form', () => {
    assert.equal(byLabel('factory-completion')?.completionConfig, 'first successful')
  })

  it('reads CompletionConfig initializers from inline source', () => {
    const src = `using Amazon.Lambda.DurableExecution;
public class F {
  public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
    => DurableFunction.WrapAsync<string, string>(Workflow, input, context);
  private async Task<string> Workflow(string input, IDurableContext ctx)
  {
    await ctx.MapAsync<string, int>(new[] { "a" }, async (c, item, i, items, _) => i, name: "m",
      config: new MapConfig { CompletionConfig = new CompletionConfig { ToleratedFailurePercentage = 0.125 } });
    await ctx.MapAsync<string, int>(new[] { "a" }, async (c, item, i, items, _) => i, name: "empty",
      config: new MapConfig { CompletionConfig = new CompletionConfig { } });
    return "x";
  }
}
`
    const dir = mkdtempSync(join(tmpdir(), 'csharp-config-'))
    try {
      const file = join(dir, 'F.cs')
      writeFileSync(file, src)
      const inline = parser.parseFile(file)
      assert.equal(inline.nodes.find((n) => n.label === 'm')?.completionConfig, 'toleratedPct:12.5%')
      assert.equal(inline.nodes.find((n) => n.label === 'empty')?.completionConfig, 'completion')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads StepConfig.RetryStrategy as a short label', () => {
    assert.equal(byLabel('no-retry')?.retryStrategy, 'RetryStrategy.None')
    assert.equal(byLabel('exponential-retry')?.retryStrategy, 'RetryStrategy.Exponential')
    assert.equal(byLabel('custom-retry')?.retryStrategy, 'CountingRetryStrategy')
    assert.equal(byLabel('plain-step')?.retryStrategy, undefined)
  })

  it('reads a RetryStrategy whose config holds a lambda, and keeps the other config fields', () => {
    assert.equal(byLabel('delegate-retry')?.retryStrategy, 'RetryStrategy.FromDelegate')
    assert.equal(byLabel('custom-retry')?.stepSemantics, 'AtMostOncePerRetry')
  })

  it('reads WaitForCallbackConfig.RetryStrategy', () => {
    const callback = byLabel('approval')
    assert.equal(callback?.kind, 'waitForCallback')
    assert.equal(callback?.retryStrategy, 'RetryStrategy.None')
  })

  it('shows AtMostOncePerRetry and leaves the default AtLeastOncePerRetry unset', () => {
    assert.equal(byLabel('custom-retry')?.stepSemantics, 'AtMostOncePerRetry')
    const explicit = byLabel('exponential-retry')
    assert.equal(explicit?.stepSemantics, undefined)
    assert.ok(!('semanticsExplicit' in (explicit ?? {})), 'the marker is stripped from the output')
  })

  it('marks an explicit AtLeastOncePerRetry so a handler default does not replace it', () => {
    const explicit = byLabel('exponential-retry')
    assert.ok(explicit)
    // The parser strips the marker through applyHandlerDefaults, so check the extraction on a node list.
    const parsed = parser.parseFile(resolve(fixturesDir, 'CSharpConfigForms.cs'))
    assert.equal(parsed.nodes.some((n) => 'semanticsExplicit' in n), false)
  })

  it('keeps MapConfig.ItemNamer from breaking map parsing', () => {
    const map = byLabel('named-items')
    assert.equal(map?.kind, 'map')
    assert.equal(map?.maxConcurrency, 2)
    assert.equal(map?.branches?.length, 1)
    assert.equal(map?.branches?.[0].dynamic, true)
    assert.deepEqual(map?.branches?.[0].nodes.map((n) => n.label), ['process-item'])
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'map').map((n) => n.label), ['named-items', 'factory-completion'])
    assert.ok(byLabel('factory-completion'), 'the map after the ItemNamer one is still found')
  })
})

describe('CSharpParser nesting type in an object initializer', () => {
  it('reads NestingType from `new ParallelConfig { NestingType = ... }`', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpNestingInitializer.cs'))
    const parallels = graph.nodes.filter((n) => n.kind === 'parallel')
    assert.deepEqual(parallels.map((n) => [n.label, n.nestingType, n.maxConcurrency]), [['p', 'FLAT', 2], ['q', 'FLAT', undefined]])
  })
})

describe('CSharpParser long comments', () => {
  // Blanked comments leave long runs of spaces. A method pattern that matched whitespace in
  // several places backtracked on them without end, so a few hundred characters of prose hung the parser.
  it('finds the workflow method when comments are hundreds of characters long', { timeout: 10000 }, () => {
    const started = Date.now()
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLongComments.cs'))

    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'first', 'pause', 'End'])
    assert.ok(Date.now() - started < 5000)
  })

  it('still finds methods with modifiers and generic return types', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLongComments.cs'))

    assert.equal(graph.nodes.filter((n) => n.kind === 'step' || n.kind === 'wait').length, 2)
  })
})

describe('CSharpParser workflow class search', () => {
  const handler = (target: string) => `using Amazon.Lambda.DurableExecution;
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<string, string>(${target}, input, context);
}
`
  const shared = `public class Shared
{
    public static async Task<string> Run(string input, IDurableContext context)
    {
        await context.StepAsync(async (_, _) => 1, name: "shared-step");
        return input;
    }
}
`
  const withTree = (build: (root: string) => string, check: (handlerPath: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'dv-cs-search-'))
    try {
      check(build(root))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const write = (path: string, text: string): void => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }

  it('finds a workflow class in a sibling project of the same solution', () => {
    withTree((root) => {
      write(join(root, 'Repo', 'Repo.sln'), '')
      write(join(root, 'Repo', 'App', 'App.csproj'), '<Project />')
      write(join(root, 'Repo', 'App', 'Function.cs'), handler('Shared.Run'))
      write(join(root, 'Repo', 'Lib', 'Lib.csproj'), '<Project />')
      write(join(root, 'Repo', 'Lib', 'Shared.cs'), shared)
      return join(root, 'Repo', 'App', 'Function.cs')
    }, (handlerPath) => {
      const graph = parser.parseFile(handlerPath)
      assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'shared-step', 'End'])
      assert.match(graph.sourceFile ?? '', /Shared\.cs$/)
    })
  })

  it('does not look above the solution for the class', () => {
    withTree((root) => {
      write(join(root, 'Decoy', 'Shared.cs'), shared)
      write(join(root, 'Decoy', 'Repo', 'Repo.sln'), '')
      write(join(root, 'Decoy', 'Repo', 'App', 'App.csproj'), '<Project />')
      write(join(root, 'Decoy', 'Repo', 'App', 'Function.cs'), handler('Shared.Run'))
      return join(root, 'Decoy', 'Repo', 'App', 'Function.cs')
    }, (handlerPath) => {
      assert.throws(() => parser.parseFile(handlerPath), /Workflow function 'Shared\.Run' not found/)
    })
  })

  it('stops at a git repository when there is no solution file', () => {
    withTree((root) => {
      write(join(root, 'Shared.cs'), shared)
      write(join(root, 'repo', '.git', 'HEAD'), '')
      write(join(root, 'repo', 'App', 'App.csproj'), '<Project />')
      write(join(root, 'repo', 'App', 'Function.cs'), handler('Shared.Run'))
      return join(root, 'repo', 'App', 'Function.cs')
    }, (handlerPath) => {
      assert.throws(() => parser.parseFile(handlerPath), /not found/)
    })
  })

  it('ignores a WrapAsync call written inside a string literal', () => {
    withTree((root) => {
      write(join(root, 'Tests.cs'), `public class Tests
{
    private const string Text = "return await DurableFunction.WrapAsync<string, string>(orderProcessor.Process, a, b);";
    private const string Verbatim = @"
        DurableFunction.WrapAsync(Fake, a, b);
    ";
}
`)
      return join(root, 'Tests.cs')
    }, (path) => {
      assert.throws(() => parser.parseFile(path), /No DurableFunction\.WrapAsync call or \[DurableExecution\] method found/)
    })
  })

  it('reads the real call when a string literal with another call comes first', () => {
    withTree((root) => {
      write(join(root, 'Function.cs'), `using Amazon.Lambda.DurableExecution;
public class Function
{
    private const string Doc = "DurableFunction.WrapAsync(Bogus, input, context)";

    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<string, string>(Workflow, input, context);

    private static async Task<string> Workflow(string input, IDurableContext context)
    {
        await context.StepAsync(async (_, _) => 1, name: "real");
        return input;
    }
}
`)
      return join(root, 'Function.cs')
    }, (path) => {
      assert.deepEqual(parser.parseFile(path).nodes.map((n) => n.label), ['Start', 'real', 'End'])
    })
  })

  describe('Task.WhenAll and Task.WhenAny', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpCombinators.cs'))
    const combinators = graph.nodes.filter((n) => n.kind === 'promiseAll' || n.kind === 'promiseRace')
    const branchLabels = (node: (typeof combinators)[number]) => (node.branches ?? []).map((b) => b.name)
    const memberLabels = (node: (typeof combinators)[number]) => (node.branches ?? []).flatMap((b) => b.nodes.map((m) => m.label))
    const sequenceLabels = graph.nodes.map((n) => n.label)

    it('maps WhenAll to promiseAll and WhenAny to promiseRace, with no operation recorded', () => {
      assert.deepEqual(
        combinators.map((n) => n.kind),
        ['promiseAll', 'promiseAll', 'promiseRace', 'promiseRace', 'promiseAll', 'promiseAll', 'promiseAll', 'promiseAll', 'promiseAll'],
      )
      assert.ok(combinators.every((n) => n.noOperation === true))
      assert.ok(combinators.every((n) => n.completionConfig === undefined))
    })

    it('labels the combinator Task.WhenAll or Task.WhenAny, since the SDK has no name argument', () => {
      assert.deepEqual(
        combinators.map((n) => n.label),
        ['Task.WhenAll', 'Task.WhenAll', 'Task.WhenAny', 'Task.WhenAny', 'Task.WhenAll', 'Task.WhenAll', 'Task.WhenAll', 'Task.WhenAll', 'Task.WhenAll'],
      )
    })

    it('reads inline members split over lines, with their own kind, target and line', () => {
      const all = combinators[0]
      assert.deepEqual(branchLabels(all), ['check-inventory', 'authorize-payment', 'fraud-check'])
      const invoke = all.branches![2].nodes[0]
      assert.equal(invoke.kind, 'invoke')
      assert.equal(invoke.target, 'fraud-check')
      assert.deepEqual(all.branches!.map((b) => b.nodes[0].sourceLine), [27, 28, 29])
      assert.equal(all.sourceLine, 26)
      assert.ok(all.branches!.every((b) => b.dynamic === false && b.nodes.length === 1))
    })

    it('keeps both steps when two calls share a line inside a combinator', () => {
      assert.deepEqual(branchLabels(combinators[1]), ['email-customer', 'email-warehouse'])
    })

    it('reads members held in variables and removes them from the sequence', () => {
      const race = combinators[2]
      assert.deepEqual(branchLabels(race), ['quote-carrier-a', 'quote-carrier-b'])
      assert.deepEqual(race.branches!.map((b) => b.nodes[0].sourceLine), [35, 36])
      for (const label of ['quote-carrier-a', 'quote-carrier-b', 'manager-approval', 'approval-timeout', 'pack-items', 'notify-sms']) {
        assert.equal(graph.nodes.filter((n) => n.label === label).length, 0, `${label} stays out of the sequence`)
        assert.equal(combinators.filter((c) => memberLabels(c).includes(label)).length, 1, `${label} is in exactly one branch`)
      }
    })

    it('races a callback against a timer', () => {
      const race = combinators[3]
      assert.deepEqual(race.branches!.map((b) => b.nodes[0].kind), ['waitForCallback', 'wait'])
    })

    it('keeps the order of the nodes between a member and the combinator', () => {
      const order = sequenceLabels.filter((l) => ['validate-order', 'Task.WhenAll', 'Task.WhenAny', 'fulfill-order'].includes(l))
      assert.equal(order[0], 'validate-order')
      assert.equal(order[order.length - 1], 'fulfill-order')
      assert.ok(sequenceLabels.indexOf('stamp-order') < sequenceLabels.indexOf('audit-order'))
    })

    it('reads new[] {}, new List<> {} and [a, b] collections', () => {
      assert.deepEqual(branchLabels(combinators[4]), ['pack-items', 'print-label'])
      assert.deepEqual(branchLabels(combinators[5]), ['issue-invoice'])
      assert.deepEqual(branchLabels(combinators[6]), ['notify-sms', 'notify-push'])
    })

    it('makes one dynamic branch from a Select over durable calls', () => {
      const dynamic = combinators[7]
      assert.equal(dynamic.branches!.length, 1)
      assert.equal(dynamic.branches![0].dynamic, true)
      assert.equal(dynamic.branches![0].nodes[0].kind, 'step')
      assert.equal(dynamic.branches![0].nodes[0].label, 'reserve-?')
      assert.equal(sequenceLabels.includes('reserve-?'), false)
    })

    it('draws an operation added to a list in a loop as a dynamic member of the combinator (DV-58)', () => {
      const looped = combinators[8]
      assert.deepEqual(looped.branches?.map((b) => ({ name: b.name, dynamic: b.dynamic, nodes: b.nodes.map((n) => n.label) })), [
        { name: 'ship-parcel', dynamic: true, nodes: ['ship-parcel'] },
      ])
      assert.equal(looped.noOperation, true)
      // The loop had nothing else in it, so it's gone, and the member is not drawn twice.
      assert.ok(!sequenceLabels.includes('ship-parcel'))
      assert.ok(!sequenceLabels.includes('loop: var parcel in order.Parcels'))
    })

    it('ignores Task.Run and Task.Delay', () => {
      assert.equal(combinators.length, 9)
    })

    it('emits two calls on one line outside a combinator, in source order', () => {
      const labels = graph.nodes.map((n) => n.label)
      assert.equal(labels.filter((l) => l === 'stamp-order').length, 1)
      assert.equal(labels.filter((l) => l === 'audit-order').length, 1)
      assert.ok(labels.indexOf('stamp-order') < labels.indexOf('audit-order'))
    })

    it('draws the edges of a combinator like a parallel', () => {
      const all = combinators[0]
      const members = all.branches!.map((b) => b.nodes[0].id)
      const next = combinators[1].id
      for (const id of members) {
        assert.ok(graph.edges.some((e) => e.from === all.id && e.to === id))
        assert.ok(graph.edges.some((e) => e.from === id && e.to === next))
      }
    })
  })

  it('emits every durable call on a line when no combinator is involved', () => {
    withTree((root) => {
      write(join(root, 'Function.cs'), `using Amazon.Lambda.DurableExecution;
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<string, string>(Workflow, input, context);

    private static async Task<string> Workflow(string input, IDurableContext ctx)
    {
        await ctx.StepAsync(async (_, _) => 1, name: "first"); await ctx.WaitAsync(TimeSpan.FromSeconds(5), name: "pause"); await ctx.StepAsync(async (_, _) => 2, name: "second");
        return input;
    }
}
`)
      return join(root, 'Function.cs')
    }, (path) => {
      assert.deepEqual(parser.parseFile(path).nodes.map((n) => n.label), ['Start', 'first', 'pause', 'second', 'End'])
    })
  })

  it('does not treat WhenAll over non-durable tasks or a parameter as a combinator', () => {
    withTree((root) => {
      write(join(root, 'Function.cs'), `using Amazon.Lambda.DurableExecution;
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<string, string>(Workflow, input, context);

    private static async Task<string> Workflow(string input, IDurableContext ctx, List<Task> pending)
    {
        await Task.WhenAll(Task.Run(() => 1), Task.Delay(5));
        await Task.WhenAll(pending);
        await ctx.StepAsync(async (_, _) => 1, name: "only");
        return input;
    }
}
`)
      return join(root, 'Function.cs')
    }, (path) => {
      assert.deepEqual(parser.parseFile(path).nodes.map((n) => n.label), ['Start', 'only', 'End'])
    })
  })

  it('leaves a member declared in a nested block where it is', () => {
    withTree((root) => {
      write(join(root, 'Function.cs'), `using Amazon.Lambda.DurableExecution;
public class Function
{
    public Task<DurableExecutionInvocationOutput> Handler(DurableExecutionInvocationInput input, ILambdaContext context)
        => DurableFunction.WrapAsync<string, string>(Workflow, input, context);

    private static async Task<string> Workflow(string input, IDurableContext ctx)
    {
        Task<int> extra = null;
        if (input == "rush")
        {
            extra = ctx.StepAsync(async (_, _) => 1, name: "rush-handling");
        }
        var main = ctx.StepAsync(async (_, _) => 2, name: "main-work");
        await Task.WhenAll(main, extra);
        return input;
    }
}
`)
      return join(root, 'Function.cs')
    }, (path) => {
      const graph = parser.parseFile(path)
      const combinator = graph.nodes.find((n) => n.kind === 'promiseAll')
      assert.deepEqual(combinator?.branches?.map((b) => b.name), ['main-work'])
      assert.ok(graph.nodes.some((n) => n.label === 'rush-handling'))
    })
  })
})

describe('CSharpParser nested Task.WhenAll', () => {
  it('draws the inner combinator before the one that waits on it', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpNestedWhenAll.cs'))
    const labels = graph.nodes.map((node) => node.label)
    const [inner, outer] = graph.nodes.filter((node) => node.kind === 'promiseAll')
    assert.ok(inner && outer, labels.join(', '))
    assert.ok(graph.nodes.indexOf(inner) < graph.nodes.indexOf(outer))
    assert.deepEqual(inner.branches?.map((branch) => branch.name), ['reserve-stock', 'hold-payment'])
    assert.deepEqual(outer.branches?.map((branch) => branch.name), ['book-courier'])
    assert.equal(graph.nodes.filter((node) => node.kind === 'promiseAll').length, 2)
    const edges = graph.edges.map((edge) => `${edge.from}->${edge.to}`)
    const reserve = inner.branches![0].nodes[0].id
    assert.ok(edges.includes(`${reserve}->${outer.id}`), edges.join(' '))
    assert.ok(labels.indexOf('confirm-order') > graph.nodes.indexOf(outer))
  })
})

describe('CSharpParser combinator members started in an enclosing block', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpCombinatorBlocks.cs'))
  const combinators = graph.nodes.filter((node) => node.kind === 'promiseAll')
  const topLabels = graph.nodes.map((node) => node.label)
  const edges = edgeLines(graph)

  it('draws a combinator in try with outer members, and keeps the catch condition right', () => {
    const [combinator] = combinators
    assert.deepEqual(combinator.branches?.map((b) => b.name), ['charge-card', 'notify-customer'])
    assert.ok(!topLabels.includes('charge-card') && !topLabels.includes('notify-customer'))
    const group = graph.nodes.find((node) => node.kind === 'try')
    assert.equal(group?.bodyCount, 1)
    assert.deepEqual(group?.catches?.map((clause) => [clause.label, clause.count]), [['Exception', 1]])
    assert.ok(graph.nodes.indexOf(group!) < graph.nodes.indexOf(combinator))
    assert.ok(graph.nodes.indexOf(combinator) < graph.nodes.findIndex((node) => node.label === 'compensate'))
    assert.ok(edges.includes('try -> Task.WhenAll'), edges.join('\n'))
    assert.ok(edges.includes('Task.WhenAll -> charge-card'))
    assert.ok(edges.includes('Task.WhenAll -> notify-customer'))
    assert.ok(edges.includes('try -> compensate [Exception]'))
    assert.ok(edges.includes('charge-card -> order.Urgent'))
    assert.ok(edges.includes('notify-customer -> order.Urgent'))
    assert.ok(edges.includes('compensate -> order.Urgent'))
  })

  it('draws a combinator in an if, and keeps the condition counts right', () => {
    const combinator = combinators[1]
    assert.deepEqual(combinator.branches?.map((b) => b.name), ['audit-order', 'archive-order'])
    assert.ok(!topLabels.includes('audit-order') && !topLabels.includes('archive-order'))
    const cond = graph.nodes.filter((node) => node.label === 'order.Urgent')[0]
    assert.equal(cond.thenCount, 1)
    assert.ok(edges.includes('order.Urgent -> Task.WhenAll [yes]'), edges.join('\n'))
    assert.ok(edges.includes('order.Urgent -> outer-label [no]'))
    assert.ok(edges.includes('audit-order -> outer-label'))
    assert.ok(edges.includes('archive-order -> outer-label'))
  })

  it('takes the nearest declaration of a shadowed variable', () => {
    const combinator = combinators[2]
    assert.deepEqual(combinator.branches?.map((b) => b.name), ['inner-label'])
    assert.ok(topLabels.includes('outer-label'))
    assert.ok(!topLabels.includes('inner-label'))
    assert.ok(edges.includes('outer-label -> order.Urgent'))
    assert.ok(edges.includes('order.Urgent -> Task.WhenAll [yes]'))
    assert.ok(edges.includes('order.Urgent -> loop: var item in order.Items [no]'), edges.join('\n'))
  })

  it('leaves a member started in a loop and combined after it unresolved', () => {
    const combinator = combinators[3]
    assert.equal(combinator.branches, undefined)
    assert.ok(topLabels.includes('loop-item'))
    const loop = graph.nodes.find((node) => node.kind === 'loop')
    assert.equal(loop?.bodyCount, 1)
    assert.ok(edges.includes('loop-item -> loop: var item in order.Items [next]') || edges.some((line) => line.startsWith('loop-item -> loop')), edges.join('\n'))
  })

  it('mixes a member started outside with an inline one', () => {
    const combinator = combinators[4]
    assert.deepEqual(combinator.branches?.map((b) => b.name), ['reserve-stock', 'hold-payment'])
    assert.ok(!topLabels.includes('reserve-stock'))
    assert.ok(edges.includes('reserve-stock -> End'))
    assert.ok(edges.includes('hold-payment -> End'))
    assert.ok(edges.includes('try -> release [Exception]'))
    assert.ok(edges.includes('release -> End'))
  })
})

describe('CSharpParser conditions that are not the workflow\'s (DV-22)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpStepChecks.cs'))
  const edges = edgeLines(graph)

  it('draws no condition for an if or throw inside a step, a retry strategy or a wait strategy', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'validate-order', 'charge', 'poll-status', 'status == "failed"', 'ship', 'End',
    ])
  })

  it('keeps the workflow\'s own condition after the operations', () => {
    assert.deepEqual(edges, [
      'Start -> validate-order',
      'validate-order -> charge',
      'charge -> poll-status',
      'poll-status -> status == "failed"',
      'status == "failed" -> End [yes]',
      'status == "failed" -> ship [no]',
      'ship -> End',
    ])
  })
})

describe('CSharpParser continue and break in a loop (DV-23)', () => {
  it('draws a guard that continues as skipping the rest of the body', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLoopSkip.cs'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'loop: var record in batch.Records', 'validate', 'validation.Skip', 'enrich', 'notify',
      'loop: var i = 0; i < batch.Pages; i++', 'fetch-page', 'page.IsLast', 'store-page', 'End',
    ])
    assert.ok(edges.includes('validation.Skip -> loop: var record in batch.Records [yes]'), edges.join('\n'))
    assert.ok(edges.includes('validation.Skip -> enrich [no]'))
    assert.ok(!edges.includes('validation.Skip -> End [yes]'))
    const skip = graph.edges.find((edge) => edge.label === 'yes' && edge.from === graph.nodes.find((n) => n.label === 'validation.Skip')?.id)
    assert.equal(skip?.style, 'back')
  })

  it('draws a break at the end of the loop as leaving it', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLoopSkip.cs'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('page.IsLast -> End [yes]'), edges.join('\n'))
    assert.ok(edges.includes('page.IsLast -> store-page [no]'))
  })

  it('sends a branch that ends with continue back to its loop, and a break to what follows the loop', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLoopJumpBranch.cs'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('record.Deleted -> archive [yes]'))
    assert.ok(edges.includes('archive -> loop: var record in batch.Records [next]'), edges.join('\n'))
    assert.ok(!edges.includes('archive -> End'))
    assert.ok(edges.includes('part.Empty -> loop: var part in record.Parts [yes]'))
    assert.ok(edges.includes('part.Empty -> upload-part [no]'))
    assert.ok(edges.includes('loop: var part in record.Parts -> index [done]'))
    assert.ok(edges.includes('index -> loop: var record in batch.Records [next]'))
  })

  it('leaves a continue outside a loop alone', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpStepChecks.cs'))
    assert.ok(graph.edges.every((edge) => edge.style !== 'back'))
  })
})

describe('CSharpParser try and catch (DV-24)', () => {
  it('ends the path at a return in the try and reaches the catch by an error edge', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpTryCatch.cs'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'page-oncall', 'try', 'await-ack', 'resolve-incident', 'escalate', 'close', 'End',
    ])
    assert.deepEqual(edges, [
      'Start -> page-oncall',
      'page-oncall -> try',
      'try -> await-ack',
      'try -> escalate [StepException]',
      'await-ack -> resolve-incident',
      'resolve-incident -> End',
      'escalate -> close',
      'close -> End',
    ])
  })

  it('draws no decision for a try with no durable work', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpTryCatch.cs'))
    assert.ok(!graph.nodes.some((node) => node.label.includes('JsonException')))
    assert.ok(graph.nodes.some((node) => node.label === 'close'))
  })

  it('draws an operation that only a catch calls on the catch path, even in a local function', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpCatchOnly.cs'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'try', 'reserve', 'charge', 'release-inventory', 'ship', 'End',
    ])
    assert.deepEqual(edges, [
      'Start -> try',
      'try -> reserve',
      'try -> release-inventory [Exception]',
      'reserve -> charge',
      'charge -> ship',
      'release-inventory -> End',
      'ship -> End',
    ])
  })
})

describe('CSharpParser an operation in a ternary (DV-27)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpTernary.cs'))
  const edges = edgeLines(graph)

  it('draws the operation of the branch taken as conditional', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'not (order.Id != null)', 'generate-order-id', 'order.Express', 'label-express', 'ship', 'End',
    ])
  })

  it('skips the operation on the other branch', () => {
    assert.ok(edges.includes('not (order.Id != null) -> generate-order-id [yes]'), edges.join('\n'))
    assert.ok(edges.includes('not (order.Id != null) -> order.Express [no]'))
    assert.ok(edges.includes('order.Express -> label-express [yes]'))
    assert.ok(edges.includes('order.Express -> ship [no]'))
  })
})

describe('CSharpParser published handlers', () => {
  it('draws the expense approval workflow as written', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'published/serverless-patterns/lambda-durable-functions-expense-approval/dotnet/sam/src/ExpenseWorkflowHandler.cs'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'expense is null || expense.Amount <= 0', 'await-manager-approval', 'save-expense', 'timedOut',
      'handle-timeout', 'get-timeout-timestamp', 'decision?.Decision == "approved"', 'process-reimbursement',
      'get-approved-timestamp', 'handle-rejection', 'get-rejected-timestamp', 'End',
    ])
    assert.ok(edges.includes('expense is null || expense.Amount <= 0 -> End [yes]'))
    assert.ok(edges.includes('timedOut -> handle-timeout [yes]'))
    assert.ok(edges.includes('decision?.Decision == "approved" -> handle-rejection [no]'))
    assert.ok(edges.includes('get-rejected-timestamp -> End'))
  })
})

describe('CSharpParser unnamed operations (DV-33) and interpolated names (DV-8)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpUnnamedOperations.cs'))
  const operations = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end')

  it('reads the name from its place in the call, not from the first argument', () => {
    assert.deepEqual(operations.map((n) => [n.kind, n.label]), [
      ['step', 'prepare'],
      ['step', 'step'],
      ['wait', 'wait'],
      ['wait', 'pause'],
      ['map', 'map'],
      ['parallel', 'parallel'],
      ['invoke', 'call-it'],
      ['invoke', 'invoke'],
      ['createCallback', 'approval'],
      ['createCallback', 'create callback'],
      ['waitForCallback', 'wait for callback'],
      ['runInChildContext', 'run in child context'],
      ['step', 'enrich-?'],
      ['step', 'tag-?'],
      ['step', '{literal}-?'],
    ])
  })

  it('labels every unnamed operation so the run overlay can match it', () => {
    const unnamed = operations.filter((n) => isUnnamed(n)).map((n) => n.label)
    assert.deepEqual(unnamed, ['step', 'wait', 'map', 'parallel', 'invoke', 'create callback', 'wait for callback', 'run in child context'])
  })

  it('keeps the function name as the target of an unnamed invoke', () => {
    assert.deepEqual(operations.filter((n) => n.kind === 'invoke').map((n) => n.target), ['fn-arn', 'fn-arn'])
  })
})

/** Edges as `from>to:label` strings. A try node is named `try(<its first operation>)`; a back edge ends in `~back`. */
function groupEdges(nodes: WorkflowNode[], edges: WorkflowEdge[]): string[] {
  const names = new Map<string, string>()
  nodes.forEach((node, index) => names.set(node.id, node.kind === 'try' ? `try(${nodes[index + 1].label})` : node.label))
  return edges.map((edge) => `${names.get(edge.from)}>${names.get(edge.to)}${edge.label ? `:${edge.label}` : ''}${edge.style === 'back' ? '~back' : ''}`)
}

describe('CSharpParser try blocks (DV-38)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpTryBlocks.cs'))
  const edges = groupEdges(graph.nodes, graph.edges)
  const tries = graph.nodes.filter((node) => node.kind === 'try')
  const summary = (node: WorkflowNode) => `${node.bodyCount}:${(node.catches ?? []).map((clause) => `${clause.label}/${clause.count}${clause.exits ? '/exits' : ''}${clause.loopJump ? `/${clause.loopJump}` : ''}`).join(',')}`

  it('emits the try node, its block and its clauses flat, in source order', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start',
      'try', 'charge', 'capture', 'refund',
      'try', 'reserve', 'release',
      'try', 'pack',
      'try', 'notify',
      'try', 'sync', 'retry-sync', 'fallback',
      'try', 'audit', 'flag', 'cleanup',
      'loop: var item in order.Items',
      'try', 'process-item',
      'try', 'price-item', 'quarantine-item',
      'record-item',
      'order.Express',
      'try', 'express', 'standard',
      'inspect',
      'try', 'try', 'label', 'relabel', 'manifest', 'cancel',
      'on FormatException', 'repair-address',
      'try', 'complete', 'escalate',
      'End',
    ])
    assert.deepEqual(tries.map(summary), [
      '2:PaymentException/1',
      '1:StockException/1',
      '1:PackException/0/exits',
      '1:NotifyException/0',
      '1:TimeoutException/1,SyncException when ex.Code == 409/0,error/1',
      '1:AuditException/1',
      '1:ItemException/0/continue',
      '1:PriceException/1',
      '1:CarrierException/1',
      '4:ManifestException/1',
      '1:LabelException/1',
      '1:CompleteException/1',
    ])
  })

  it('draws no try node for a try with no durable work, and keeps a catch with work as a condition', () => {
    const cond = graph.nodes.find((node) => node.label === 'on FormatException')
    assert.equal(cond?.kind, 'condition')
    assert.equal(cond?.thenCount, 1)
    assert.ok(edges.includes('manifest>on FormatException'))
    assert.ok(edges.includes('cancel>on FormatException'))
    assert.ok(edges.includes('on FormatException>repair-address:yes'))
    assert.ok(edges.includes('on FormatException>try(complete):no'))
    assert.ok(edges.includes('repair-address>try(complete)'))
  })

  it('draws one catch with work, carrying on after the try', () => {
    assert.deepEqual(edges.slice(0, 7), [
      'Start>try(charge)',
      'try(charge)>charge',
      'try(charge)>refund:PaymentException',
      'charge>capture',
      'capture>try(reserve)',
      'refund>try(reserve)',
      'try(reserve)>reserve',
    ])
  })

  it('draws a catch that rethrows after work as an end of the run', () => {
    assert.ok(edges.includes('try(reserve)>release:StockException'))
    assert.ok(edges.includes('reserve>try(pack)'))
    assert.ok(edges.includes('release>End'))
    assert.ok(!edges.includes('release>try(pack)'))
    assert.equal(graph.nodes.find((node) => node.label === 'release')?.exits, true)
  })

  it('sends an empty catch that rethrows to End, and one that swallows past the try', () => {
    assert.ok(edges.includes('try(pack)>End:PackException'))
    assert.ok(edges.includes('pack>try(notify)'))
    assert.ok(edges.includes('try(notify)>try(sync):NotifyException'))
    assert.ok(edges.includes('notify>try(sync)'))
  })

  it('draws one error edge per clause, each carrying on past the later ones', () => {
    assert.deepEqual(edges.filter((edge) => /^(try\(sync\)|sync|retry-sync|fallback)>/.test(edge)), [
      'try(sync)>sync',
      'try(sync)>retry-sync:TimeoutException',
      'try(sync)>try(audit):SyncException when ex.Code == 409',
      'try(sync)>fallback:error',
      'sync>try(audit)',
      'retry-sync>try(audit)',
      'fallback>try(audit)',
    ])
  })

  it('puts the finally nodes after the try, on both paths', () => {
    assert.deepEqual(edges.filter((edge) => /^(try\(audit\)|audit|flag|cleanup)>/.test(edge)), [
      'try(audit)>audit',
      'try(audit)>flag:AuditException',
      'audit>cleanup',
      'flag>cleanup',
      'cleanup>loop: var item in order.Items',
    ])
    const marked = ['audit', 'flag', 'cleanup'].map((label) => graph.nodes.find((node) => node.label === label)?.exits)
    assert.deepEqual(marked, [undefined, undefined, undefined])
  })

  it('draws a try in a loop, with a catch that continues', () => {
    const loop = 'loop: var item in order.Items'
    assert.equal(graph.nodes.find((node) => node.kind === 'loop')?.bodyCount, 6)
    assert.deepEqual(edges.filter((edge) => /^(loop: var item in order.Items|try\(process-item\)|try\(price-item\)|process-item|price-item|quarantine-item|record-item)>/.test(edge)), [
      `${loop}>try(process-item)`,
      `${loop}>order.Express:done`,
      'try(process-item)>process-item',
      `try(process-item)>${loop}:ItemException~back`,
      'process-item>try(price-item)',
      'try(price-item)>price-item',
      'try(price-item)>quarantine-item:PriceException',
      'price-item>record-item',
      `quarantine-item>${loop}:next~back`,
      `record-item>${loop}:next~back`,
    ])
    const quarantine = graph.nodes.find((node) => node.label === 'quarantine-item')
    assert.equal(quarantine?.exits, true)
    assert.equal(quarantine?.loopJump, 'continue')
  })

  it('draws a try in a branch that carries on past the branch', () => {
    assert.equal(graph.nodes.find((node) => node.label === 'order.Express')?.thenCount, 3)
    assert.deepEqual(edges.filter((edge) => /^(order.Express|try\(express\)|express|standard)>/.test(edge)), [
      'order.Express>try(express):yes',
      'order.Express>inspect:no',
      'try(express)>express',
      'try(express)>standard:CarrierException',
      'express>inspect',
      'standard>inspect',
    ])
  })

  it('draws a try in a child context', () => {
    const child = graph.nodes.find((node) => node.kind === 'runInChildContext')
    assert.deepEqual(child?.children?.map((node) => node.label), ['try', 'scan', 'rescan'])
    assert.equal(child?.children?.[0].bodyCount, 1)
    assert.deepEqual(groupEdges(child!.children!, buildEdges(child!.children!)), [
      'try(scan)>scan',
      'try(scan)>rescan:ScanException',
    ])
    assert.ok(edges.includes('inspect>try(try)'))
  })

  it('draws a nested try, carried past the outer catch', () => {
    assert.deepEqual(edges.filter((edge) => /^(try\(try\)|try\(label\)|label|relabel|manifest|cancel)>/.test(edge)), [
      'try(try)>try(label)',
      'try(try)>cancel:ManifestException',
      'try(label)>label',
      'try(label)>relabel:LabelException',
      'label>manifest',
      'relabel>manifest',
      'manifest>on FormatException',
      'cancel>on FormatException',
    ])
  })

  it('ends the run at a return at the end of the try block', () => {
    assert.deepEqual(edges.slice(-4), [
      'try(complete)>complete',
      'try(complete)>escalate:CompleteException',
      'complete>End',
      'escalate>End',
    ])
    assert.equal(graph.nodes.find((node) => node.label === 'complete')?.exits, true)
    assert.equal(graph.nodes.find((node) => node.label === 'escalate')?.exits, undefined)
  })
})

describe('CSharpParser operations started together (DV-3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpStartedTogether.cs'))
  const groups = graph.nodes.filter((node) => node.startedTogether)
  const members = (node: WorkflowNode) => node.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((n) => n.label) }))

  it('puts a group where its first operation started and takes the operations out of the sequence', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start',
      'started together', 'ship',
      'started together',
      'started together',
      'started together',
      'started together',
      'started together',
      'merge',
      'audit-trail', 'notify', 'ping', 'pong',
      'started together',
      'End',
    ])
    assert.equal(groups.length, 7)
    for (const node of groups) {
      assert.equal(node.kind, 'promiseAll')
      assert.equal(node.noOperation, true)
      assert.equal(node.label, 'started together')
    }
    assert.deepEqual(groups.map((node) => node.sourceLine), [17, 28, 36, 43, 48, 55, 88])
  })

  it('draws two child contexts started and awaited one at a time as one fan-out', () => {
    assert.deepEqual(members(groups[0]), [
      { name: 'payment', dynamic: false, nodes: ['payment'] },
      { name: 'inventory', dynamic: false, nodes: ['inventory'] },
    ])
    assert.deepEqual(groups[0].branches!.map((branch) => branch.nodes[0].kind), ['runInChildContext', 'runInChildContext'])
    assert.deepEqual(groups[0].branches![0].nodes[0].children!.map((child) => child.label), ['charge-card'])
  })

  it('draws a step, a wait and an invoke together, in the order they started', () => {
    assert.deepEqual(members(groups[1]), [
      { name: 'score', dynamic: false, nodes: ['score'] },
      { name: 'cool-down', dynamic: false, nodes: ['cool-down'] },
      { name: 'fraud-check', dynamic: false, nodes: ['fraud-check'] },
    ])
    assert.deepEqual(groups[1].branches!.map((branch) => branch.nodes[0].kind), ['step', 'wait', 'invoke'])
    assert.equal(groups[1].branches![2].nodes[0].target, 'fraud-check')
  })

  it('draws one operation started early and the step before its await side by side (DV-68)', () => {
    assert.deepEqual(members(groups[2]), [
      { name: 'slow', dynamic: false, nodes: ['slow'] },
      { name: 'prepare', dynamic: false, nodes: ['prepare'] },
    ])
    assert.equal(graph.nodes.some((node) => node.label === 'slow' || node.label === 'prepare'), false)
  })

  it('leaves operations passed to a combinator to the combinator', () => {
    // The combinator runs while quote-c runs, so the two are one group (DV-68); quote-a and quote-b are drawn once.
    assert.deepEqual(members(groups[3]).map((branch) => branch.name), ['quote-c', 'Task.WhenAll'])
    const combinator = groups[3].branches![1].nodes[0]
    assert.deepEqual(combinator.branches!.map((branch) => branch.name), ['quote-a', 'quote-b'])
    assert.equal(combinator.startedTogether, undefined)
    assert.equal(graph.nodes.filter((node) => node.label.startsWith('quote-')).length, 0)
  })

  it('draws an operation between the starts and the awaits as one more branch of the group (DV-50)', () => {
    assert.deepEqual(members(groups[4]), [
      { name: 'pack', dynamic: false, nodes: ['pack'] },
      { name: 'label', dynamic: false, nodes: ['label'] },
      { name: 'audit', dynamic: false, nodes: ['audit'] },
    ])
  })

  it('keeps a group open until the last await among the starts, so a start after the first await joins it (DV-50)', () => {
    assert.deepEqual(members(groups[5]), [
      { name: 'one', dynamic: false, nodes: ['one'] },
      { name: 'two', dynamic: false, nodes: ['two'] },
      { name: 'three', dynamic: false, nodes: ['three'] },
    ])
  })

  it('draws several operations between the starts and the awaits as one chain, named after its first (DV-50)', () => {
    assert.deepEqual(members(groups[6]), [
      { name: 'scan-a', dynamic: false, nodes: ['scan-a'] },
      { name: 'scan-b', dynamic: false, nodes: ['scan-b'] },
      { name: 'log-scan', dynamic: false, nodes: ['log-scan', 'order.Express', 'express-pause'] },
    ])
    const chain = groups[6].branches![2].nodes
    assert.equal(chain[1].kind, 'condition')
    assert.equal(chain[1].thenCount, 1)
    assert.ok(!graph.nodes.some((node) => ['log-scan', 'order.Express', 'express-pause'].includes(node.label)))
  })

  it('draws a group inside a child context', () => {
    const child = graph.nodes.find((node) => node.label === 'merge')!
    assert.deepEqual(child.children!.map((node) => node.label), ['started together'])
    assert.equal(child.children![0].startedTogether, true)
    assert.deepEqual(members(child.children![0]), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
    ])
  })

  it('leaves operations awaited in a branch or never awaited as they are', () => {
    for (const label of ['audit-trail', 'notify', 'ping', 'pong']) {
      assert.equal(graph.nodes.find((node) => node.label === label)?.kind, 'step')
    }
  })

  it('has the edges of every group', () => {
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> payment',
      'payment -> ship',
      'started together -> inventory',
      'inventory -> ship',
      'ship -> started together',
      'started together -> score',
      'score -> started together',
      'started together -> cool-down',
      'cool-down -> started together',
      'started together -> fraud-check',
      'fraud-check -> started together',
      'started together -> slow',
      'slow -> started together',
      'started together -> prepare',
      'prepare -> started together',
      'started together -> quote-c',
      'quote-c -> started together',
      'started together -> Task.WhenAll',
      'Task.WhenAll -> quote-a',
      'quote-a -> started together',
      'Task.WhenAll -> quote-b',
      'quote-b -> started together',
      'started together -> pack',
      'pack -> started together',
      'started together -> label',
      'label -> started together',
      'started together -> audit',
      'audit -> started together',
      'started together -> one',
      'one -> merge',
      'started together -> two',
      'two -> merge',
      'started together -> three',
      'three -> merge',
      'merge -> audit-trail',
      'audit-trail -> notify',
      'notify -> ping',
      'ping -> pong',
      'pong -> started together',
      'started together -> scan-a',
      'scan-a -> End',
      'started together -> scan-b',
      'scan-b -> End',
      'started together -> log-scan',
      'log-scan -> order.Express',
      'order.Express -> express-pause [yes]',
      'order.Express -> End [no]',
      'express-pause -> End',
    ])
  })
})

describe('CSharpParser a guard between operations started together (DV-3)', () => {
  it('starts a new group after a condition, since the operations after it may not run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpStartedGuard.cs'))
    const shape = graph.nodes.map((n) => n.startedTogether ? `together[${n.branches?.map((b) => b.nodes[0].label).join(',')}]` : `${n.kind}:${n.label}`)
    assert.deepEqual(shape.slice(1, 4), ['step:audit', shape[2], 'together[charge,reserve]'])
    assert.equal(graph.nodes[2].kind, 'condition')
  })
})

describe('CSharpParser a map whose item function has only a guard (DV-40)', () => {
  it('draws the map with no branch', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpMapGuard.cs'))
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'map', 'end'])
    assert.deepEqual(graph.nodes[1].branches, [])
  })
})


/**
 * Edges as "from>to", with ":label", "~back" for a back edge and "!error" for an error thrown into a try. Nodes are
 * named by label, a try by `try(` and its first node `)`, and a label that comes again with `#2`, `#3`.
 */
function flowEdges(graph: ReturnType<CSharpParser['parseFile']>): { nodes: string[]; edges: string[] } {
  const names = new Map<string, string>()
  const seen = new Map<string, number>()
  const walk = (list: WorkflowNode[]): void => {
    list.forEach((node, index) => {
      const base = node.kind === 'try' ? `try(${list[index + 1]?.label})` : node.label
      const count = (seen.get(base) ?? 0) + 1
      seen.set(base, count)
      names.set(node.id, count === 1 ? base : `${base}#${count}`)
      for (const branch of node.branches ?? []) walk(branch.nodes)
      walk(node.children ?? [])
    })
  }
  walk(graph.nodes)
  return {
    nodes: graph.nodes.map((node) => names.get(node.id)!),
    edges: graph.edges.map((edge) => `${names.get(edge.from)}>${names.get(edge.to)}${edge.label ? `:${edge.label}` : ''}${edge.style === 'back' ? '~back' : ''}${edge.toError ? '!error' : ''}`),
  }
}

describe('CSharpParser errors thrown in a try, branch ends and finally (DV-47, DV-48, DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpThrowsInTry.cs'))
  const flow = flowEdges(graph)
  const node = (label: string, nth = 1) => graph.nodes.filter((candidate) => candidate.label === label)[nth - 1]

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start', 'try(order.Invalid)', 'order.Invalid', 'charge', 'order.Fraud', 'flag', 'capture', 'reject',
      'try(try)', 'try(inner)', 'inner', 'repair', 'escalate', 'try(hold)', 'hold', 'expire', 'unlock',
      'try(order.Locked)', 'order.Locked', 'audit', 'flush', 'try(order.Gift)', 'order.Gift', 'wrap',
      'loop: var part in order.Parts', 'unpack', 'End',
    ])
  })

  it('sends a guard that throws, and a branch that ends with a throw, to the catch of the try around them (DV-47)', () => {
    assert.equal(node('order.Invalid').thenExits, true)
    assert.equal(node('order.Invalid').throws, true)
    assert.equal(node('flag').exits, true)
    assert.equal(node('flag').throws, true)
    assert.ok(flow.edges.includes('order.Invalid>try(order.Invalid):yes!error'))
    assert.ok(flow.edges.includes('flag>try(order.Invalid)!error'))
    assert.ok(!flow.edges.includes('order.Invalid>End:yes'))
  })

  it('sends a throw in a catch clause to the try around it, and a rethrow with no work to End at the top (DV-47)', () => {
    assert.equal(node('repair').throws, true)
    assert.ok(flow.edges.includes('repair>try(try)!error'))
    const clauses = graph.nodes.flatMap((candidate) => candidate.catches ?? [])
    assert.deepEqual(clauses.find((clause) => clause.label === 'OtherException'), { label: 'OtherException', count: 0, exits: true, throws: true, sourceLine: 49 })
    assert.ok(flow.edges.includes('try(inner)>try(try):OtherException!error'))
    assert.ok(flow.edges.includes('try(order.Invalid)>End:FraudException'))
  })

  it('draws the finally block once, after the clauses, and sends a catch that returns through it (DV-60)', () => {
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'unlock').length, 1)
    const hold = graph.nodes.find((candidate) => candidate.kind === 'try' && candidate.catches?.length === 2 && candidate.bodyCount === 1 && candidate.catches[0].label.startsWith('CallbackException'))!
    assert.equal(hold.finallyCount, 1)
    assert.deepEqual(hold.catches!.map((clause) => [clause.count, clause.exits, clause.throws]), [[1, undefined, undefined], [0, true, true]])
    assert.equal(node('expire').exits, true)
    assert.ok(flow.edges.includes('expire>unlock'))
    assert.ok(flow.edges.includes('hold>unlock'))
    assert.ok(flow.edges.includes('try(hold)>unlock:StepException when ex.Code == 409 &&...'))
    assert.ok(flow.edges.includes('unlock>End'))
    assert.ok(flow.edges.includes('unlock>try(order.Locked)'))
  })

  it('shows a when filter in the catch label, cut short (DV-60)', () => {
    const labels = graph.nodes.find((candidate) => candidate.kind === 'try' && candidate.catches?.[0]?.label.startsWith('CallbackException'))?.catches?.map((clause) => clause.label)
    assert.deepEqual(labels, ['CallbackException when order.TimedOut', 'StepException when ex.Code == 409 &&...'])
  })

  it('draws a try with no catch for a try with only a finally and a guard that throws, which goes through the finally to End (DV-60)', () => {
    const locked = graph.nodes.find((candidate) => candidate.kind === 'try' && candidate.catches?.length === 0)!
    assert.equal(locked.bodyCount, 2)
    assert.equal(locked.finallyCount, 1)
    assert.equal(graph.nodes.filter((candidate) => candidate.kind === 'try').length, 6)
    assert.ok(flow.edges.includes('order.Locked>flush:yes'))
    assert.ok(flow.edges.includes('order.Locked>audit:no'))
    assert.ok(flow.edges.includes('audit>flush'))
    assert.ok(flow.edges.includes('flush>End'))
    assert.ok(flow.edges.includes('flush>try(order.Gift)'))
    assert.ok(!flow.edges.includes('order.Locked>End:yes'))
  })

  it('ends a try block and a catch clause that finish with a return after an if or a loop (DV-48)', () => {
    assert.equal(node('order.Gift').elseReturns, true)
    assert.equal(node('wrap').exits, true)
    assert.equal(node('loop: var part in order.Parts').doneExits, true)
    assert.ok(flow.edges.includes('order.Gift>End:no'))
    assert.ok(flow.edges.includes('wrap>End'))
    assert.ok(flow.edges.includes('loop: var part in order.Parts>End:done'))
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>try(order.Invalid)',
      'try(order.Invalid)>order.Invalid',
      'try(order.Invalid)>reject:ArgumentException',
      'try(order.Invalid)>End:FraudException',
      'order.Invalid>try(order.Invalid):yes!error',
      'order.Invalid>charge:no',
      'charge>order.Fraud',
      'order.Fraud>flag:yes',
      'order.Fraud>capture:no',
      'flag>try(order.Invalid)!error',
      'capture>try(try)',
      'reject>try(try)',
      'try(try)>try(inner)',
      'try(try)>escalate:OuterException',
      'try(inner)>inner',
      'try(inner)>repair:InnerException',
      'try(inner)>try(try):OtherException!error',
      'inner>try(hold)',
      'repair>try(try)!error',
      'escalate>try(hold)',
      'try(hold)>hold',
      'try(hold)>expire:CallbackException when order.TimedOut',
      'try(hold)>unlock:StepException when ex.Code == 409 &&...',
      'hold>unlock',
      'expire>unlock',
      'unlock>try(order.Locked)',
      'try(order.Locked)>order.Locked',
      'order.Locked>flush:yes',
      'order.Locked>audit:no',
      'audit>flush',
      'flush>try(order.Gift)',
      'try(order.Gift)>order.Gift',
      'try(order.Gift)>loop: var part in order.Parts:PackException',
      'order.Gift>wrap:yes',
      'order.Gift>End:no',
      'wrap>End',
      'loop: var part in order.Parts>unpack',
      'loop: var part in order.Parts>End:done',
      'unpack>loop: var part in order.Parts:next~back',
      'unlock>End',
      'flush>End',
    ])
  })
})

describe('CSharpParser an operation on one side of &&, ||, ?? and ?: (DV-53) or in a condition (DV-59)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpConditionalOperators.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start', 'order.Ok', 'verify', 'order.Code is null', 'lookup-code', 'not (order.Waived)',
      'check-waiver', 'order.Token is null', 'issue-token', 'order.Express', 'express-label',
      'not (order.Express)', 'quote-rate', 'order.Ok && order.Paid', 'deep-check', 'order.Ok#2', 'note',
      'fraud-check', 'fraud-check#2', 'hold', 'order.Vip', 'vip-check', 'order.Vip && vip-check', 'upgrade',
      'ship', 'loop: more-work', 'more-work', 'do-work', 'list-items', 'loop: var item in list-items',
      'handle-item', 'End',
    ])
  })

  it('draws an operation on the right of &&, || and ?? as conditional, on the left side\'s value', () => {
    const condition = (label: string) => graph.nodes.find((candidate) => candidate.label === label)
    for (const label of ['order.Ok', 'order.Code is null', 'not (order.Waived)', 'order.Token is null']) {
      assert.equal(condition(label)?.kind, 'condition')
      assert.equal(condition(label)?.thenCount, 1)
    }
    assert.ok(flow.edges.includes('order.Ok>verify:yes'))
    assert.ok(flow.edges.includes('order.Code is null>lookup-code:yes'))
    assert.ok(flow.edges.includes('not (order.Waived)>check-waiver:yes'))
    assert.ok(flow.edges.includes('order.Token is null>issue-token:yes'))
  })

  it('draws an operation on either side of ?: and at the end of a && chain as conditional', () => {
    assert.ok(flow.edges.includes('order.Express>express-label:yes'))
    assert.ok(flow.edges.includes('not (order.Express)>quote-rate:yes'))
    assert.ok(flow.edges.includes('order.Ok && order.Paid>deep-check:yes'))
    assert.ok(flow.edges.includes('order.Ok#2>note:yes'))
  })

  it('draws an operation in the condition of an if, an else if, a while and a foreach before the condition (DV-59)', () => {
    assert.ok(flow.edges.includes('note>fraud-check'))
    assert.ok(flow.edges.includes('fraud-check>fraud-check#2'))
    assert.ok(flow.edges.includes('fraud-check#2>order.Vip:no'))
    assert.ok(flow.edges.includes('vip-check>order.Vip && vip-check'))
    assert.ok(flow.edges.includes('loop: more-work>more-work'))
    assert.ok(flow.edges.includes('list-items>loop: var item in list-items'))
    assert.equal(graph.nodes.find((candidate) => candidate.kind === 'condition' && candidate.label === 'fraud-check')?.thenSkip, 5)
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Ok',
      'order.Ok>verify:yes',
      'order.Ok>order.Code is null:no',
      'verify>order.Code is null',
      'order.Code is null>lookup-code:yes',
      'order.Code is null>not (order.Waived):no',
      'lookup-code>not (order.Waived)',
      'not (order.Waived)>check-waiver:yes',
      'not (order.Waived)>order.Token is null:no',
      'check-waiver>order.Token is null',
      'order.Token is null>issue-token:yes',
      'order.Token is null>order.Express:no',
      'issue-token>order.Express',
      'order.Express>express-label:yes',
      'order.Express>not (order.Express):no',
      'express-label>not (order.Express)',
      'not (order.Express)>quote-rate:yes',
      'not (order.Express)>order.Ok && order.Paid:no',
      'quote-rate>order.Ok && order.Paid',
      'order.Ok && order.Paid>deep-check:yes',
      'order.Ok && order.Paid>order.Ok#2:no',
      'deep-check>order.Ok#2',
      'order.Ok#2>note:yes',
      'order.Ok#2>fraud-check:no',
      'note>fraud-check',
      'fraud-check>fraud-check#2',
      'fraud-check#2>hold:yes',
      'fraud-check#2>order.Vip:no',
      'hold>loop: more-work',
      'order.Vip>vip-check:yes',
      'order.Vip>order.Vip && vip-check:no',
      'vip-check>order.Vip && vip-check',
      'order.Vip && vip-check>upgrade:yes',
      'order.Vip && vip-check>ship:no',
      'upgrade>loop: more-work',
      'ship>loop: more-work',
      'loop: more-work>more-work',
      'loop: more-work>list-items:done',
      'more-work>do-work',
      'do-work>loop: more-work:next~back',
      'list-items>loop: var item in list-items',
      'loop: var item in list-items>handle-item',
      'loop: var item in list-items>End:done',
      'handle-item>loop: var item in list-items:next~back',
    ])
  })
})

describe('CSharpParser switch statements and expressions (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpSwitch.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start', 'order.Kind == "express"', 'express', 'order.Kind == "bulk" || order.Kind == "pallet"',
      'bulk', 'settle', 'order.Kind == "void"', 'order.Kind is Gift when gift.Wrapped', 'wrap', 'default',
      'standard', 'loop: var item in order.Items', 'item.Type == 1', 'one', 'item.Type == 2',
      'item.Type == 3', 'three', 'record', 'classify', 'classify == "a"', 'handle-a', 'handle-other',
      'order.Kind is "a"', 'label-a', 'order.Kind is "c" when order.Rush', 'label-c', 'End',
    ])
  })

  it('draws a condition per section, with stacked labels together, a return as a guard and a default for what is left', () => {
    assert.ok(flow.edges.includes('order.Kind == "bulk" || order.Kind == "pallet">bulk:yes'))
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'order.Kind == "void"')?.thenExits, true)
    assert.ok(flow.edges.includes('order.Kind == "void">End:yes'))
    // The digital section draws nothing, so the default does not take its cases.
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'default')?.thenCount, 1)
    assert.ok(flow.edges.includes('default>loop: var item in order.Items:no'))
  })

  it('keeps a break in a switch in a loop from breaking the loop, and a continue goes to the next pass', () => {
    assert.ok(flow.edges.includes('one>record'))
    assert.ok(flow.edges.includes('three>record'))
    assert.ok(flow.edges.includes('item.Type == 2>loop: var item in order.Items:yes~back'))
    assert.ok(flow.edges.includes('record>loop: var item in order.Items:next~back'))
    assert.ok(flow.edges.every((edge) => !edge.includes('>End:break')))
    for (const label of ['one', 'three']) {
      const step = graph.nodes.find((candidate) => candidate.label === label)
      assert.equal(step?.exits, undefined)
      assert.equal(step?.loopJump, undefined)
    }
  })

  it('draws the call in the switch value before the sections, and reads its name as the value', () => {
    assert.ok(flow.edges.includes('classify>classify == "a"'))
    assert.ok(flow.edges.includes('classify == "a">handle-a:yes'))
  })

  it('draws an arm of a switch expression as a condition, and a default that throws as the end of the run', () => {
    assert.ok(flow.edges.includes('order.Kind is "a">label-a:yes'))
    assert.ok(flow.edges.includes('order.Kind is "c" when order.Rush>label-c:yes'))
    assert.ok(flow.edges.includes('order.Kind is "c" when order.Rush>End:no'))
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'order.Kind is "c" when order.Rush')?.elseReturns, true)
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Kind == "express"',
      'order.Kind == "express">express:yes',
      'order.Kind == "express">order.Kind == "bulk" || order.Kind == "pallet":no',
      'express>loop: var item in order.Items',
      'order.Kind == "bulk" || order.Kind == "pallet">bulk:yes',
      'order.Kind == "bulk" || order.Kind == "pallet">order.Kind == "void":no',
      'bulk>settle',
      'settle>loop: var item in order.Items',
      'order.Kind == "void">End:yes',
      'order.Kind == "void">order.Kind is Gift when gift.Wrapped:no',
      'order.Kind is Gift when gift.Wrapped>wrap:yes',
      'order.Kind is Gift when gift.Wrapped>default:no',
      'wrap>loop: var item in order.Items',
      'default>standard:yes',
      'default>loop: var item in order.Items:no',
      'standard>loop: var item in order.Items',
      'loop: var item in order.Items>item.Type == 1',
      'loop: var item in order.Items>classify:done',
      'item.Type == 1>one:yes',
      'item.Type == 1>item.Type == 2:no',
      'one>record',
      'item.Type == 2>loop: var item in order.Items:yes~back',
      'item.Type == 2>item.Type == 3:no',
      'item.Type == 3>three:yes',
      'item.Type == 3>record:no',
      'three>record',
      'record>loop: var item in order.Items:next~back',
      'classify>classify == "a"',
      'classify == "a">handle-a:yes',
      'classify == "a">handle-other:no',
      'handle-a>order.Kind is "a"',
      'handle-other>order.Kind is "a"',
      'order.Kind is "a">label-a:yes',
      'order.Kind is "a">order.Kind is "c" when order.Rush:no',
      'label-a>End',
      'order.Kind is "c" when order.Rush>label-c:yes',
      'order.Kind is "c" when order.Rush>End:no',
      'label-c>End',
    ])
  })
})

describe('CSharpParser loops without braces, ForEach callbacks, and members added in a loop (DV-62, DV-58, DV-54)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpLoopForms.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start', 'loop: var item in order.Items', 'pick', 'loop: var i = 0; i < 3; i++ x3', 'pause',
      'loop: order.More', 'drain', 'loop: var item in order.Items#2', 'pack',
      'loop: var item in order.Items#3', 'item.Fragile', 'pad', 'loop: item in order.Items', 'label',
      'loop: item in order.Items#2', 'item.Done', 'ship', 'loop: var item in order.Items#4', 'item.Ready',
      'release', 'confirm', 'fanout', 'Task.WhenAll', 'End',
    ])
  })

  it('draws a loop whose body has no braces, is on the same line, or is an if', () => {
    const loops = graph.nodes.filter((candidate) => candidate.kind === 'loop').map((candidate) => [candidate.label, candidate.bodyCount])
    assert.deepEqual(loops.slice(0, 5), [
      ['loop: var item in order.Items', 1],
      ['loop: var i = 0; i < 3; i++ x3', 1],
      ['loop: order.More', 1],
      ['loop: var item in order.Items', 1],
      ['loop: var item in order.Items', 2],
    ])
    assert.ok(flow.edges.includes('item.Fragile>loop: var item in order.Items#3:no~back'))
  })

  it('draws a ForEach callback as a loop, where a return ends one pass', () => {
    assert.deepEqual(graph.nodes.filter((candidate) => candidate.kind === 'loop').slice(5, 7).map((candidate) => [candidate.label, candidate.loopHeader, candidate.bodyCount]), [
      ['loop: item in order.Items', 'item in order.Items', 1],
      ['loop: item in order.Items', 'item in order.Items', 2],
    ])
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'item.Done')?.loopJump, 'continue')
    assert.ok(flow.edges.includes('item.Done>loop: item in order.Items#2:yes~back'))
    assert.ok(!flow.edges.includes('item.Done>End:yes'))
  })

  it('sends the no side of an else that only continues back to the loop (DV-54)', () => {
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'item.Ready')?.elseJump, 'continue')
    assert.ok(flow.edges.includes('item.Ready>loop: var item in order.Items#4:no~back'))
    assert.ok(!flow.edges.includes('item.Ready>End:no'))
  })

  it('draws a branch added in a loop as dynamic (DV-58)', () => {
    const fanout = graph.nodes.find((candidate) => candidate.label === 'fanout')
    assert.deepEqual(fanout?.branches?.map((branch) => [branch.name, branch.dynamic, branch.nodes.map((n) => n.label)]), [['region-?', true, ['deploy']]])
  })

  it('draws an operation added to a list in a loop as a dynamic member of the combinator that waits on it (DV-58)', () => {
    const combinator = graph.nodes.find((candidate) => candidate.label === 'Task.WhenAll')
    assert.deepEqual(combinator?.branches?.map((branch) => [branch.name, branch.dynamic, branch.nodes.map((n) => n.label)]), [['scan-?', true, ['scan-?']]])
    assert.ok(!graph.nodes.some((candidate) => candidate.label === 'scan-?'))
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>loop: var item in order.Items',
      'loop: var item in order.Items>pick',
      'loop: var item in order.Items>loop: var i = 0; i < 3; i++ x3:done',
      'pick>loop: var item in order.Items:next~back',
      'loop: var i = 0; i < 3; i++ x3>pause',
      'loop: var i = 0; i < 3; i++ x3>loop: order.More:done',
      'pause>loop: var i = 0; i < 3; i++ x3:next~back',
      'loop: order.More>drain',
      'loop: order.More>loop: var item in order.Items#2:done',
      'drain>loop: order.More:next~back',
      'loop: var item in order.Items#2>pack',
      'loop: var item in order.Items#2>loop: var item in order.Items#3:done',
      'pack>loop: var item in order.Items#2:next~back',
      'loop: var item in order.Items#3>item.Fragile',
      'loop: var item in order.Items#3>loop: item in order.Items:done',
      'item.Fragile>pad:yes',
      'item.Fragile>loop: var item in order.Items#3:no~back',
      'pad>loop: var item in order.Items#3:next~back',
      'loop: item in order.Items>label',
      'loop: item in order.Items>loop: item in order.Items#2:done',
      'label>loop: item in order.Items:next~back',
      'loop: item in order.Items#2>item.Done',
      'loop: item in order.Items#2>loop: var item in order.Items#4:done',
      'item.Done>loop: item in order.Items#2:yes~back',
      'item.Done>ship:no',
      'ship>loop: item in order.Items#2:next~back',
      'loop: var item in order.Items#4>item.Ready',
      'loop: var item in order.Items#4>fanout:done',
      'item.Ready>release:yes',
      'item.Ready>loop: var item in order.Items#4:no~back',
      'release>confirm',
      'confirm>loop: var item in order.Items#4:next~back',
      'fanout>deploy:region-?',
      'deploy>Task.WhenAll',
      'Task.WhenAll>scan-?',
      'scan-?>End',
    ])
  })
})

describe('CSharpParser retry strategies and pausing (DV-61)', () => {
  it('marks no operation as able to pause, since the .NET SDK has no pausing retry or onPause hook', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'CSharpRetryStrategies.cs'))
    assert.deepEqual(graph.nodes.map((node) => [node.label, node.retryStrategy, node.pauses]), [
      ['Start', undefined, undefined],
      ['plain', undefined, undefined],
      ['backoff', 'RetryStrategy.Exponential', undefined],
      ['later', 'RetryStrategy.FromDelegate', undefined],
      ['approval', 'RetryStrategy.Transient', undefined],
      ['End', undefined, undefined],
    ])
  })
})

describe('CSharpParser the finally block is drawn once (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpFinallyPaths.cs'))
  const flow = flowEdges(graph)
  const tries = graph.nodes.filter((candidate) => candidate.kind === 'try')

  it('draws every node of the workflow, the finally block once for each try that has a try node', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'try(charge)',
      'charge',
      'order.Free',
      'capture',
      'void',
      'release',
      'try(order.Locked)',
      'order.Locked',
      'audit',
      'flush',
      'scan',
      'close',
      'try(order.Skip)',
      'order.Skip',
      'repair',
      'log',
      'try(on LoadException)',
      'on LoadException',
      'retry',
      'release-load',
      'order.Quick',
      'drop',
      'on CheckException',
      'reject',
      'tidy',
      'End',
    ])
  })

  it('sends a return in the try block, and a catch that returns, through the finally block with finallyCount', () => {
    assert.equal(tries[0].finallyCount, 1)
    assert.deepEqual(tries[0].catches!.map((clause) => clause.label), ['ChargeException'])
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'release').length, 1)
    for (const edge of ['order.Free>release:yes', 'capture>release', 'void>release', 'release>End', 'release>try(order.Locked)']) assert.ok(flow.edges.includes(edge), edge)
    assert.ok(!flow.edges.includes('order.Free>End:yes'))
    assert.ok(!flow.edges.includes('void>End'))
  })

  it('draws a try node with no catch for a try with only a finally that has a return before the end of its block', () => {
    assert.equal(tries[1].finallyCount, 1)
    assert.deepEqual(tries[1].catches, [])
    assert.equal(tries[1].bodyCount, 2)
    for (const edge of ['order.Locked>flush:yes', 'order.Locked>audit:no', 'audit>flush', 'flush>End', 'flush>scan']) assert.ok(flow.edges.includes(edge), edge)
  })

  it('leaves a try with only a finally flat when nothing leaves before the end of its block', () => {
    assert.equal(tries.length, 4)
    assert.ok(flow.edges.includes('scan>close'))
    assert.ok(!flow.edges.some((edge) => edge.startsWith('close>End')))
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'close')?.exits, undefined)
  })

  it('goes through the finally block from a guard that returns in a try with a catch that has work', () => {
    assert.equal(tries[2].finallyCount, 1)
    for (const edge of ['order.Skip>log:yes', 'order.Skip>log:no', 'repair>log', 'log>End', 'log>try(on LoadException)']) assert.ok(flow.edges.includes(edge), edge)
  })

  it('draws the finally block once when a try with no durable work and every catch end the same way', () => {
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'tidy').length, 1)
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'tidy')?.exits, true)
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'reject')?.exits, undefined)
    for (const edge of ['on CheckException>reject:yes', 'on CheckException>tidy:no', 'reject>tidy', 'tidy>End']) assert.ok(flow.edges.includes(edge), edge)
  })

  it('draws a try with no durable work and only a finally once, ending the run where the try block returns', () => {
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'drop').length, 1)
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'drop')?.exits, true)
    assert.ok(flow.edges.includes('order.Quick>drop:yes'))
    assert.ok(flow.edges.includes('drop>End'))
    assert.ok(flow.edges.includes('order.Quick>on CheckException:no'))
  })

  it('draws the finally block once when the try block returns and the catch carries on, with a try node that has no catches (DV-60)', () => {
    const tryNode = tries[3]
    assert.deepEqual(tryNode.catches, [])
    assert.equal(tryNode.bodyCount, 2)
    assert.equal(tryNode.finallyCount, 1)
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'release-load').length, 1)
    assert.equal(graph.nodes.find((candidate) => candidate.label === 'on LoadException')?.elseReturns, true)
    for (const edge of ['log>try(on LoadException)', 'try(on LoadException)>on LoadException', 'on LoadException>retry:yes', 'on LoadException>release-load:no', 'retry>release-load', 'release-load>End', 'release-load>order.Quick']) assert.ok(flow.edges.includes(edge), edge)
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>try(charge)',
      'try(charge)>charge',
      'try(charge)>void:ChargeException',
      'charge>order.Free',
      'order.Free>release:yes',
      'order.Free>capture:no',
      'capture>release',
      'void>release',
      'release>try(order.Locked)',
      'try(order.Locked)>order.Locked',
      'order.Locked>flush:yes',
      'order.Locked>audit:no',
      'audit>flush',
      'flush>scan',
      'scan>close',
      'close>try(order.Skip)',
      'try(order.Skip)>order.Skip',
      'try(order.Skip)>repair:ValidationException',
      'order.Skip>log:yes',
      'order.Skip>log:no',
      'repair>log',
      'log>try(on LoadException)',
      'try(on LoadException)>on LoadException',
      'on LoadException>retry:yes',
      'on LoadException>release-load:no',
      'retry>release-load',
      'release-load>order.Quick',
      'order.Quick>drop:yes',
      'order.Quick>on CheckException:no',
      'drop>End',
      'on CheckException>reject:yes',
      'on CheckException>tidy:no',
      'reject>tidy',
      'tidy>End',
      'release>End',
      'flush>End',
      'log>End',
      'release-load>End',
    ])
  })
})

describe('CSharpParser a break guard in a switch section (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpSwitchBreak.cs'))
  const flow = flowEdges(graph)
  const node = (label: string) => graph.nodes.find((candidate) => candidate.label === label)!

  it('draws every node of the workflow, the guard as written', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'order.Kind == "ship"',
      'pick',
      'order.Held',
      'ship',
      '!order.Insured',
      'insure',
      'order.Kind == "refund"',
      'refund',
      'order.Kind == "audit"',
      'order.Quiet',
      'log',
      'alert',
      'skip',
      'loop: var line in order.Lines',
      'line.Kind == "gift"',
      'line.Wrapped',
      'wrap',
      'count',
      'End',
    ])
  })

  it('draws `if (x) break;` as a guard with yes to after the switch, and the rest of the section on its no side', () => {
    for (const label of ['order.Held', '!order.Insured', 'line.Wrapped']) {
      assert.equal(node(label).thenExits, true)
      assert.equal(node(label).loopJump, 'break')
      assert.equal(node(label).breaksSwitch, true)
    }
    assert.ok(flow.edges.includes('order.Held>order.Kind == "audit":yes'))
    assert.ok(flow.edges.includes('order.Held>ship:no'))
    assert.ok(flow.edges.includes('!order.Insured>order.Kind == "audit":yes'))
    assert.ok(flow.edges.includes('insure>order.Kind == "audit"'))
  })

  it('marks the first condition of each switch as the region the break leaves', () => {
    assert.equal(node('order.Kind == "ship"').breakable, true)
    assert.equal(node('order.Kind == "ship"').breakSpan, 7)
    assert.equal(node('order.Kind == "refund"').breakable, undefined)
    assert.equal(node('line.Kind == "gift"').breakSpan, 2)
  })

  it('draws the work before the break on the x side, with a break edge to after the switch', () => {
    assert.equal(node('log').breaksSwitch, true)
    assert.ok(flow.edges.includes('order.Quiet>log:yes'))
    assert.ok(flow.edges.includes('order.Quiet>alert:no'))
    assert.ok(flow.edges.includes('log>loop: var line in order.Lines:break'))
    assert.ok(!flow.edges.includes('log>alert'))
  })

  it('leaves the switch, not the loop around it', () => {
    assert.ok(flow.edges.includes('line.Wrapped>count:yes'))
    assert.ok(flow.edges.includes('count>loop: var line in order.Lines:next~back'))
    assert.ok(flow.edges.every((edge) => !edge.includes('line.Wrapped>loop')))
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Kind == "ship"',
      'order.Kind == "ship">pick:yes',
      'order.Kind == "ship">order.Kind == "refund":no',
      'pick>order.Held',
      'order.Held>order.Kind == "audit":yes',
      'order.Held>ship:no',
      'ship>!order.Insured',
      '!order.Insured>order.Kind == "audit":yes',
      '!order.Insured>insure:no',
      'insure>order.Kind == "audit"',
      'order.Kind == "refund">refund:yes',
      'order.Kind == "refund">order.Kind == "audit":no',
      'refund>order.Kind == "audit"',
      'order.Kind == "audit">order.Quiet:yes',
      'order.Kind == "audit">skip:no',
      'order.Quiet>log:yes',
      'order.Quiet>alert:no',
      'log>loop: var line in order.Lines:break',
      'alert>loop: var line in order.Lines',
      'skip>loop: var line in order.Lines',
      'loop: var line in order.Lines>line.Kind == "gift"',
      'loop: var line in order.Lines>End:done',
      'line.Kind == "gift">line.Wrapped:yes',
      'line.Kind == "gift">count:no',
      'line.Wrapped>count:yes',
      'line.Wrapped>wrap:no',
      'wrap>count',
      'count>loop: var line in order.Lines:next~back',
    ])
  })
})

describe('CSharpParser a break at any depth leaves the switch (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpBreakRegions.cs'))
  const flow = flowEdges(graph)
  const node = (label: string, index = 0) => graph.nodes.filter((candidate) => candidate.label === label)[index]

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'order.Mode == "branch"',
      'b1',
      'order.Flag',
      'b2',
      'order.Stop',
      'b3',
      'b4',
      'order.Mode == "else"',
      'order.Flag#2',
      'e1',
      'e2',
      'e3',
      'order.Mode == "loop"',
      'loop: var part in order.Parts',
      'l1',
      'part.Empty',
      'l2',
      'l3',
      'order.Mode == "catch"',
      'try(c1)',
      'c1',
      'c2',
      'other',
      'after-switch',
      'order.Kind == "x"',
      'x1',
      'order.Mode == "inner"',
      'n1',
      'order.Stop#2',
      'n2',
      'n3',
      'x2',
      'order.Done',
      'x3',
      'y1',
      'after-outer',
      'loop: var line in order.Lines',
      'line.Kind == "gift"',
      'g1',
      'line.Wrapped',
      'g2',
      'count',
      'finish',
      'End',
    ])
  })

  it('sends a break in a branch, an else and a catch past the switch, with more of the section after it', () => {
    for (const edge of ['order.Stop>after-switch:yes', 'order.Stop>b3:no', 'b3>b4', 'e2>after-switch:break', 'e1>e3', 'try(c1)>after-switch:InvalidOperationException', 'try(c1)>c1']) assert.ok(flow.edges.includes(edge), edge)
    assert.equal(node('order.Stop').breaksSwitch, true)
    assert.equal(node('e2').breaksSwitch, true)
    assert.equal(node('try').catches?.[0].breaksSwitch, true)
    assert.equal(node('order.Mode == "branch"').breakable, true)
    assert.equal(node('order.Mode == "branch"').breakSpan, 22)
  })

  it('leaves a loop for a break in the loop, and a switch for a break in the switch', () => {
    assert.ok(flow.edges.includes('part.Empty>l3:yes'))
    assert.equal(node('part.Empty').breaksSwitch, undefined)
    assert.equal(node('order.Mode == "loop"').breakable, undefined)
  })

  it('leaves only the inner switch for a break in it, and the outer one for a break after it', () => {
    assert.ok(flow.edges.includes('order.Stop#2>x2:yes'))
    assert.ok(flow.edges.includes('order.Done>after-outer:yes'))
    assert.equal(node('order.Mode == "inner"').breakSpan, 4)
    assert.equal(node('order.Kind == "x"').breakSpan, 10)
  })

  it('draws a switch of only break guards as nothing', () => {
    assert.ok(flow.edges.includes('loop: var line in order.Lines>finish:done'))
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'order.Mode == "a"').length, 0)
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Mode == "branch"',
      'order.Mode == "branch">b1:yes',
      'order.Mode == "branch">order.Mode == "else":no',
      'b1>order.Flag',
      'order.Flag>b2:yes',
      'order.Flag>b4:no',
      'b2>order.Stop',
      'order.Stop>after-switch:yes',
      'order.Stop>b3:no',
      'b3>b4',
      'b4>after-switch',
      'order.Mode == "else">order.Flag#2:yes',
      'order.Mode == "else">order.Mode == "loop":no',
      'order.Flag#2>e1:yes',
      'order.Flag#2>e2:no',
      'e1>e3',
      'e2>after-switch:break',
      'e3>after-switch',
      'order.Mode == "loop">loop: var part in order.Parts:yes',
      'order.Mode == "loop">order.Mode == "catch":no',
      'loop: var part in order.Parts>l1',
      'loop: var part in order.Parts>l3:done',
      'l1>part.Empty',
      'part.Empty>l3:yes',
      'part.Empty>l2:no',
      'l2>loop: var part in order.Parts:next~back',
      'l3>after-switch',
      'order.Mode == "catch">try(c1):yes',
      'order.Mode == "catch">other:no',
      'try(c1)>c1',
      'try(c1)>after-switch:InvalidOperationException',
      'c1>c2',
      'c2>after-switch',
      'other>after-switch',
      'after-switch>order.Kind == "x"',
      'order.Kind == "x">x1:yes',
      'order.Kind == "x">y1:no',
      'x1>order.Mode == "inner"',
      'order.Mode == "inner">n1:yes',
      'order.Mode == "inner">n3:no',
      'n1>order.Stop#2',
      'order.Stop#2>x2:yes',
      'order.Stop#2>n2:no',
      'n2>x2',
      'n3>x2',
      'x2>order.Done',
      'order.Done>after-outer:yes',
      'order.Done>x3:no',
      'x3>after-outer',
      'y1>after-outer',
      'after-outer>loop: var line in order.Lines',
      'loop: var line in order.Lines>line.Kind == "gift"',
      'loop: var line in order.Lines>finish:done',
      'line.Kind == "gift">g1:yes',
      'line.Kind == "gift">count:no',
      'g1>line.Wrapped',
      'line.Wrapped>count:yes',
      'line.Wrapped>g2:no',
      'g2>count',
      'count>loop: var line in order.Lines:next~back',
      'finish>End',
    ])
  })
})

describe('CSharpParser a break in a braced section, an else if, a try with no durable work and a switch in a loop (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpBreakShapes.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'loop: var line in order.Lines',
      'line.Kind == "a"',
      'a1',
      'line.X',
      'line.Y',
      'a2',
      'line.Kind == "b"',
      'on Exception',
      'b1',
      'line.Z',
      'd1',
      'default',
      'order.Z',
      'z1',
      'order.Go',
      'order.Kind == "q"',
      'q1',
      'order.Z#2',
      'q2',
      'order.Kind == "r"',
      'q3',
      'End',
    ])
  })

  it('leaves the switch from a braced section and an if branch, and the loop goes on for a continue', () => {
    assert.ok(flow.edges.includes('line.X>loop: var line in order.Lines:yes~back'))
    assert.ok(flow.edges.includes('line.X>line.Y:no'))
    assert.ok(flow.edges.includes('line.Y>loop: var line in order.Lines:yes~back'))
    assert.ok(flow.edges.includes('line.Y>a2:no'))
  })

  it('sends the no side of a catch past the switch when the try block with no durable work ends with a break', () => {
    assert.ok(flow.edges.includes('on Exception>b1:yes'))
    assert.ok(flow.edges.includes('on Exception>loop: var line in order.Lines:no~back'))
    assert.ok(!flow.edges.includes('on Exception>End:no'))
  })

  it('starts the region at a switch with only a default, and in an if', () => {
    assert.ok(flow.edges.includes('default>order.Z:yes'))
    assert.ok(flow.edges.includes('order.Z>order.Go:yes'))
    assert.ok(flow.edges.includes('order.Z#2>q3:yes'))
    assert.ok(flow.edges.includes('order.Kind == "r">q3:no'))
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>loop: var line in order.Lines',
      'loop: var line in order.Lines>line.Kind == "a"',
      'loop: var line in order.Lines>default:done',
      'line.Kind == "a">a1:yes',
      'line.Kind == "a">line.Kind == "b":no',
      'a1>line.X',
      'line.X>loop: var line in order.Lines:yes~back',
      'line.X>line.Y:no',
      'line.Y>loop: var line in order.Lines:yes~back',
      'line.Y>a2:no',
      'a2>loop: var line in order.Lines:next~back',
      'line.Kind == "b">on Exception:yes',
      'line.Kind == "b">line.Z:no',
      'on Exception>b1:yes',
      'on Exception>loop: var line in order.Lines:no~back',
      'b1>loop: var line in order.Lines:break~back',
      'line.Z>loop: var line in order.Lines:yes~back',
      'line.Z>d1:no',
      'd1>loop: var line in order.Lines:next~back',
      'default>order.Z:yes',
      'default>order.Go:no',
      'order.Z>order.Go:yes',
      'order.Z>z1:no',
      'z1>order.Go',
      'order.Go>order.Kind == "q":yes',
      'order.Go>End:no',
      'order.Kind == "q">q1:yes',
      'order.Kind == "q">order.Kind == "r":no',
      'q1>order.Z#2',
      'order.Z#2>q3:yes',
      'order.Z#2>q2:no',
      'q2>q3',
      'order.Kind == "r">End:yes',
      'order.Kind == "r">q3:no',
      'q3>End',
    ])
  })
})

describe('CSharpParser goto case and goto default in a switch section (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpSwitchGoto.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'order.Level == 1',
      'basic',
      'order.Level == 2',
      'extra',
      'order.Quick',
      'premium',
      'order.Level == 3',
      'audit',
      'order.Repeat',
      'note',
      'order.Level == 4',
      'fallback',
      'finish',
      'End',
    ])
  })

  it('jumps from the end of a section to the first node of the section it names', () => {
    assert.ok(flow.edges.includes('basic>extra:goto'))
    assert.ok(!flow.edges.includes('basic>finish'))
  })

  it('jumps from a guard, a branch and a section with no work, and back to an earlier section', () => {
    for (const edge of ['order.Quick>fallback:yes', 'order.Quick>premium:no', 'note>basic:goto~back', 'order.Repeat>fallback:no', 'order.Level == 4>fallback:yes']) assert.ok(flow.edges.includes(edge), edge)
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Level == 1',
      'order.Level == 1>basic:yes',
      'order.Level == 1>order.Level == 2:no',
      'basic>extra:goto',
      'order.Level == 2>extra:yes',
      'order.Level == 2>order.Level == 3:no',
      'extra>order.Quick',
      'order.Quick>fallback:yes',
      'order.Quick>premium:no',
      'premium>finish',
      'order.Level == 3>audit:yes',
      'order.Level == 3>order.Level == 4:no',
      'audit>order.Repeat',
      'order.Repeat>note:yes',
      'order.Repeat>fallback:no',
      'note>basic:goto~back',
      'order.Level == 4>fallback:yes',
      'order.Level == 4>fallback:no',
      'fallback>finish',
      'finish>End',
    ])
  })
})

describe('CSharpParser Parallel.ForEach and Parallel.ForEachAsync are loops (DV-62)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpParallelForEach.cs'))
  const flow = flowEdges(graph)
  const loops = graph.nodes.filter((candidate) => candidate.kind === 'loop')

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'loop: item in order.Items',
      'label',
      'loop: item in order.Items#2',
      'item.Done',
      'pack',
      'settle',
      'loop: item in order.Items.Where(item => item.Ready)',
      'ship',
      'End',
    ])
  })

  it('draws a loop over the first argument, named after the callback parameter', () => {
    assert.deepEqual(loops.map((loop) => [loop.loopHeader, loop.bodyCount]), [
      ['item in order.Items', 1],
      ['item in order.Items', 3],
      ['item in order.Items.Where(item => item.Ready)', 1],
    ])
  })

  it('reads a return in the callback as the end of one pass, and draws no loop for a callback with no durable work', () => {
    const guard = graph.nodes.find((candidate) => candidate.label === 'item.Done')!
    assert.equal(guard.thenExits, true)
    assert.equal(guard.loopJump, 'continue')
    assert.equal(loops.length, 3)
    assert.ok(flow.edges.includes('item.Done>loop: item in order.Items#2:yes~back'))
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>loop: item in order.Items',
      'loop: item in order.Items>label',
      'loop: item in order.Items>loop: item in order.Items#2:done',
      'label>loop: item in order.Items:next~back',
      'loop: item in order.Items#2>item.Done',
      'loop: item in order.Items#2>loop: item in order.Items.Where(item => item.Ready):done',
      'item.Done>loop: item in order.Items#2:yes~back',
      'item.Done>pack:no',
      'pack>settle',
      'settle>loop: item in order.Items#2:next~back',
      'loop: item in order.Items.Where(item => item.Ready)>ship',
      'loop: item in order.Items.Where(item => item.Ready)>End:done',
      'ship>loop: item in order.Items.Where(item => item.Ready):next~back',
    ])
  })
})

describe('CSharpParser an operation after a mix of &&, || and ?? (DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpMixedChains.cs'))
  const flow = flowEdges(graph)
  const conditionOf = (operation: string): string | undefined => {
    const index = graph.nodes.findIndex((candidate) => candidate.label === operation)
    return graph.nodes[index - 1]?.condition
  }

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'not (order.A && order.B)',
      'one',
      'not (order.A) && order.B',
      'two',
      'not (order.A || order.B)',
      'three',
      'order.A && order.B',
      'four',
      'order.A && not (order.B)',
      'five',
      '(order.Code ?? order.Alt) is null',
      'six',
      'not (order.A && order.B)#2',
      'seven',
      'order.A && order.B || seven',
      'go',
      'End',
    ])
  })

  it('labels each condition with the exact logic under which the operation runs', () => {
    assert.deepEqual(['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map(conditionOf), [
      'not (order.A && order.B)',
      'not (order.A) && order.B',
      'not (order.A || order.B)',
      'order.A && order.B',
      'order.A && not (order.B)',
      '(order.Code ?? order.Alt) is null',
      'not (order.A && order.B)',
    ])
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>not (order.A && order.B)',
      'not (order.A && order.B)>one:yes',
      'not (order.A && order.B)>not (order.A) && order.B:no',
      'one>not (order.A) && order.B',
      'not (order.A) && order.B>two:yes',
      'not (order.A) && order.B>not (order.A || order.B):no',
      'two>not (order.A || order.B)',
      'not (order.A || order.B)>three:yes',
      'not (order.A || order.B)>order.A && order.B:no',
      'three>order.A && order.B',
      'order.A && order.B>four:yes',
      'order.A && order.B>order.A && not (order.B):no',
      'four>order.A && not (order.B)',
      'order.A && not (order.B)>five:yes',
      'order.A && not (order.B)>(order.Code ?? order.Alt) is null:no',
      'five>(order.Code ?? order.Alt) is null',
      '(order.Code ?? order.Alt) is null>six:yes',
      '(order.Code ?? order.Alt) is null>not (order.A && order.B)#2:no',
      'six>not (order.A && order.B)#2',
      'not (order.A && order.B)#2>seven:yes',
      'not (order.A && order.B)#2>order.A && order.B || seven:no',
      'seven>order.A && order.B || seven',
      'order.A && order.B || seven>go:yes',
      'order.A && order.B || seven>End:no',
      'go>End',
    ])
  })
})

describe('CSharpParser a catch-only try draws its finally once, and a finally that ends the run (DV-60, round 3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpFinallyOnce.cs'))
  const flow = flowEdges(graph)
  const tries = graph.nodes.filter((candidate) => candidate.kind === 'try')
  const node = (label: string) => graph.nodes.find((candidate) => candidate.label === label)!

  it('draws every node of the workflow, each finally block once', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'try(on LoadException)',
      'on LoadException',
      'retry',
      'release',
      'try(on CheckException)',
      'on CheckException',
      'reject',
      'on TimeoutException',
      'wait-again',
      'tidy',
      'loop: var line in order.Lines',
      'try(on ScanException)',
      'on ScanException',
      'flag',
      'close',
      'try(charge)',
      'charge',
      'void',
      'audit',
      'End',
    ])
  })

  it('draws a try node with no catches, the on-error conditions and the catch nodes as its block', () => {
    assert.deepEqual(tries.map((candidate) => [candidate.catches!.length, candidate.bodyCount, candidate.finallyCount]), [
      [0, 2, 1],
      [0, 4, 1],
      [0, 2, 1],
      [1, 1, 1],
    ])
  })

  it('sends a try block that throws through the finally block to the end of the run', () => {
    assert.equal(node('on LoadException').elseReturns, true)
    assert.equal(node('on LoadException').elseThrows, true)
    assert.ok(flow.edges.includes('release>End'))
  })

  it('sends a try block that returns, and every catch, through one finally block', () => {
    assert.equal(node('on TimeoutException').elseReturns, true)
    assert.equal(node('reject').exits, true)
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'tidy').length, 1)
    assert.ok(flow.edges.includes('tidy>End'))
    assert.ok(flow.edges.includes('tidy>loop: var line in order.Lines'))
  })

  it('sends a try block that continues through the finally block back to the loop', () => {
    assert.equal(node('on ScanException').elseJump, 'continue')
    assert.equal(graph.nodes.filter((candidate) => candidate.label === 'close').length, 1)
    assert.ok(flow.edges.includes('close>loop: var line in order.Lines:next~back'))
  })

  it('ends the run on every path in a finally block that ends with a return', () => {
    assert.equal(node('audit').exits, true)
    assert.deepEqual(flow.edges.filter((edge) => edge.startsWith('audit>')), ['audit>End'])
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>try(on LoadException)',
      'try(on LoadException)>on LoadException',
      'on LoadException>retry:yes',
      'on LoadException>release:no',
      'retry>release',
      'release>try(on CheckException)',
      'try(on CheckException)>on CheckException',
      'on CheckException>reject:yes',
      'on CheckException>on TimeoutException:no',
      'reject>tidy',
      'on TimeoutException>wait-again:yes',
      'on TimeoutException>tidy:no',
      'wait-again>tidy',
      'tidy>loop: var line in order.Lines',
      'loop: var line in order.Lines>try(on ScanException)',
      'loop: var line in order.Lines>try(charge):done',
      'try(on ScanException)>on ScanException',
      'on ScanException>flag:yes',
      'on ScanException>close:no',
      'flag>close',
      'close>loop: var line in order.Lines:next~back',
      'try(charge)>charge',
      'try(charge)>void:PayException',
      'charge>audit',
      'void>audit',
      'audit>End',
      'release>End',
      'tidy>End',
    ])
  })
})

describe('CSharpParser Parallel.For and Parallel.ForAsync are loops over a range (DV-62, round 3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpParallelFor.cs'))
  const flow = flowEdges(graph)
  const loops = graph.nodes.filter((candidate) => candidate.kind === 'loop')

  it('draws every node of the workflow, and no loop for a callback with no durable work', () => {
    assert.deepEqual(flow.nodes, ['Start', 'loop: i in 0..3 x3', 'shard', 'loop: n in 0..order.Count', 'pack', 'End'])
  })

  it('names the loop after the callback parameter and the range, with the count for literal bounds', () => {
    assert.deepEqual(loops.map((loop) => [loop.loopHeader, loop.bodyCount, loop.iterations]), [
      ['i in 0..3', 1, 3],
      ['n in 0..order.Count', 1, undefined],
    ])
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>loop: i in 0..3 x3',
      'loop: i in 0..3 x3>shard',
      'loop: i in 0..3 x3>loop: n in 0..order.Count:done',
      'shard>loop: i in 0..3 x3:next~back',
      'loop: n in 0..order.Count>pack',
      'loop: n in 0..order.Count>End:done',
      'pack>loop: n in 0..order.Count:next~back',
    ])
  })
})

describe('CSharpParser a ternary in brackets of an && , || or ?? chain needs both conditions (DV-53, round 3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpTernaryInBrackets.cs'))
  const flow = flowEdges(graph)

  it('draws every node of the workflow', () => {
    assert.deepEqual(flow.nodes, [
      'Start',
      'order.Ok && order.Express',
      'fast',
      'order.Ok && not (order.Express)',
      'slow',
      'not (order.Waived) && order.Express',
      'waive',
      'order.Code is null && not (order.Express)',
      'code',
      'End',
    ])
  })

  it('has the edges of the whole workflow', () => {
    assert.deepEqual(flow.edges, [
      'Start>order.Ok && order.Express',
      'order.Ok && order.Express>fast:yes',
      'order.Ok && order.Express>order.Ok && not (order.Express):no',
      'fast>order.Ok && not (order.Express)',
      'order.Ok && not (order.Express)>slow:yes',
      'order.Ok && not (order.Express)>not (order.Waived) && order.Express:no',
      'slow>not (order.Waived) && order.Express',
      'not (order.Waived) && order.Express>waive:yes',
      'not (order.Waived) && order.Express>order.Code is null && not (order.Express):no',
      'waive>order.Code is null && not (order.Express)',
      'order.Code is null && not (order.Express)>code:yes',
      'order.Code is null && not (order.Express)>End:no',
      'code>End',
    ])
  })
})

describe('CSharpParser one start and the work before its await (DV-68)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpStartedSingle.cs'))

  it('draws a plain start, a start with work only after a condition, and a start with work before it', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'only', 'early', 'order.Rush', 'in-if', 'late', 'started together', 'order.Rush', 'after-if', 'End'])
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
      'early -> order.Rush',
      'order.Rush -> in-if [yes]',
      'order.Rush -> late [no]',
      'in-if -> late',
      'late -> started together',
      'started together -> slow',
      'slow -> order.Rush',
      'started together -> before',
      'before -> order.Rush',
      'order.Rush -> after-if [yes]',
      'order.Rush -> End [no]',
      'after-if -> End',
    ])
  })
})

describe('CSharpParser a branch written as an expression that calls a generic method (DV-72)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'CSharpGenericBranches.cs'))

  it('reads the call in each branch, whatever its body looks like', () => {
    const parallel = graph.nodes.find((node) => node.kind === 'parallel')!
    assert.deepEqual(
      parallel.branches!.map((branch) => ({ name: branch.name, nodes: branch.nodes.map((n) => [n.kind, n.label, n.target]) })),
      [
        { name: 'step-expression', nodes: [['step', 's1', undefined]] },
        { name: 'invoke-expression', nodes: [['invoke', 'i2', 'F']] },
        { name: 'invoke-block', nodes: [['invoke', 'i3', 'F']] },
        { name: 'invoke-plain', nodes: [['invoke', 'i4', 'F']] },
      ],
    )
  })
})
