import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'
import { TypeScriptParser } from './typescript.js'
import { renderMermaid } from '../renderers/mermaid.js'

const parser = new TypeScriptParser()
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('TypeScriptParser', () => {
  it('parses the order workflow example', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    assert.equal(graph.name, 'order-workflow')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const stepLabels = graph.nodes
      .filter((n) => n.kind === 'step')
      .map((n) => n.label)

    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('review-results'))
    assert.ok(stepLabels.includes('fulfill-order'))
  })

  it('extracts parallel branches with invoke targets', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare-order')
    assert.ok(parallel.branches)
    assert.equal(parallel.branches.length, 2)

    const branchNames = parallel.branches.map((b) => b.name)
    assert.ok(branchNames.includes('check-inventory'))
    assert.ok(branchNames.includes('reserve-payment'))
  })

  it('detects condition with waitForCallback', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.thenCount)
    assert.ok(condition.thenCount >= 1)

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const nodesWithLines = graph.nodes.filter((n) => n.sourceLine != null)
    assert.ok(nodesWithLines.length >= 5, `Expected at least 5 nodes with source lines, got ${nodesWithLines.length}`)

    for (const node of nodesWithLines) {
      assert.ok(node.sourceLine! > 0, `Source line should be positive, got ${node.sourceLine}`)
    }

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')
    assert.equal(end!.sourceLine, 80, 'End should land on the last statement, not the closing brace')
  })

  it('resolves a named handler passed to withDurableExecution', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_handler_reference.ts'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.equal(step?.label, 'reference-step')
    const callback = graph.nodes.find((n) => n.kind === 'createCallback')
    assert.equal(callback?.label, 'reference-callback')
  })

  it('attaches operations inside child contexts and retry blocks', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'nested_context.ts'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['nested-step', 'wait: nested-wait'])

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry)
    assert.deepEqual(retry.children?.map((n) => n.label), ['retry-step'])

    const mermaid = renderMermaid(graph)
    assert.match(mermaid, /subgraph sub_child_/)
    assert.match(mermaid, /nested-step/)
    assert.match(mermaid, /retry-step/)
    assert.match(mermaid, /wait_\d+ --> retry_\d+/)
  })

  it('generates edges connecting all nodes', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    assert.ok(graph.edges.length > 0)

    // Start should have an outgoing edge
    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    // End should have incoming edges
    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('condition yes/no edges exist', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const yesEdge = graph.edges.find((e) => e.label === 'yes')
    const noEdge = graph.edges.find((e) => e.label === 'no')
    assert.ok(yesEdge, 'Should have a yes edge')
    assert.ok(noEdge, 'Should have a no edge')
  })

  it('allows name override', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow.ts'), { name: 'custom-name' })
    assert.equal(graph.name, 'custom-name')
  })

  it('throws for non-durable files', () => {
    // The examples directory has a Python file with no withDurableExecution
    assert.throws(
      () => parser.parseFile(resolve(examplesDir, 'order_processor.py')),
      /No withDurableExecution/
    )
  })

  it('detects stepSemantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.ok(step, 'Should find validate-order step')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('detects custom subType labels', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.equal(step?.subType, 'OrderValidation')

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.equal(child?.subType, 'Settlement')
  })

  it('parses microvm and microvmSession calls with session jobs', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'microvm.ts'))

    const microvms = graph.nodes.filter((n) => n.kind === 'microvm')
    assert.deepEqual(microvms.map((n) => [n.label, n.subType]), [
      ['build', 'Microvm'],
      ['pipeline', 'MicrovmSession'],
    ])

    const session = microvms.find((n) => n.subType === 'MicrovmSession')
    assert.ok(session?.children)
    assert.deepEqual(session.children.map((n) => [n.label, n.kind, n.subType]), [
      ['write', 'microvm', 'MicrovmSessionJob'],
      ['wait: pause', 'wait', undefined],
      ['read', 'microvm', 'MicrovmSessionJob'],
    ])

    const internal = session.children.filter((n) =>
      ['callback', 'launch', 'request', 'terminate'].includes(n.label)
    )
    assert.equal(internal.length, 0, 'Extension internals should not appear as user operations')
    assert.ok(!graph.nodes.some((n) => n.kind === 'wait' && n.label === 'wait: pause'), 'Session operations should not leak to the top level')
  })

  it('resolves a named microvmSession handler and aliased imports', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'microvm-handler-ref.ts'))

    const session = graph.nodes.find((n) => n.kind === 'microvm')
    assert.ok(session)
    assert.equal(session.label, 'ci-pipeline')
    assert.equal(session.subType, 'MicrovmSession')
    assert.deepEqual(session.children?.map((n) => [n.label, n.subType]), [
      ['build', 'MicrovmSessionJob'],
      ['wait: cool-down', undefined],
      ['test', 'MicrovmSessionJob'],
    ])
  })

  it('parses a microvm call inside a map callback', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'microvm-map.ts'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map?.branches)
    assert.equal(map.branches.length, 1)
    assert.equal(map.branches[0].dynamic, true)
    assert.deepEqual(map.branches[0].nodes.map((n) => [n.kind, n.label, n.subType]), [
      ['microvm', 'build-?', 'Microvm'],
    ])
  })

  it('detects nestingType on parallel node', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.nestingType, 'FLAT')
  })

  it('detects completionConfig on parallel node', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.completionConfig, 'min successful: 1')
  })

  it('detects nestingType on map node', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should find map node')
    assert.equal(map.nestingType, 'FLAT')
    assert.equal(map.completionConfig, 'tolerated failure percentage: 100')
  })

  it('detects tenantId on invoke node', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke' && n.target === 'tenant-fulfillment')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('detects nestingType on runInChildContext with isVirtual', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext' && n.label === 'isolated-logic')
    assert.ok(child, 'Should find runInChildContext node')
    assert.equal(child.nestingType, 'FLAT')
  })

  it('detects nestingType on withRetry with virtualContext', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry, 'Should find withRetry node')
    assert.equal(retry.nestingType, 'FLAT')
  })

  it('extracts step names from PropertyAccessExpression (obj.name)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.ts'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('obj.name'), 'Should extract obj.name')
  })

  it('extracts step names from Identifier (variable)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.ts'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('STEP_NAME'), 'Should extract STEP_NAME const')
    assert.ok(labels.includes('varName'), 'Should extract varName variable')
  })

  it('extracts step names from TemplateExpression', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.ts'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('template-?'), 'Should extract template with ? placeholder')
  })

  it('extracts step names from CallExpression (function ref)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.ts'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('getStepName'), 'Should extract function name')
  })

  it('prevents duplicate nodes from try/catch inside if-block', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'no-duplicates.ts'))
    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition, 'Should have condition node')
    // callback-ok, finalize-ok, the catch condition and finalize-err: each once
    assert.equal(condition.thenCount, 4, 'Should have 4 nodes, not 7 (no duplicates)')
    const labels = graph.nodes.map((n) => n.label)
    assert.equal(labels.filter((l) => l === 'callback-ok').length, 1, 'Should have exactly one callback-ok')
    assert.equal(labels.filter((l) => l === 'finalize-ok').length, 1, 'Should have exactly one finalize-ok')
    assert.equal(labels.filter((l) => l === 'finalize-err').length, 1, 'Should have exactly one finalize-err')
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'loops.ts'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for each loop that wraps durable calls', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), [
        'const order of event.orders',
        'let attempt = 0; attempt < 3; attempt++',
        'true',
        "const region of ['us', 'eu']",
      ])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('skipped')))
    })

    it('should count the body nodes including a nested condition and its branch', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order.startsWith(\'vip\')', 'vip-perk', 'charge'])
      assert.equal(orderLoop.bodyCount, 4)
    })

    it('should detect literal iteration counts', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[1].label, 'loop: let attempt = 0; attempt < 3; attempt++ x3')
      assert.equal(loops[3].iterations, 2)
      assert.equal(loops[0].iterations, undefined)
      assert.equal(loops[2].iterations, undefined)
    })

    it('should record the source line of the loop statement', () => {
      assert.equal(loops[0].sourceLine, 6)
    })

    it('should treat a parallel node inside a loop as one body node', () => {
      const regionLoop = loops[3]
      const index = graph.nodes.indexOf(regionLoop)

      assert.equal(regionLoop.bodyCount, 1)
      assert.equal(graph.nodes[index + 1].kind, 'parallel')
    })

    it('should connect each loop with a back-edge and a done edge', () => {
      for (const loop of loops) {
        const back = graph.edges.filter((e) => e.to === loop.id && e.style === 'back')
        const done = graph.edges.filter((e) => e.from === loop.id && e.label === 'done')
        assert.ok(back.length >= 1, `${loop.label} has a back-edge`)
        assert.equal(done.length, 1, `${loop.label} has one done edge`)
      }
    })

    it('should route the no edge of a condition inside a loop to the next body node', () => {
      const cond = graph.nodes.find((n) => n.kind === 'condition' && n.label.includes('startsWith'))!
      const noEdge = graph.edges.find((e) => e.from === cond.id && e.label === 'no')!
      const target = graph.nodes.find((n) => n.id === noEdge.to)!

      assert.equal(target.label, 'charge')
    })

    it('should place a durable call in a for-of iterable before the loop and handle nested loops', () => {
      const nested = parser.parseFile(resolve(fixturesDir, 'loops-nested.ts'))
      const labels = nested.nodes.map((n) => n.label)

      assert.deepEqual(labels.slice(1, -1), [
        'load',
        'list',
        'loop: const name of await context.step(\'list\', async () => names)',
        'loop: const batch of event.batches',
        'process',
        'summarize',
      ])

      const outer = nested.nodes.find((n) => n.loopHeader?.startsWith('const name'))!
      const inner = nested.nodes.find((n) => n.loopHeader?.startsWith('const batch'))!
      assert.equal(outer.bodyCount, 3)
      assert.equal(inner.bodyCount, 1)
      assert.ok(nested.edges.some((e) => e.from === inner.id && e.label === 'done' && e.to !== outer.id))
    })
  })
})

/** Edges as "from -> to [label]" strings, using node labels (branch nodes included). */
function edgeLines(graph: ReturnType<TypeScriptParser['parseFile']>): string[] {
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

describe('TypeScriptParser parallel and map branches', () => {
  const file = resolve(fixturesDir, 'typescript_named_branches.ts')
  const graph = parser.parseFile(file)
  const source = readFileSync(file, 'utf-8').split('\n')
  const parallel = graph.nodes.find((n) => n.kind === 'parallel')
  const map = graph.nodes.find((n) => n.kind === 'map')

  it('resolves branches given by function declaration, const arrow and inline function', () => {
    assert.ok(parallel?.branches)
    assert.equal(parallel.label, 'run-checks')
    assert.deepEqual(parallel.branches.map((b) => b.name), ['inventory', 'risk', 'tax', 'unknown'])
    assert.deepEqual(parallel.branches[0].nodes.map((n) => n.label), ['reserve-inventory'])
    assert.deepEqual(parallel.branches[1].nodes.map((n) => n.label), ['load-profile', 'score-risk'])
    assert.deepEqual(parallel.branches[2].nodes.map((n) => n.label), ['compute-tax'])
  })

  it('does not repeat branch steps at the top level', () => {
    const top = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['load-order', 'finish'])
  })

  it('chains the steps inside a branch and joins every branch at the next node', () => {
    const edges = edgeLines(graph)
    assert.ok(edges.includes('load-profile -> score-risk'))
    assert.ok(edges.includes('reserve-inventory -> notify-all'))
    assert.ok(edges.includes('score-risk -> notify-all'))
  })

  it('gives branch nodes the line of their durable call', () => {
    for (const branch of parallel?.branches ?? []) {
      for (const node of branch.nodes.filter((n) => n.label !== 'unknown')) {
        assert.ok(node.sourceLine, `${node.label} should have a source line`)
        assert.ok(source[(node.sourceLine ?? 1) - 1].includes('.step('), node.label)
      }
    }
  })

  it('falls back to a placeholder at the reference when the function is not defined', () => {
    const unknown = parallel?.branches?.[3]
    assert.equal(unknown?.nodes.length, 1)
    assert.equal(source[(unknown?.nodes[0].sourceLine ?? 1) - 1].includes('missingBranch'), true)
  })

  it('resolves a map callback returned by a factory and ignores a bracketed comment', () => {
    assert.equal(map?.label, 'notify-all')
    assert.equal(map?.branches?.length, 1)
    assert.equal(map?.branches?.[0].dynamic, true)
    assert.deepEqual(map?.branches?.[0].nodes.map((n) => n.label), ['notify-?'])
    assert.ok(source[(map?.branches?.[0].nodes[0].sourceLine ?? 1) - 1].includes('itemCtx.step('))
  })

  it('reads an inline map callback from the config example', () => {
    const config = parser.parseFile(resolve(examplesDir, 'order-workflow-config.ts'))
    const configMap = config.nodes.find((n) => n.kind === 'map')
    assert.equal(configMap?.label, 'batch-process')
    assert.deepEqual(configMap?.branches?.[0].nodes.map((n) => n.label), ['process-?'])
  })

  it('gives invoke branches in the order example a source line', () => {
    const order = parser.parseFile(resolve(examplesDir, 'order-parallel.ts'))
    const branchNodes = order.nodes.flatMap((n) => (n.branches ?? []).flatMap((b) => b.nodes))
    assert.ok(branchNodes.length > 0)
    for (const node of branchNodes) assert.ok(node.sourceLine, `${node.label} should have a source line`)
  })
})

describe('TypeScriptParser if/else if/else and try/catch', () => {
  const file = resolve(fixturesDir, 'typescript_else_chain.ts')
  const graph = parser.parseFile(file)
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'on error',
      'order.vip',
      'order.total > 100',
      'on error',
      'not (order.total < 0)',
    ])
  })

  it('sends a catch block that returns to End', () => {
    assert.ok(edges.includes('on error -> refund [yes]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('on error -> order.vip [no]'))
    const catchNode = graph.nodes.find((n) => n.label === 'on error')
    assert.equal(catchNode?.thenReturns, true)
  })

  it('keeps the else if and else bodies and lets each body rejoin at the next step', () => {
    assert.ok(edges.includes('order.vip -> vip-perk [yes]'))
    assert.ok(edges.includes('order.vip -> order.total > 100 [no]'))
    assert.ok(edges.includes('order.total > 100 -> discount [yes]'))
    assert.ok(edges.includes('order.total > 100 -> standard [no]'))
    assert.ok(edges.includes('vip-perk -> not (order.total < 0)'))
    assert.ok(edges.includes('standard -> not (order.total < 0)'))
  })

  it('rejoins after a nested try/catch that ends an else if body', () => {
    assert.ok(edges.includes('notify -> on error'))
    assert.ok(edges.includes('on error -> log-failure [yes]'))
    assert.ok(edges.includes('on error -> not (order.total < 0) [no]'))
    assert.ok(edges.includes('log-failure -> not (order.total < 0)'))
    assert.ok(!edges.includes('log-failure -> standard'))
  })

  it('wraps an else in a not-condition when only the else has durable calls', () => {
    assert.ok(edges.includes('not (order.total < 0) -> audit [yes]'))
    assert.ok(edges.includes('not (order.total < 0) -> finish [no]'))
    assert.ok(edges.includes('audit -> finish'))
  })

  it('keeps every node reachable', () => {
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
  })
})

describe('TypeScriptParser source lines for End', () => {
  it('points End at the start of the final return statement', () => {
    const file = resolve(fixturesDir, 'typescript_else_chain.ts')
    const lines = readFileSync(file, 'utf-8').split('\n')
    const end = parser.parseFile(file).nodes.find((n) => n.kind === 'end')
    assert.ok(lines[(end?.sourceLine ?? 1) - 1].includes("return context.step('finish'"))
  })

  it('does not point End at a closing parenthesis', () => {
    const file = resolve(fixturesDir, 'microvm-handler-ref.ts')
    const lines = readFileSync(file, 'utf-8').split('\n')
    const end = parser.parseFile(file).nodes.find((n) => n.kind === 'end')
    assert.ok(lines[(end?.sourceLine ?? 1) - 1].includes('return runMicrovmSession('))
  })
})

describe('TypeScriptParser: SDK 3.x config objects', () => {
  const graph = parseFile(resolve(fixturesDir, 'typescript_sdk3_config.ts'))
  const byKind = (kind: string) => graph.nodes.find((node) => node.kind === kind)

  it('should read nesting and threshold completion configs', () => {
    assert.equal(byKind('parallel')?.nestingType, 'FLAT')
    assert.equal(byKind('parallel')?.completionConfig, 'min successful: 1')
    assert.equal(byKind('map')?.completionConfig, 'tolerated failure percentage: 25, tolerated failure count: 2')
  })

  it('should treat withRetry without a child context as FLAT', () => {
    assert.equal(byKind('withRetry')?.nestingType, 'FLAT')
  })
})

describe('step semantics names', () => {
  it('shows old and new SDK names the same way and hides the default', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_step_semantics.ts'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics]),
      [['most-old', 'AtMostOncePerRetry'], ['most-new', 'AtMostOncePerRetry'], ['async', 'AtLeastOnceAsync'], ['least', undefined]],
    )
  })
})

describe('TypeScriptParser extensions', () => {
  it('parses agentcore and agentcoreSession calls with session jobs', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'agentcore.ts'))

    const nodes = graph.nodes.filter((n) => n.kind === 'agentcore')
    assert.deepEqual(nodes.map((n) => [n.label, n.subType]), [
      ['review', 'Agentcore'],
      ['pipeline', 'AgentcoreSession'],
    ])
    assert.deepEqual(nodes[1].children?.map((n) => [n.label, n.kind, n.subType]), [
      ['build', 'agentcore', 'AgentcoreSessionJob'],
      ['wait: pause', 'wait', undefined],
      ['test', 'agentcore', 'AgentcoreSessionJob'],
    ])
    assert.ok(!graph.nodes.some((n) => n.kind === 'wait'), 'Session operations should not leak to the top level')
  })

  it('shows decider and llm calls as steps with their operation as subtype', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'ai.ts'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(steps.map((n) => [n.label, n.subType]), [
      ['decider.classify', 'DeciderClassify'],
      ['wants-human', 'DeciderCheck'],
      ['llm.ask', 'LlmAsk'],
    ])
  })

  it('ignores helper calls that do not take the durable context', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_ai_other_calls.ts'))

    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['llm.ask'])
  })
})

describe('TypeScriptParser extension imports and callbacks', () => {
  it('finds decider, llm and agentcore through namespace imports, aliases and helpers', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_ai_imports.ts'))
    const labels = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end').map((n) => `${n.kind}:${n.label}`)
    assert.deepEqual(labels.slice(0, 8), [
      'step:classify-named',
      'promiseAll:Promise.all',
      'step:llm.ask',
      'agentcore:ns-agentcore',
      'agentcore:alias-agentcore',
      'step:decider.check',
      'agentcore:named-handler',
      'map:each',
    ])
    const all = graph.nodes.find((n) => n.kind === 'promiseAll')
    assert.deepEqual(all?.branches?.map((b) => b.nodes.map((n) => n.label)), [['decider.check'], ['llm.ask']])
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [['decider.check'], ['llm.ask']])
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.deepEqual(child?.children?.map((n) => n.label), ['decider.check'])
  })

  it('reads child context callbacks with an expression body', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_child_expression.ts'))
    const children = graph.nodes.filter((n) => n.kind === 'runInChildContext').map((n) => n.children?.map((c) => c.label))
    assert.deepEqual(children, [['inner-expr'], ['inner-block'], ['inner-await']])
  })
})

describe('TypeScriptParser handler defaults', () => {
  const stepsOf = (file: string) =>
    parser.parseFile(resolve(fixturesDir, file)).nodes.flatMap((n) => [n, ...(n.branches?.flatMap((b) => b.nodes) ?? [])]).filter((n) => n.kind === 'step')

  it('applies defaultStepSemantics and defaultRetryStrategy from a config variable', () => {
    const steps = stepsOf('typescript_handler_defaults.ts')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['inherits', 'AtMostOncePerRetry', 'createRetryStrategy'],
        // An explicit AtLeastOnce keeps the default semantics from overriding it.
        ['own-semantics', undefined, 'createRetryStrategy'],
        ['own-retry', 'AtMostOncePerRetry', 'fastRetry'],
        ['in-branch', 'AtMostOncePerRetry', 'createRetryStrategy'],
      ],
    )
    assert.ok(steps.every((n) => n.semanticsExplicit === undefined))
  })

  it('reads an inline config with a string semantics name', () => {
    const steps = stepsOf('typescript_handler_defaults_inline.ts')
    assert.deepEqual(steps.map((n) => [n.stepSemantics, n.retryStrategy]), [['AtLeastOnceAsync', undefined]])
  })

  it('leaves steps alone when the handler has no config', () => {
    const steps = stepsOf('typescript_step_semantics.ts')
    assert.deepEqual(steps.map((n) => n.stepSemantics), ['AtMostOncePerRetry', 'AtMostOncePerRetry', 'AtLeastOnceAsync', undefined])
    assert.ok(steps.every((n) => n.semanticsExplicit === undefined))
  })
})

describe('TypeScriptParser handler detection', () => {
  it('finds a handler imported under an alias', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_handler_alias.ts'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['aliased'])
  })

  it('finds a handler called through a namespace import', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_handler_namespace.ts'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['namespaced'])
  })
})

describe('TypeScriptParser pauses', () => {
  it('marks onPause hooks and pausing retry strategies', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_pauses.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step' || n.kind === 'waitForCallback').map((n) => [n.label, n.pauses]),
      [
        ['inline-pause-every', true],
        ['variable-pause-every', true],
        ['decision-pause', true],
        ['hook', true],
        ['approval', true],
        ['plain', undefined],
        ['outer', undefined],
      ],
    )
    assert.match(renderMermaid(graph), /can pause/)
  })

  it('marks steps that inherit a pausing default retry strategy', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_pauses_default.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.pauses]),
      [['inherits', true], ['own', undefined]],
    )
  })
})

describe('TypeScriptParser llm custom transport', () => {
  it('labels an llm() call that has transport and maxTokens options', () => {
    // Shape of the SDK's llm-custom-transport example.
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_llm_custom_transport.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.subType, n.pauses]),
      [['llm.ask', 'LlmAsk', undefined]],
    )
  })
})

describe('TypeScriptParser handler defaults and unreadable options', () => {
  it('keeps a default off steps that set their own retry or take a config it cannot read', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_handler_defaults_opaque.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['inherits', 'AtMostOncePerRetry', 'createRetryStrategy'],
        ['inline-retry', 'AtMostOncePerRetry', undefined],
        ['config-variable', undefined, undefined],
        ['config-spread', undefined, undefined],
      ],
    )
  })

  it('leaves no internal marker in the output', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_handler_defaults_opaque.ts'))
    assert.ok(!JSON.stringify(graph).includes('Explicit'))
  })
})

describe('TypeScriptParser pauseEvery values', () => {
  it('marks a step only when pauseEvery can be on', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_pause_every_values.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.pauses]),
      [
        ['zero', undefined],
        ['undefined', undefined],
        ['three', true],
        ['variable', true],
        ['decision-false', undefined],
        ['decision-true', true],
      ],
    )
  })
})

describe('TypeScriptParser combinators', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'combinators.ts'))
  const combinator = (label: string) => {
    const node = graph.nodes.find((n) => n.label === label)
    assert.ok(node, `no node labelled ${label}`)
    return node
  }
  const memberLabels = (label: string) => combinator(label).branches?.map((b) => b.nodes.map((n) => n.label).join(','))

  it('emits each combinator kind', () => {
    assert.equal(combinator('validate-order').kind, 'promiseAll')
    assert.equal(combinator('cheapest-carrier').kind, 'promiseAny')
    assert.equal(combinator('payment-or-timeout').kind, 'promiseRace')
    assert.equal(combinator('promise.allSettled').kind, 'promiseAllSettled')
    assert.equal(combinator('Promise.all').kind, 'promiseAll')
    assert.equal(combinator('Promise.race').kind, 'promiseRace')
    assert.equal(combinator('Promise.allSettled').kind, 'promiseAllSettled')
    assert.equal(combinator('Promise.any').kind, 'promiseAny')
  })

  it('takes members written inline, in argument order', () => {
    assert.deepEqual(memberLabels('cheapest-carrier'), ['quote-dhl', 'quote-ups'])
    assert.deepEqual(memberLabels('promise.allSettled'), ['send-email', 'send-sms'])
    const invoke = combinator('promise.allSettled').branches![0].nodes[0]
    assert.equal(invoke.kind, 'invoke')
    assert.equal(invoke.target, 'notify-email-fn')
    assert.equal(combinator('promise.allSettled').branches![0].dynamic, false)
  })

  it('takes members held in variables, with the operation own line', () => {
    assert.deepEqual(memberLabels('validate-order'), ['check-inventory', 'fraud-screening'])
    const [inventory, fraud] = combinator('validate-order').branches!.map((b) => b.nodes[0])
    assert.equal(inventory.sourceLine, 11)
    assert.equal(fraud.sourceLine, 12)
    assert.equal(combinator('validate-order').sourceLine, 14)
    assert.deepEqual(memberLabels('Promise.allSettled'), ['reserve-stock', 'hold-payment'])
  })

  it('removes members from the sequence and keeps the order of what is between', () => {
    const topLevel = graph.nodes.map((n) => n.label)
    for (const member of ['check-inventory', 'fraud-screening', 'quote-dhl', 'send-sms', 'wait: wait-1-second', 'reserve-stock']) {
      assert.ok(!topLevel.includes(member), `${member} should only be in a branch`)
    }
    assert.ok(topLevel.indexOf('audit-log') < topLevel.indexOf('validate-order'))
  })

  it('reads the name argument, and falls back to the default label', () => {
    assert.ok(graph.nodes.some((n) => n.label === 'validate-order'))
    assert.ok(graph.nodes.some((n) => n.label === 'promise.allSettled'))
    assert.ok(graph.nodes.some((n) => n.label === 'Promise.any'))
  })

  it('sets noOperation only on plain Promise combinators', () => {
    for (const label of ['Promise.all', 'Promise.race', 'Promise.allSettled', 'Promise.any']) {
      assert.equal(combinator(label).noOperation, true, label)
    }
    for (const label of ['validate-order', 'promise.allSettled', 'cheapest-carrier', 'payment-or-timeout']) {
      assert.equal(combinator(label).noOperation, undefined, label)
    }
  })

  it('makes a dynamic branch from a mapped list, inline or through a variable', () => {
    const packed = combinator('pack-items').branches!
    assert.equal(packed.length, 1)
    assert.equal(packed[0].dynamic, true)
    assert.equal(packed[0].nodes[0].kind, 'step')

    const dispatch = combinator('dispatch').branches!
    assert.equal(dispatch.length, 1)
    assert.equal(dispatch[0].dynamic, true)
    assert.equal(dispatch[0].nodes[0].kind, 'invoke')
    assert.ok(!graph.nodes.some((n) => n.label.startsWith('ship-from')))
  })

  it('leaves unresolvable members in the sequence', () => {
    const labels = combinator('print-labels')
    assert.equal(labels.branches, undefined)
    assert.ok(graph.nodes.some((n) => n.label.startsWith('label-')))
  })

  it('ignores Promise.all that waits on no durable operation', () => {
    assert.equal(graph.nodes.filter((n) => n.label === 'Promise.all').length, 1)
    assert.ok(!graph.nodes.some((n) => n.sourceLine === 74))
  })

  it('handles a renamed context parameter and unawaited combinators', () => {
    const file = resolve(fixturesDir, 'combinators-ctx.ts')
    const g = parser.parseFile(file)
    const all = g.nodes.find((n) => n.kind === 'promiseAll')
    assert.ok(all)
    assert.deepEqual(all.branches?.map((b) => b.name), ['reserve', 'charge'])
    assert.deepEqual(g.nodes.filter((n) => n.kind === 'step').map((n) => n.label), [])
  })
})

describe('TypeScriptParser combinators over members started in an enclosing block', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'combinator-blocks.ts'))
  const everyNode = graph.nodes.flatMap((n) => [n, ...(n.branches ?? []).flatMap((b) => b.nodes)])
  const labelOf = (id: string) => everyNode.find((n) => n.id === id)!.label
  const byLabel = (label: string) => {
    const node = everyNode.find((n) => n.label === label)
    assert.ok(node, `no node labelled ${label}`)
    return node
  }
  const members = (label: string) => byLabel(label).branches?.map((b) => b.nodes.map((n) => n.label).join(','))
  const topLevel = () => graph.nodes.map((n) => n.label)
  const edgeLabels = (from: string, to?: string) =>
    graph.edges
      .filter((e) => e.from === byLabel(from).id && (to === undefined || e.to === byLabel(to).id))
      .map((e) => `${labelOf(e.to)}${e.label ? `(${e.label})` : ''}`)

  it('takes outer members into a combinator inside try', () => {
    assert.deepEqual(members('both'), ['charge', 'notify'])
    assert.ok(!topLevel().includes('charge') && !topLevel().includes('notify'))
  })

  it('keeps the on error condition edges after the members move', () => {
    const cond = graph.nodes.find((n) => n.kind === 'condition' && n.label === 'on error')!
    assert.equal(cond.thenCount, 1)
    assert.deepEqual(edgeLabels('Start'), ['both'])
    assert.deepEqual(edgeLabels('both'), ['charge', 'notify'])
    const catchEdges = graph.edges.filter((e) => e.from === cond.id).map((e) => `${e.label}>${labelOf(e.to)}`)
    assert.deepEqual(catchEdges, ['yes>compensate', 'no>event.id'])
    assert.ok(graph.edges.some((e) => e.from === byLabel('charge').id && e.to === cond.id))
    assert.ok(graph.edges.some((e) => e.from === byLabel('compensate').id && e.to === byLabel('event.id').id))
  })

  it('takes outer members into a combinator inside an if', () => {
    assert.deepEqual(members('reserve-or-hold'), ['reserve', 'hold'])
    const cond = graph.nodes.filter((n) => n.label === 'event.id')[0]
    assert.equal(cond.thenCount, 1)
  })

  it('keeps the if edges', () => {
    const cond = graph.nodes.filter((n) => n.label === 'event.id')[0]
    const out = graph.edges.filter((e) => e.from === cond.id).map((e) => `${e.label}>${labelOf(e.to)}`)
    assert.deepEqual(out, ['yes>reserve-or-hold', 'no>after-if'])
    assert.deepEqual(edgeLabels('reserve', 'after-if'), ['after-if'])
    assert.deepEqual(edgeLabels('hold', 'after-if'), ['after-if'])
  })

  it('resolves a shadowed variable to the nearest declaration', () => {
    assert.deepEqual(members('shadow-any'), ['inner-shadowed'])
    assert.ok(topLevel().includes('outer-shadowed'))
  })

  it('leaves a member started in a loop and combined after it unresolved', () => {
    assert.equal(byLabel('after-loop').branches, undefined)
    assert.ok(topLevel().includes('looped'))
    assert.equal(byLabel('loop: const id of [1, 2] x2').bodyCount, 1)
  })

  it('mixes one outer member with one inline member', () => {
    assert.deepEqual(members('mixed'), ['mixed-outer', 'mixed-inline'])
    assert.ok(!topLevel().includes('mixed-outer') && !topLevel().includes('mixed-inline'))
    assert.deepEqual(edgeLabels('mixed-recover'), ['End'])
  })
})
