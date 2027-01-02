import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'
import { TypeScriptParser } from './typescript.js'
import { buildEdges, type WorkflowEdge, type WorkflowNode } from '../graph.js'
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
    assert.deepEqual(child.children?.map((n) => n.label), ['nested-step', 'nested-wait'])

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
      () => parser.parseFile(resolve(fixturesDir, 'order_processor_old.py')),
      /No withDurableExecution/
    )
  })

  it('detects stepSemantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate-order')
    assert.ok(step, 'Should find validate-order step')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('detects custom subType labels', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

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
      ['pause', 'wait', undefined],
      ['read', 'microvm', 'MicrovmSessionJob'],
    ])

    const internal = session.children.filter((n) =>
      ['callback', 'launch', 'request', 'terminate'].includes(n.label)
    )
    assert.equal(internal.length, 0, 'Extension internals should not appear as user operations')
    assert.ok(!graph.nodes.some((n) => n.kind === 'wait' && n.label === 'pause'), 'Session operations should not leak to the top level')
  })

  it('resolves a named microvmSession handler and aliased imports', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'microvm-handler-ref.ts'))

    const session = graph.nodes.find((n) => n.kind === 'microvm')
    assert.ok(session)
    assert.equal(session.label, 'ci-pipeline')
    assert.equal(session.subType, 'MicrovmSession')
    assert.deepEqual(session.children?.map((n) => [n.label, n.subType]), [
      ['build', 'MicrovmSessionJob'],
      ['cool-down', undefined],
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
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.nestingType, 'FLAT')
  })

  it('detects completionConfig on parallel node', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.completionConfig, 'minSuccessful:1')
  })

  it('detects nestingType on map node', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should find map node')
    assert.equal(map.nestingType, 'FLAT')
    assert.equal(map.completionConfig, 'toleratedPct:100%')
  })

  it('detects tenantId on invoke node', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke' && n.target === 'tenant-fulfillment')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('detects nestingType on runInChildContext with isVirtual', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext' && n.label === 'isolated-logic')
    assert.ok(child, 'Should find runInChildContext node')
    assert.equal(child.nestingType, 'FLAT')
  })

  it('detects nestingType on withRetry with virtualContext', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))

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
    const config = parser.parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))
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
      'order.vip',
      'order.total > 100',
      'not (order.total < 0)',
    ])
  })

  it('sends a catch block that returns to End', () => {
    assert.ok(edges.includes('try -> refund [error]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('charge -> order.vip'))
    assert.ok(!edges.includes('refund -> order.vip'))
    assert.equal(graph.nodes.find((n) => n.label === 'refund')?.exits, true)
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
    assert.ok(edges.includes('try -> notify'))
    assert.ok(edges.includes('try -> log-failure [error]'))
    assert.ok(edges.includes('notify -> not (order.total < 0)'))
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
    assert.equal(byKind('parallel')?.completionConfig, 'minSuccessful:1')
    assert.equal(byKind('map')?.completionConfig, 'toleratedFailures:2 toleratedPct:25%')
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
      ['pause', 'wait', undefined],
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
        ['inline-retry', 'AtMostOncePerRetry', 'custom'],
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
    for (const member of ['check-inventory', 'fraud-screening', 'quote-dhl', 'send-sms', 'wait-1-second', 'reserve-stock']) {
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

  it('draws a list filled by a loop as one dynamic branch (DV-58)', () => {
    const labels = combinator('print-labels')
    assert.deepEqual(labels.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.kind)]), [['label-?', true, ['invoke']]])
    assert.ok(!graph.nodes.some((n) => n.label.startsWith('label-')))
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

  it('keeps the try node and its error edge after the members move', () => {
    const tryNode = graph.nodes.find((n) => n.kind === 'try')!
    assert.equal(tryNode.bodyCount, 1)
    assert.deepEqual(tryNode.catches?.map((c) => [c.label, c.count]), [['error', 1]])
    assert.deepEqual(edgeLabels('Start'), ['try'])
    assert.deepEqual(edgeLabels('try'), ['both', 'compensate(error)'])
    assert.deepEqual(edgeLabels('both'), ['charge', 'notify'])
    assert.ok(graph.edges.some((e) => e.from === byLabel('charge').id && e.to === byLabel('event.id').id))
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

describe('TypeScriptParser control flow from the published samples', () => {
  const published = resolve(fixturesDir, 'published')
  const orderProcessor = resolve(published, 'sample-lambda-durable-functions/Industry Solutions/Retail/OrderProcessing/lib/lambda/order-processor.ts')
  const paymentProcessor = resolve(published, 'sample-lambda-durable-functions/Industry Solutions/Retail/OrderProcessing/lib/lambda/payment-processor.ts')
  const orchestrator = resolve(published, 'serverless-patterns/lambda-durable-parallel-processing/nodejs/sam/src/orchestrator/index.js')
  const flow = parser.parseFile(resolve(fixturesDir, 'typescript_control_flow.ts'))
  const flowEdges = edgeLines(flow)
  const labels = (graph: ReturnType<TypeScriptParser['parseFile']>) => graph.nodes.map((n) => n.label)

  // DV-26
  it('draws an unnamed array of branch functions as branches (orchestrator sample)', () => {
    const graph = parser.parseFile(orchestrator)
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(parallel?.branches?.map((b) => b.name), ['check-inventory', 'validate-payment', 'calculate-shipping', 'calculate-tax'])
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [
      ['check-inventory'], ['validate-payment'], ['calculate-shipping'], ['calculate-tax'],
    ])
    const lines = edgeLines(graph)
    for (const name of ['check-inventory', 'validate-payment', 'calculate-shipping', 'calculate-tax']) {
      assert.ok(lines.includes(`parallel -> ${name}`) || lines.includes(`parallel -> ${name} [${name}]`), name)
      assert.ok(lines.includes(`${name} -> validate-results`), name)
    }
  })

  it('reads a function array without a name in a handwritten case', () => {
    const parallel = flow.nodes.find((n) => n.kind === 'parallel')
    assert.equal(parallel?.label, 'parallel')
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes.map((n) => n.label)), [['left'], ['right']])
  })

  // DV-24
  it('draws a closure only the catch block calls on the catch path (order-processor sample)', () => {
    const graph = parser.parseFile(orderProcessor)
    const lines = edgeLines(graph)
    const names = labels(graph)
    assert.ok(names.indexOf('compensate-release-inventory') > names.indexOf('process-payment'))
    assert.ok(!lines.includes('reserve-inventory -> compensate-release-inventory'))
    assert.ok(lines.includes('reserve-inventory -> process-payment'))
    // The guard throws inside the try block, so "yes" goes to the try's catch (DV-47). The try returns at its end, so the run ends there, and the error edge leaves the try for the compensation loop
    assert.ok(lines.includes('!paymentResult.paymentApproved -> try [yes]'))
    assert.ok(lines.includes('!paymentResult.paymentApproved -> End [no]'))
    assert.ok(lines.includes('try -> reserve-inventory'))
    assert.ok(lines.includes('try -> loop: const comp of compensations.reverse() [error]'))
    // Each compensation goes round the loop again, and the loop ends the run when it's done (DV-29)
    assert.ok(lines.includes('compensate-release-inventory -> loop: const comp of compensations.reverse() [next]'))
    assert.ok(lines.includes('loop: const comp of compensations.reverse() -> End [done]'))
  })

  it('draws the same in a handwritten case', () => {
    assert.ok(flowEdges.includes('try -> reserve'))
    assert.ok(flowEdges.includes('try -> loop: const entry of undo [error]'))
    assert.ok(flowEdges.includes('charge -> End'))
    assert.ok(flowEdges.includes('loop: const entry of undo -> compensate-release'))
    assert.ok(!flowEdges.includes('reserve -> compensate-release'))
    assert.ok(!flowEdges.includes('charge -> compensate-release'))
  })

  it('draws a try whose catch returns without durable work, and skips the parse try inside it (payment-processor sample)', () => {
    const graph = parser.parseFile(paymentProcessor)
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'try').length, 1)
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'condition'), [])
    assert.deepEqual(graph.edges.map((e) => `${e.from}>${e.to}${e.label ? `:${e.label}` : ''}`), [
      'node_start>try_2', 'try_2>callback_1', 'try_2>node_end:error', 'callback_1>node_end',
    ])
  })

  it('skips a try with no durable work in a handwritten case', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_try_plain.ts'))
    assert.deepEqual(labels(graph), ['Start', 'load', 'save', 'End'])
  })

  // DV-22
  it('keeps checks inside a step and its retry strategy out of the flow', () => {
    assert.ok(!flow.nodes.some((n) => n.label === '!event.ok' || n.label === 'attempt > 3'))
    assert.ok(flowEdges.includes('validate -> loop: const item of event.items'))
  })

  // DV-23
  it('draws continue after a guard as a "yes" back to the loop', () => {
    assert.ok(flowEdges.includes('loop: const item of event.items -> item.skip'))
    assert.ok(flowEdges.includes('item.skip -> loop: const item of event.items [yes]'))
    assert.ok(flowEdges.includes('item.skip -> enrich [no]'))
    assert.ok(flowEdges.includes('notify -> loop: const item of event.items [next]'))
  })

  it('sends a guard that does work and then continues back to the loop', () => {
    assert.ok(flowEdges.includes('!item.valid -> log-skip [yes]'))
    assert.ok(flowEdges.includes('!item.valid -> store [no]'))
    assert.ok(flowEdges.includes('log-skip -> loop: const item of event.more [next]'))
    assert.ok(!flowEdges.includes('log-skip -> store'))
  })

  // DV-27
  it('draws an operation in a ternary as conditional', () => {
    assert.ok(flowEdges.includes('Start -> not (event.id)'))
    assert.ok(flowEdges.includes('not (event.id) -> generate-id [yes]'))
    assert.ok(flowEdges.includes('not (event.id) -> validate [no]'))
    assert.ok(flowEdges.includes('generate-id -> validate'))
  })

  describe('continue and break in loops', () => {
    const drawnGraph = (body: string) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'dv-jump-'))
      const file = resolve(dir, 'wf.ts')
      writeFileSync(file, `import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
${body}
})
`)
      try {
        return parser.parseFile(file)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const drawn = (body: string) => edgeLines(drawnGraph(body))

    it('sends a guard continue back to the loop', () => {
      const edges = drawn(`for (const x of event.xs) {
  if (x.skip) continue
  await context.step('a', async () => x)
}`)
      assert.ok(edges.includes('x.skip -> loop: const x of event.xs [yes]'))
      assert.ok(edges.includes('x.skip -> a [no]'))
    })

    it('sends a guard break past the loop', () => {
      const edges = drawn(`for (const x of event.xs) {
  if (x.stop) break
  await context.step('a', async () => x)
}
await context.step('after', async () => 1)`)
      assert.ok(edges.includes('x.stop -> after [yes]'))
      assert.ok(edges.includes('x.stop -> a [no]'))
    })

    it('draws a branch that works and then continues', () => {
      const edges = drawn(`while (event.more) {
  if (event.bad) {
    await context.step('log', async () => 1)
    continue
  }
  await context.step('store', async () => 1)
}`)
      assert.ok(edges.includes('event.bad -> log [yes]'))
      assert.ok(edges.includes('log -> loop: event.more [next]'))
      assert.ok(edges.includes('event.bad -> store [no]'))
    })

    it('draws a branch that works and then breaks', () => {
      const edges = drawn(`do {
  if (event.done) {
    await context.step('finish', async () => 1)
    break
  }
  await context.step('work', async () => 1)
} while (event.more)
await context.step('after', async () => 1)`)
      assert.ok(edges.includes('event.done -> finish [yes]'))
      assert.ok(edges.includes('finish -> after [break]'))
      assert.ok(edges.includes('event.done -> work [no]'))
    })

    it('draws continue inside a loop in a child context', () => {
      const graph = drawnGraph(`await context.runInChildContext('batch', async (child: DurableContext) => {
  for (const x of event.xs) {
    if (x.skip) continue
    await child.step('inner', async () => x)
  }
})`)
      const children = graph.nodes.find((n) => n.kind === 'runInChildContext')!.children!
      const byId = new Map(children.map((n) => [n.id, n.label]))
      const edges = buildEdges(children).map((e) => `${byId.get(e.from)} -> ${byId.get(e.to)}${e.label ? ` [${e.label}]` : ''}`)
      assert.ok(edges.includes('x.skip -> loop: const x of event.xs [yes]'))
      assert.ok(edges.includes('x.skip -> inner [no]'))
    })

    it('does not treat a break in a switch as a loop break', () => {
      const edges = drawn(`for (const x of event.xs) {
  switch (x.kind) {
    case 'a':
      if (x.flag) break
      break
  }
  await context.step('a', async () => x)
}`)
      assert.ok(!edges.some((edge) => edge.includes('[break]') || edge.startsWith('x.flag')))
    })
  })
})

// DV-38
describe('TypeScriptParser try blocks (DV-38)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'typescript_try_blocks.ts'))
  // Name each node by its label. A try has no label of its own, so it is named by its catch's line.
  const names = (nodes: WorkflowNode[]) => new Map(nodes.map((n) => [n.id, n.kind === 'try' ? `try@${n.catches![0].sourceLine}` : n.label]))
  const drawn = (nodes: WorkflowNode[], edges: WorkflowEdge[]) => {
    const byId = names(nodes)
    return edges.map((e) => `${byId.get(e.from)}>${byId.get(e.to)}:${e.label ?? ''}${e.style ? `/${e.style}` : ''}`)
  }
  /** The edges that leave the nodes of one case. */
  const caseEdges = (...labels: string[]) => {
    const byId = names(graph.nodes)
    return drawn(graph.nodes, graph.edges.filter((e) => labels.includes(byId.get(e.from)!)))
  }
  const tryNode = (line: number) => graph.nodes.find((n) => n.kind === 'try' && n.catches![0].sourceLine === line)!
  const clauses = (line: number) => tryNode(line).catches!.map((c) => [c.label, c.count, c.exits, c.loopJump])

  it('lists the nodes in order: the try, its block, then its catch', () => {
    assert.deepEqual(
      graph.nodes.map((n) => n.label),
      [
        'Start',
        'try', 'charge', 'ship', 'refund',
        'try', 'reserve', 'release',
        'try', 'notify',
        'try', 'audit',
        'event.quick', 'try', 'quick-path', 'quick-fallback',
        'try', 'lock', 'unlock-early', 'cleanup',
        'loop: const item of event.items', 'try', 'process', 'skip-item', 'record',
        'loop: const page of event.pages', 'try', 'fetch-page',
        'inner',
        'try', 'outer-work', 'try', 'inner-try', 'inner-catch', 'outer-catch',
        'on error', 'default-config',
        'finish',
        'End',
      ],
    )
  })

  it('draws a catch with work as an error edge from the try, and both paths rejoin', () => {
    assert.deepEqual(tryNode(9).bodyCount, 2)
    assert.deepEqual(clauses(9), [['error', 1, undefined, undefined]])
    assert.deepEqual(caseEdges('try@9', 'charge', 'ship', 'refund'), [
      'try@9>charge:',
      'try@9>refund:error',
      'charge>ship:',
      'ship>try@16:',
      'refund>try@16:',
    ])
  })

  it('draws a catch that does work and rethrows: its last node ends the run', () => {
    assert.deepEqual(clauses(16), [['error', 1, undefined, undefined]])
    assert.equal(graph.nodes.find((n) => n.label === 'release')?.exits, true)
    assert.deepEqual(caseEdges('try@16', 'reserve', 'release'), [
      'try@16>reserve:',
      'try@16>release:error',
      'reserve>try@24:',
      'release>End:',
    ])
  })

  it('sends the error edge of an empty catch that rethrows to End', () => {
    assert.deepEqual(clauses(24), [['error', 0, true, undefined]])
    assert.deepEqual(caseEdges('try@24', 'notify'), [
      'try@24>notify:',
      'try@24>End:error',
      'notify>try@31:',
    ])
  })

  it('sends the error edge of an empty catch that swallows past the try', () => {
    assert.deepEqual(clauses(31), [['error', 0, undefined, undefined]])
    assert.deepEqual(caseEdges('try@31', 'audit'), [
      'try@31>audit:',
      'try@31>event.quick:error',
      'audit>event.quick:',
    ])
  })

  it('ends the run at a return at the end of the try block, inside a branch', () => {
    assert.equal(graph.nodes.find((n) => n.label === 'quick-path')?.exits, true)
    assert.deepEqual(caseEdges('event.quick', 'try@40', 'quick-path', 'quick-fallback'), [
      'event.quick>try@40:yes',
      'event.quick>try@48:no',
      'try@40>quick-path:',
      'try@40>quick-fallback:error',
      'quick-path>End:',
      'quick-fallback>try@48:',
    ])
  })

  it('draws finally after both paths', () => {
    assert.deepEqual(caseEdges('try@48', 'lock', 'unlock-early', 'cleanup'), [
      'try@48>lock:',
      'try@48>unlock-early:error',
      'lock>cleanup:',
      'unlock-early>cleanup:',
      'cleanup>loop: const item of event.items:',
    ])
  })

  it('sends a catch that continues a loop back to the loop', () => {
    assert.equal(graph.nodes.find((n) => n.label === 'skip-item')?.loopJump, 'continue')
    assert.deepEqual(caseEdges('loop: const item of event.items', 'try@58', 'process', 'skip-item', 'record'), [
      'loop: const item of event.items>try@58:',
      'loop: const item of event.items>loop: const page of event.pages:done',
      'try@58>process:',
      'try@58>skip-item:error',
      'process>record:',
      'skip-item>loop: const item of event.items:next/back',
      'record>loop: const item of event.items:next/back',
    ])
  })

  it('sends an empty catch that breaks a loop out of the loop', () => {
    assert.deepEqual(clauses(69), [['error', 0, undefined, 'break']])
    assert.deepEqual(caseEdges('loop: const page of event.pages', 'try@69', 'fetch-page'), [
      'loop: const page of event.pages>try@69:',
      'loop: const page of event.pages>inner:done',
      'try@69>fetch-page:',
      'try@69>inner:error',
      'fetch-page>loop: const page of event.pages:next/back',
    ])
  })

  it('draws a try inside a child context with the same edges', () => {
    const child = graph.nodes.find((n) => n.label === 'inner')!
    assert.deepEqual(child.children!.map((n) => n.label), ['try', 'inner-work', 'inner-recover'])
    assert.deepEqual(drawn(child.children!, buildEdges(child.children!)), [
      'try@78>inner-work:',
      'try@78>inner-recover:error',
    ])
  })

  it('draws a try inside a try: each error edge leaves its own try', () => {
    assert.deepEqual(tryNode(91).bodyCount, 4)
    assert.deepEqual(tryNode(88).bodyCount, 1)
    assert.deepEqual(caseEdges('try@91', 'outer-work', 'try@88', 'inner-try', 'inner-catch', 'outer-catch'), [
      'try@91>outer-work:',
      'try@91>outer-catch:error',
      'outer-work>try@88:',
      'try@88>inner-try:',
      'try@88>inner-catch:error',
      'inner-try>on error:',
      'inner-catch>on error:',
      'outer-catch>on error:',
    ])
  })

  it('keeps a catch with work as an on error condition when the try has no durable work', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'try').length, 10)
    assert.deepEqual(caseEdges('on error', 'default-config'), [
      'on error>default-config:yes',
      'on error>finish:no',
      'default-config>finish:',
    ])
  })

  describe('a catch or block that ends in a guard, and a try with only a finally', () => {
    const drawnSource = (body: string) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'dv-try-'))
      const file = resolve(dir, 'wf.ts')
      writeFileSync(file, `import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
${body}
})
`)
      try {
        const built = parser.parseFile(file)
        const byId = new Map(built.nodes.map((n) => [n.id, n.kind === 'try' ? 'try' : n.label]))
        return built.edges.map((e) => `${byId.get(e.from)}>${byId.get(e.to)}:${e.label ?? ''}`)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('ends the run after a guard at the end of a try block that returns', () => {
      assert.deepEqual(drawnSource(`  try {
    await context.step('a', async () => 1)
    if (event.bad) return 1
    return 2
  } catch (e) {
    await context.step('b', async () => 1)
  }
  await context.step('d', async () => 1)`), [
        'Start>try:', 'try>a:', 'try>b:error', 'a>event.bad:', 'event.bad>End:yes', 'event.bad>End:no', 'b>d:', 'd>End:',
      ])
    })

    it('draws a try with a finally and no catch as its operations', () => {
      assert.deepEqual(drawnSource(`  try {
    await context.step('a', async () => 1)
  } finally {
    await context.step('b', async () => 1)
  }`), ['Start>a:', 'a>b:', 'b>End:'])
    })
  })

  it('draws every edge once, from Start to End', () => {
    const lines = drawn(graph.nodes, graph.edges)
    assert.equal(new Set(lines).size, lines.length)
    assert.equal(lines[0], 'Start>try@9:')
    assert.equal(lines[lines.length - 1], 'finish>End:')
  })
})

describe('TypeScriptParser try blocks in published samples (DV-38)', () => {
  const published = resolve(fixturesDir, 'published/serverless-patterns')
  const drawn = (file: string) => {
    const graph = parser.parseFile(resolve(published, file))
    const byId = new Map(graph.nodes.map((n) => [n.id, n.kind === 'try' ? 'try' : n.label]))
    return graph.edges.map((e) => `${byId.get(e.from)}>${byId.get(e.to)}:${e.label ?? ''}${e.style ? `/${e.style}` : ''}`)
  }

  it('draws the saga orchestrator: the try returns, the catch compensates in a loop', () => {
    assert.deepEqual(drawn('lambda-durable-functions-saga/nodejs/sam/src/orchestrator/index.js'), [
      'Start>try:',
      'try>reserveFlight:',
      'try>loop: let i = completedSteps.length - 1; i >= 0; i--:error',
      'reserveFlight>reserveHotel:',
      'reserveHotel>reserveCar:',
      'reserveCar>End:',
      'loop: let i = completedSteps.length - 1; i >= 0; i-->cancel_?:',
      'loop: let i = completedSteps.length - 1; i >= 0; i-->End:done',
      'cancel_?>loop: let i = completedSteps.length - 1; i >= 0; i--:next/back',
    ])
  })

  it('draws the approval workflow: a callback that returns, a catch that returns', () => {
    assert.deepEqual(drawn('lambda-durable-testing/typescript/sam/src/approval-workflow/index.ts'), [
      'Start>create-request:',
      'create-request>try:',
      'try>approval:',
      'try>End:error',
      'approval>End:',
    ])
  })
})

describe('TypeScriptParser branch functions and operation names', () => {
  const nodeLabels = (nodes: { label: string }[]) => nodes.map((n) => n.label)

  const parseSource = (body: string) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'dv-names-'))
    const file = resolve(dir, 'wf.ts')
    writeFileSync(file, `import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
${body}
})
`)
    try {
      return parser.parseFile(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // DV-31
  describe('parallel over an array of functions that call .map', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'parallel-functions.ts'))
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')!

    it('draws one branch per function', () => {
      assert.equal(parallel.branches!.length, 3)
      assert.deepEqual(parallel.branches!.map((b) => b.dynamic), [false, false, false])
    })

    it('chains the operations of each function in its branch', () => {
      const [audio, moderation, summary] = parallel.branches!
      assert.deepEqual(nodeLabels(audio.nodes), ['transcription-result', 'parse-transcript', 'store-transcript'])
      assert.deepEqual(nodeLabels(moderation.nodes).slice(0, 4), ['try', 'publish-toxicity-started', 'detect-toxicity', 'publish-toxicity-finished'])
      assert.deepEqual(nodeLabels(summary.nodes), ['summarize'])
    })

    it('joins the edges of each branch in order and ends them at the next step', () => {
      const lines = edgeLines(graph)
      assert.ok(lines.includes('parallel -> transcription-result'))
      assert.ok(lines.includes('transcription-result -> parse-transcript'))
      assert.ok(lines.includes('parse-transcript -> store-transcript'))
      assert.ok(lines.includes('store-transcript -> combine'))
      assert.ok(lines.includes('parallel -> try'))
      assert.ok(lines.includes('try -> publish-toxicity-started'))
      assert.ok(lines.includes('publish-toxicity-started -> detect-toxicity'))
      assert.ok(lines.includes('detect-toxicity -> publish-toxicity-finished'))
      assert.ok(lines.includes('parallel -> summarize'))
      assert.ok(lines.includes('summarize -> combine'))
      assert.ok(!lines.includes('parallel -> parse-transcript'))
    })

    it('still draws a list built with items.map as dynamic branches', () => {
      const built = parseSource(`  await context.parallel('fan-out', event.targets.map((target: string) => context.invoke('call-' + target, target, {})))`)
      const fanOut = built.nodes.find((n) => n.kind === 'parallel')!
      assert.ok(fanOut.branches!.length > 0)
      assert.ok(fanOut.branches!.every((b) => b.dynamic))
    })

    it('reads a list that names a map call only inside a branch as static', () => {
      const built = parseSource(`  await context.parallel('two', [
    async (ctx) => {
      await ctx.step('a1', async () => event.items.map((i: number) => i))
      await ctx.step('a2', async () => 1)
    },
    async (ctx) => { await ctx.step('b1', async () => 1) },
  ])`)
      const two = built.nodes.find((n) => n.kind === 'parallel')!
      assert.deepEqual(two.branches!.map((b) => nodeLabels(b.nodes)), [['a1', 'a2'], ['b1']])
    })
  })

  // DV-32
  describe('operations with type arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'type-arguments.ts'))

    it('finds them at the top level', () => {
      const top = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end')
      assert.deepEqual(
        top.map((n) => `${n.kind} ${n.label}`),
        [
          'waitForCallback top-callback',
          'createCallback approval-callback',
          'waitForCondition poll-ready',
          'invoke call-billing',
          'runInChildContext nested',
          'parallel fan-out',
          'map each-item',
        ],
      )
      assert.equal(top.find((n) => n.kind === 'invoke')!.target, 'billing-function')
    })

    it('finds them in a child context, a parallel branch and a map item', () => {
      const nested = graph.nodes.find((n) => n.kind === 'runInChildContext')!
      assert.deepEqual(nodeLabels(nested.children!), ['inner-step'])
      const fanOut = graph.nodes.find((n) => n.kind === 'parallel')!
      assert.deepEqual(fanOut.branches!.map((b) => nodeLabels(b.nodes)), [['branch-callback', 'wait']])
      assert.equal(fanOut.branches![0].nodes[0].kind, 'waitForCallback')
      const each = graph.nodes.find((n) => n.kind === 'map')!
      assert.deepEqual(each.branches!.map((b) => nodeLabels(b.nodes)), [['per-item']])
    })

    it('chains the top-level operations in order', () => {
      const lines = edgeLines(graph)
      assert.ok(lines.includes('top-callback -> approval-callback'))
      assert.ok(lines.includes('approval-callback -> poll-ready'))
      assert.ok(lines.includes('poll-ready -> call-billing'))
      assert.ok(lines.includes('fan-out -> branch-callback'))
    })
  })

  // DV-33
  describe('unnamed operations', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'unnamed-operations.ts'))
    const top = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end')
    const unnamed = top.slice(0, 13)
    const named = top.slice(13)

    it('labels a map over a variable as map, not with the variable', () => {
      assert.equal(unnamed[0].kind, 'map')
      assert.equal(unnamed[0].label, 'map')
      assert.equal(unnamed[1].label, 'map')
      assert.equal(unnamed[0].branches![0].nodes[0].label, 'per-item')
    })

    it('labels every operation without a name with its fallback label', () => {
      assert.deepEqual(
        unnamed.map((n) => n.label),
        ['map', 'map', 'step', 'step', 'parallel', 'parallel', 'waitForCallback', 'waitForCallback',
          'waitForCondition', 'childContext', 'wait', 'createCallback', 'invoke'],
      )
    })

    it('keeps a variable or a called function when it is the name', () => {
      assert.deepEqual(
        named.map((n) => n.label),
        ['itemsName', 'itemsName', 'itemsName', 'itemsName', 'itemsName', 'itemsName', 'itemsName', 'itemsName', 'named-invoke'],
      )
    })

    it('takes the function id of an unnamed invoke as its target', () => {
      const invokes = top.filter((n) => n.kind === 'invoke')
      assert.equal(invokes[0].label, 'invoke')
      assert.equal(invokes[0].target, 'billing-function')
      assert.equal(invokes[1].label, 'named-invoke')
      assert.equal(invokes[1].target, 'billing-function')
    })

    it('takes a string literal as the name whatever follows', () => {
      const built = parseSource(`  await context.step('a', async () => 1)
  await context.map('items-map', event.items, async (ctx: any, item: any) => item)
  await context.map(\`tpl-map\`, event.items, async (ctx: any, item: any) => item)
  await context.createCallback('cb')
  await context.wait('pause', { seconds: 1 })
  await context.wait({ seconds: 1 })`)
      assert.deepEqual(
        built.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end').map((n) => n.label),
        ['a', 'items-map', 'tpl-map', 'cb', 'pause', 'wait'],
      )
    })

    it('reads a name that is an untyped expression when a function follows', () => {
      const built = parseSource(`  await context.step(event.stepName, async () => 1)
  await context.runInChildContext(event.childName, async () => 1)
  await context.map(event.mapName, event.items, async (ctx: any, item: any) => item)
  await context.map(event.items, async (ctx: any, item: any) => item)`)
      assert.deepEqual(
        built.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end').map((n) => n.label),
        ['event.stepName', 'event.childName', 'event.mapName', 'map'],
      )
    })
  })
})

describe('TypeScriptParser operations started together (DV-3)', () => {
  const parseEntry = (entry: string) => {
    const source = readFileSync(resolve(fixturesDir, 'typescript_started_together.ts'), 'utf-8')
      .replace('withDurableExecution(twoChildren)', `withDurableExecution(${entry})`)
    const dir = mkdtempSync(resolve(tmpdir(), 'dv-together-'))
    const file = resolve(dir, 'typescript_started_together.ts')
    writeFileSync(file, source)
    try {
      return parser.parseFile(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  type Graph = ReturnType<typeof parseEntry>
  const top = (graph: Graph) => graph.nodes.map((node) => node.label)
  const group = (node: WorkflowNode[]) => node.find((n) => n.startedTogether)!
  const members = (node: WorkflowNode) =>
    node.branches!.map((branch) => ({ name: branch.name, dynamic: branch.dynamic, nodes: branch.nodes.map((n) => n.label) }))
  const edgeLines = (graph: Graph) => {
    const labels = new Map<string, string>()
    const walk = (node: WorkflowNode) => {
      labels.set(node.id, node.label)
      for (const branch of node.branches ?? []) branch.nodes.forEach(walk)
      node.children?.forEach(walk)
    }
    graph.nodes.forEach(walk)
    return graph.edges.map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}${edge.label ? ` [${edge.label}]` : ''}`)
  }

  it('draws two child contexts started and then awaited one at a time as one fan-out', () => {
    const graph = parseEntry('twoChildren')
    assert.deepEqual(top(graph), ['Start', 'started together', 'ship', 'End'])
    const node = group(graph.nodes)
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.noOperation, true)
    assert.equal(node.label, 'started together')
    assert.equal(node.sourceLine, 7)
    assert.deepEqual(members(node), [
      { name: 'payment', dynamic: false, nodes: ['payment'] },
      { name: 'inventory', dynamic: false, nodes: ['inventory'] },
    ])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].kind), ['runInChildContext', 'runInChildContext'])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].children?.map((n) => n.label)), [['charge-card'], ['reserve-stock']])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> payment',
      'payment -> ship',
      'started together -> inventory',
      'inventory -> ship',
      'ship -> End',
    ])
  })

  it('draws a step, a wait and an invoke together, awaited in another order', () => {
    const graph = parseEntry('mixedKinds')
    assert.deepEqual(top(graph), ['Start', 'validate', 'started together', 'End'])
    const node = group(graph.nodes)
    assert.deepEqual(members(node), [
      { name: 'charge', dynamic: false, nodes: ['charge'] },
      { name: 'cool-down', dynamic: false, nodes: ['cool-down'] },
      { name: 'score', dynamic: false, nodes: ['score'] },
    ])
    assert.deepEqual(node.branches!.map((branch) => branch.nodes[0].kind), ['step', 'wait', 'invoke'])
    assert.equal(node.branches![2].nodes[0].target, 'arn:aws:lambda:us-east-1:123456789012:function:scorer')
    assert.deepEqual(edgeLines(graph), [
      'Start -> validate',
      'validate -> started together',
      'started together -> charge',
      'charge -> End',
      'started together -> cool-down',
      'cool-down -> End',
      'started together -> score',
      'score -> End',
    ])
  })

  it('draws one operation started early and the step before its await side by side (DV-68)', () => {
    const graph = parseEntry('startedAlone')
    assert.deepEqual(top(graph), ['Start', 'started together', 'finish', 'End'])
    const node = group(graph.nodes)
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.noOperation, true)
    assert.equal(node.label, 'started together')
    assert.deepEqual(members(node), [
      { name: 'audit', dynamic: false, nodes: ['audit'] },
      { name: 'prepare', dynamic: false, nodes: ['prepare'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> audit',
      'audit -> finish',
      'started together -> prepare',
      'prepare -> finish',
      'finish -> End',
    ])
  })

  it('lets a combinator keep the operations it waits on and draws no second group', () => {
    const graph = parseEntry('withCombinator')
    // The combinator runs while `third` runs, so the two are one group (DV-68); `first` and `second` are drawn once.
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    const node = group(graph.nodes)
    assert.deepEqual(node.branches!.map((branch) => branch.name), ['third', 'promise.all'])
    const combinator = node.branches![1].nodes[0]
    assert.equal(combinator.startedTogether, undefined)
    assert.deepEqual(combinator.branches!.map((branch) => branch.name), ['first', 'second'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> third',
      'third -> End',
      'started together -> promise.all',
      'promise.all -> first',
      'first -> End',
      'promise.all -> second',
      'second -> End',
    ])
    const only = parseEntry('combinatorOnly')
    assert.deepEqual(top(only), ['Start', 'Promise.all', 'End'])
    assert.equal(only.nodes.some((node) => node.startedTogether), false)
  })

  it('draws one start with nothing before its await as a plain node (DV-68)', () => {
    const graph = parseEntry('startThenAwait')
    assert.deepEqual(top(graph), ['Start', 'only', 'after', 'End'])
    assert.deepEqual(edgeLines(graph), ['Start -> only', 'only -> after', 'after -> End'])
  })

  it('leaves one start and work after a condition in the sequence (DV-68)', () => {
    const graph = parseEntry('workAfterCondition')
    assert.deepEqual(top(graph), ['Start', 'early', 'event.extra', 'in-if', 'late', 'End'])
    assert.equal(graph.nodes.some((node) => node.startedTogether), false)
    assert.deepEqual(edgeLines(graph), [
      'Start -> early',
      'early -> event.extra',
      'event.extra -> in-if [yes]',
      'event.extra -> late [no]',
      'in-if -> late',
      'late -> End',
    ])
  })

  it('draws the work before a condition with the start, and the condition after the group (DV-68)', () => {
    const graph = parseEntry('workBeforeCondition')
    assert.deepEqual(top(graph), ['Start', 'started together', 'event.extra', 'in-if', 'End'])
    assert.deepEqual(members(group(graph.nodes)), [
      { name: 'early', dynamic: false, nodes: ['early'] },
      { name: 'before', dynamic: false, nodes: ['before'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> early',
      'early -> event.extra',
      'started together -> before',
      'before -> event.extra',
      'event.extra -> in-if [yes]',
      'event.extra -> End [no]',
      'in-if -> End',
    ])
  })

  it('draws an operation between the starts and the awaits as one more branch of the group (DV-50)', () => {
    const graph = parseEntry('operationInBetween')
    assert.deepEqual(top(graph), ['Start', 'started together', 'End'])
    assert.deepEqual(members(group(graph.nodes)), [
      { name: 'left', dynamic: false, nodes: ['left'] },
      { name: 'right', dynamic: false, nodes: ['right'] },
      { name: 'between', dynamic: false, nodes: ['between'] },
    ])
    assert.deepEqual(edgeLines(graph), [
      'Start -> started together',
      'started together -> left',
      'left -> End',
      'started together -> right',
      'right -> End',
      'started together -> between',
      'between -> End',
    ])
  })

  it('draws a group inside a child context and inside a parallel branch', () => {
    const graph = parseEntry('insideChild')
    assert.deepEqual(top(graph), ['Start', 'outer', 'fan', 'End'])
    const outer = graph.nodes[1]
    assert.deepEqual(outer.children!.map((n) => n.label), ['started together'])
    assert.deepEqual(members(outer.children![0]), [
      { name: 'inner-a', dynamic: false, nodes: ['inner-a'] },
      { name: 'inner-b', dynamic: false, nodes: ['inner-b'] },
    ])
    const fan = graph.nodes[2]
    assert.deepEqual(fan.branches![0].nodes.map((n) => n.label), ['started together'])
    assert.deepEqual(members(fan.branches![0].nodes[0]), [
      { name: 'branch-c', dynamic: false, nodes: ['branch-c'] },
      { name: 'branch-d', dynamic: false, nodes: ['branch-d'] },
    ])
    assert.deepEqual(fan.branches![1].nodes.map((n) => n.label), ['branch-e'])
    assert.deepEqual(edgeLines(graph), [
      'Start -> outer',
      'outer -> fan',
      'fan -> started together',
      'started together -> branch-c',
      'branch-c -> End',
      'started together -> branch-d',
      'branch-d -> End',
      'fan -> branch-e',
      'branch-e -> End',
    ])
  })

  it('leaves operations never awaited, or awaited in a branch, a callback or a loop, in sequence', () => {
    const graph = parseEntry('notGrouped')
    assert.deepEqual(top(graph), ['Start', 'never-awaited', 'awaited-in-if', 'awaited-in-callback', 'awaited-in-loop', 'End'])
    assert.equal(graph.nodes.some((node) => node.startedTogether), false)
  })

  it('leaves operations started in a loop into a list, and a helper call, as they are', () => {
    const list = parseEntry('inLoopIntoList')
    assert.equal(list.nodes.some((node) => node.startedTogether), false)
    assert.deepEqual(top(list).slice(-2), ['one', 'End'])
    const helper = parseEntry('helperStart')
    assert.deepEqual(top(helper), ['Start', 'from-helper', 'direct-b', 'End'])
  })

  it('draws a group inside a loop body and inside a try block', () => {
    const loop = parseEntry('groupInLoop')
    assert.deepEqual(top(loop), ['Start', 'loop: const id of event.ids', 'started together', 'End'])
    assert.deepEqual(members(group(loop.nodes)).map((m) => m.name), ['load-a', 'load-b'])

    const tried = parseEntry('groupInTry')
    assert.deepEqual(top(tried), ['Start', 'try', 'started together', 'recover', 'End'])
    assert.equal(tried.nodes[1].bodyCount, 1)
    assert.deepEqual(edgeLines(tried), [
      'Start -> try',
      'try -> started together',
      'try -> recover [error]',
      'started together -> try-a',
      'try-a -> End',
      'started together -> try-b',
      'try-b -> End',
      'recover -> End',
    ])
  })
})

describe('TypeScriptParser a guard between operations started together (DV-3)', () => {
  it('starts a new group after a condition, since the operations after it may not run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_started_guard.ts'))
    const shape = graph.nodes.map((n) => n.startedTogether ? `together[${n.branches?.map((b) => b.nodes[0].label).join(',')}]` : `${n.kind}:${n.label}`)
    assert.deepEqual(shape.slice(1, 4), ['step:audit', shape[2], 'together[charge,reserve]'])
    assert.equal(graph.nodes[2].kind, 'condition')
  })
})

describe('TypeScriptParser a map over a function with no durable work (DV-40)', () => {
  it('draws the map with no branch, for an inline function and for a function reference', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_map_no_work.ts'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'map').map((n) => [n.label, n.branches]), [['score-inline', []], ['score-ref', []]])
  })
})

describe('TypeScriptParser a map whose item function has only a guard (DV-40)', () => {
  it('draws the map with no branch', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_map_guard.ts'))
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'map', 'end'])
    assert.deepEqual(graph.nodes[1].branches, [])
  })
})

/**
 * Parse one handler of a fixture that holds several: the last line of the fixture names the handler
 * under test, and it's replaced here. Nodes are listed as `kind: label` (a branch indented under its
 * node), and a label that repeats gets `#2`, `#3` so each edge line says which node it means.
 */
const parseHandler = (fixture: string, entry: string) => {
  const source = readFileSync(resolve(fixturesDir, `${fixture}.ts`), 'utf-8').replace(/withDurableExecution\(\w+\)\s*$/, `withDurableExecution(${entry})`)
  const dir = mkdtempSync(resolve(tmpdir(), 'dv-limits-'))
  const file = resolve(dir, `${fixture}.ts`)
  writeFileSync(file, source)
  try {
    return parser.parseFile(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const nameNodes = (graph: ReturnType<typeof parseHandler>) => {
  const seen = new Map<string, number>()
  const names = new Map<string, string>()
  const lines: string[] = []
  const walk = (node: WorkflowNode, indent: string) => {
    const count = (seen.get(node.label) ?? 0) + 1
    seen.set(node.label, count)
    const name = count > 1 ? `${node.label}#${count}` : node.label
    names.set(node.id, name)
    lines.push(`${indent}${node.kind}: ${name}`)
    for (const branch of node.branches ?? []) {
      lines.push(`${indent}  branch ${branch.name}${branch.dynamic ? ' (dynamic)' : ''}`)
      branch.nodes.forEach((child) => walk(child, `${indent}    `))
    }
    node.children?.forEach((child) => walk(child, `${indent}  `))
  }
  graph.nodes.forEach((node) => walk(node, ''))
  return { names, lines }
}
const listNodes = (graph: ReturnType<typeof parseHandler>) => nameNodes(graph).lines
const listEdges = (graph: ReturnType<typeof parseHandler>) => {
  const { names } = nameNodes(graph)
  return graph.edges.map((edge: WorkflowEdge) =>
    `${names.get(edge.from)} -> ${names.get(edge.to)}${edge.label ? ` [${edge.label}]` : ''}${edge.toError ? ' (error)' : ''}${edge.style === 'back' ? ' (back)' : ''}`)
}

describe('TypeScriptParser thrown errors inside a try block (DV-47)', () => {
  it('sends a guard that throws inside a try block to its catch', () => {
    const graph = parseHandler('typescript_throws_in_try', 'guardThrow')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: !event.id',
      'step: load',
      'step: recover',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> !event.id',
      'try -> recover [error]',
      '!event.id -> try [yes] (error)',
      '!event.id -> load [no]',
      'load -> finish',
      'recover -> finish',
      'finish -> End',
    ])
  })

  it('sends a branch that ends with throw inside a try block to its catch', () => {
    const graph = parseHandler('typescript_throws_in_try', 'branchThrow')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: charge',
      'condition: event.declined',
      'step: log-decline',
      'step: ship',
      'step: refund',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> charge',
      'try -> refund [error]',
      'charge -> event.declined',
      'event.declined -> log-decline [yes]',
      'event.declined -> ship [no]',
      'log-decline -> try (error)',
      'ship -> End',
      'refund -> End',
    ])
  })

  it('sends a rethrow from a catch to the enclosing try', () => {
    const graph = parseHandler('typescript_throws_in_try', 'rethrowToOuter')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'try: try#2',
      'step: inner',
      'step: after-inner',
      'step: outer-recover',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> try#2',
      'try -> outer-recover [error]',
      'try#2 -> inner',
      'try#2 -> try [error] (error)',
      'inner -> after-inner',
      'after-inner -> End',
      'outer-recover -> End',
    ])
  })

  it('sends a guard that throws outside any try block to End', () => {
    const graph = parseHandler('typescript_throws_in_try', 'throwOutsideTry')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: !event.id',
      'step: load',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> !event.id',
      '!event.id -> End [yes]',
      '!event.id -> load [no]',
      'load -> End',
    ])
  })
})

describe('TypeScriptParser branches that end after an if, a loop or a try (DV-48)', () => {
  it('ends a then-branch that ends with an if and a return on every path', () => {
    const graph = parseHandler('typescript_branch_ends', 'thenEndsWithIf')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.a',
      'condition: event.b',
      'step: b',
      'step: tail',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.a',
      'event.a -> event.b [yes]',
      'event.a -> tail [no]',
      'event.b -> b [yes]',
      'event.b -> End [no]',
      'b -> End',
      'tail -> End',
    ])
  })

  it('ends a then-branch that ends with a loop and a return when the loop is done', () => {
    const graph = parseHandler('typescript_branch_ends', 'thenEndsWithLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.a',
      'loop: loop: const item of event.items',
      'step: item',
      'step: tail',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.a',
      'event.a -> loop: const item of event.items [yes]',
      'event.a -> tail [no]',
      'loop: const item of event.items -> item',
      'loop: const item of event.items -> End [done]',
      'item -> loop: const item of event.items [next] (back)',
      'tail -> End',
    ])
  })

  it('jumps a loop from a branch that ends with a loop, and from a try with a catch, then continue or break', () => {
    const graph = parseHandler('typescript_branch_ends', 'loopBranchEnds')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const entry of event.entries',
      'condition: entry.nested',
      'loop: loop: const child of entry.children',
      'step: child',
      'condition: entry.guarded',
      'try: try',
      'step: guarded',
      'step: guarded-failed',
      'step: plain',
      'step: after-loop',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const entry of event.entries',
      'loop: const entry of event.entries -> entry.nested',
      'loop: const entry of event.entries -> after-loop [done]',
      'entry.nested -> loop: const child of entry.children [yes]',
      'entry.nested -> entry.guarded [no]',
      'loop: const child of entry.children -> child',
      'loop: const child of entry.children -> loop: const entry of event.entries [done] (back)',
      'child -> loop: const child of entry.children [next] (back)',
      'entry.guarded -> try [yes]',
      'entry.guarded -> plain [no]',
      'try -> guarded',
      'try -> guarded-failed [error]',
      'guarded -> after-loop [break]',
      'guarded-failed -> after-loop [break]',
      'plain -> loop: const entry of event.entries [next] (back)',
      'after-loop -> End',
    ])
  })

  it('ends a try block that ends with an if and a return, and a catch that ends with a loop and a throw', () => {
    const graph = parseHandler('typescript_branch_ends', 'tryEndsWithIf')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: first',
      'condition: event.more',
      'step: more',
      'loop: loop: const undo of event.undo',
      'step: undo',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> first',
      'try -> loop: const undo of event.undo [error]',
      'first -> event.more',
      'event.more -> more [yes]',
      'event.more -> End [no]',
      'more -> End',
      'loop: const undo of event.undo -> undo',
      'loop: const undo of event.undo -> End [done]',
      'undo -> loop: const undo of event.undo [next] (back)',
    ])
  })
})

describe('TypeScriptParser operations started together, overlapping spans and work in between (DV-50)', () => {
  it('draws operations that overlap through another member as one group (DV-50)', () => {
    const graph = parseHandler('typescript_started_together', 'overlapThroughMember')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: started together',
      '  branch a',
      '    step: a',
      '  branch b',
      '    step: b',
      '  branch c',
      '    step: c',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> started together',
      'started together -> a',
      'a -> finish',
      'started together -> b',
      'b -> finish',
      'started together -> c',
      'c -> finish',
      'finish -> End',
    ])
  })

  it('leaves operations whose spans do not overlap in sequence (DV-50)', () => {
    const graph = parseHandler('typescript_started_together', 'noOverlap')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: a',
      'step: b',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> a',
      'a -> b',
      'b -> End',
    ])
  })

  it('draws the work between the starts and the last await as one more branch (DV-50)', () => {
    const graph = parseHandler('typescript_started_together', 'workInBetween')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: started together',
      '  branch left',
      '    step: left',
      '  branch right',
      '    step: right',
      '  branch first-between',
      '    step: first-between',
      '    step: second-between',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> started together',
      'started together -> left',
      'left -> finish',
      'started together -> right',
      'right -> finish',
      'started together -> first-between',
      'first-between -> second-between',
      'second-between -> finish',
      'finish -> End',
    ])
  })

  it('ends a group at a condition between two starts and draws the condition with the work in between (DV-50)', () => {
    const graph = parseHandler('typescript_started_together', 'conditionCutsGroup')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: started together',
      '  branch a',
      '    step: a',
      '  branch b',
      '    step: b',
      '  branch extra',
      '    condition: event.extra',
      '    step: extra',
      'step: c',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> started together',
      'started together -> a',
      'a -> c',
      'started together -> b',
      'b -> c',
      'started together -> event.extra [extra]',
      'event.extra -> extra [yes]',
      'event.extra -> c [no]',
      'extra -> c',
      'c -> End',
    ])
  })
})

describe('TypeScriptParser labeled loops (DV-52)', () => {
  it('draws a labeled loop and the jumps that name it', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledInnermost')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'condition: item.skip',
      'step: work',
      'condition: item.stop',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> item.skip',
      'loop: const item of event.items -> after [done]',
      'item.skip -> loop: const item of event.items [yes] (back)',
      'item.skip -> work [no]',
      'work -> item.stop',
      'item.stop -> after [yes]',
      'item.stop -> loop: const item of event.items [no] (back)',
      'after -> End',
    ])
  })

  it('draws a labeled outer loop, and a jump to it from an inner loop (DV-52)', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledOuter')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const group of event.groups',
      'loop: loop: const item of group.items',
      'condition: item.skip',
      'step: inner',
      'step: after-inner',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> item.skip',
      'loop: const item of group.items -> after-inner [done]',
      'item.skip -> loop: const group of event.groups [yes] (back)',
      'item.skip -> inner [no]',
      'inner -> loop: const item of group.items [next] (back)',
      'after-inner -> loop: const group of event.groups [next] (back)',
      'done -> End',
    ])
  })
  it('sends a break of the outer loop out of both loops', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledBreakOuter')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const group of event.groups',
      'loop: loop: const item of group.items',
      'condition: item.stop',
      'step: inner',
      'step: after-inner',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> item.stop',
      'loop: const item of group.items -> after-inner [done]',
      'item.stop -> done [yes]',
      'item.stop -> inner [no]',
      'inner -> loop: const item of group.items [next] (back)',
      'after-inner -> loop: const group of event.groups [next] (back)',
      'done -> End',
    ])
  })

  it('sends a branch that ends with continue of the outer loop back to it', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledBranch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const group of event.groups',
      'loop: loop: const item of group.items',
      'condition: item.ok',
      'step: ok',
      'step: inner',
      'step: after-inner',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> item.ok',
      'loop: const item of group.items -> after-inner [done]',
      'item.ok -> ok [yes]',
      'item.ok -> inner [no]',
      'ok -> loop: const group of event.groups [next] (back)',
      'inner -> loop: const item of group.items [next] (back)',
      'after-inner -> loop: const group of event.groups [next] (back)',
      'done -> End',
    ])
  })

  it('sends an else that breaks the outer loop out of both loops', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledElse')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const group of event.groups',
      'loop: loop: const item of group.items',
      'condition: item.ok',
      'step: ok',
      'step: inner',
      'step: after-inner',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> item.ok',
      'loop: const item of group.items -> after-inner [done]',
      'item.ok -> ok [yes]',
      'item.ok -> done [no]',
      'ok -> inner',
      'inner -> loop: const item of group.items [next] (back)',
      'after-inner -> loop: const group of event.groups [next] (back)',
      'done -> End',
    ])
  })

  it('sends a catch that continues the outer loop back to it', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledCatch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const group of event.groups',
      'loop: loop: const item of group.items',
      'try: try',
      'step: risky',
      'step: inner',
      'step: after-inner',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> try',
      'loop: const item of group.items -> after-inner [done]',
      'try -> risky',
      'try -> loop: const group of event.groups [error] (back)',
      'risky -> inner',
      'inner -> loop: const item of group.items [next] (back)',
      'after-inner -> loop: const group of event.groups [next] (back)',
      'done -> End',
    ])
  })

  it('draws a labeled jump inside a parallel branch', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledParallelBranch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'parallel: fan-out',
      '  branch loop: const group of event.groups',
      '    loop: loop: const group of event.groups',
      '    loop: loop: const item of group.items',
      '    condition: item.stop',
      '    step: inner',
      '  branch other',
      '    step: other',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> fan-out',
      'fan-out -> loop: const group of event.groups',
      'loop: const group of event.groups -> loop: const item of group.items',
      'loop: const group of event.groups -> done [done]',
      'loop: const item of group.items -> item.stop',
      'loop: const item of group.items -> loop: const group of event.groups [done] (back)',
      'item.stop -> done [yes]',
      'item.stop -> inner [no]',
      'inner -> loop: const item of group.items [next] (back)',
      'fan-out -> other',
      'other -> done',
      'done -> End',
    ])
  })

  it('climbs two loops for a jump to the outermost', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledThreeDeep')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const a of event.as',
      'loop: loop: const b of a.bs',
      'loop: loop: const c of b.cs',
      'condition: c.skip',
      'step: deep',
      'step: mid',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const a of event.as',
      'loop: const a of event.as -> loop: const b of a.bs',
      'loop: const a of event.as -> done [done]',
      'loop: const b of a.bs -> loop: const c of b.cs',
      'loop: const b of a.bs -> loop: const a of event.as [done] (back)',
      'loop: const c of b.cs -> c.skip',
      'loop: const c of b.cs -> mid [done]',
      'c.skip -> loop: const a of event.as [yes] (back)',
      'c.skip -> deep [no]',
      'deep -> loop: const c of b.cs [next] (back)',
      'mid -> loop: const b of a.bs [next] (back)',
      'done -> End',
    ])
  })

  it('marks a jump to the outer loop inside a child context', () => {
    const graph = parseHandler('typescript_labeled_loops', 'labeledChild')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'runInChildContext: child',
      '  loop: loop: const group of event.groups',
      '  loop: loop: const item of group.items',
      '  condition: item.skip',
      '  step: inner',
      '  step: after-inner',
      'step: done',
      'end: End',
    ])
    const child = graph.nodes.find((node) => node.kind === 'runInChildContext')
    const guard = child?.children?.find((node) => node.label === 'item.skip')
    assert.equal(guard?.thenExits, true)
    assert.equal(guard?.loopJump, 'continue')
    assert.equal(guard?.jumpDepth, 1)
    assert.deepEqual(listEdges(graph), ['Start -> child', 'child -> done', 'done -> End'])
  })
})

describe('TypeScriptParser operations after &&, || and ?? (DV-53)', () => {
  it('draws an operation on the right of && as a branch', () => {
    const graph = parseHandler('typescript_short_circuit', 'andOperation')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.notify',
      'step: notify',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.notify',
      'event.notify -> notify [yes]',
      'event.notify -> after [no]',
      'notify -> after',
      'after -> End',
    ])
  })

  it('draws an operation on the right of || as a branch that runs when the left side is false', () => {
    const graph = parseHandler('typescript_short_circuit', 'orOperation')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: not (event.cached)',
      'step: load',
      'step: use',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> not (event.cached)',
      'not (event.cached) -> load [yes]',
      'not (event.cached) -> use [no]',
      'load -> use',
      'use -> End',
    ])
  })

  it('draws an operation on the right of ?? as a branch', () => {
    const graph = parseHandler('typescript_short_circuit', 'nullishOperation')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.value is null or undefined',
      'step: default',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.value is null or undefined',
      'event.value is null or undefined -> default [yes]',
      'event.value is null or undefined -> End [no]',
      'default -> End',
    ])
  })

  it('draws an operation on the left before the branch for the right', () => {
    const graph = parseHandler('typescript_short_circuit', 'operationOnBothSides')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: check',
      "condition: (await context.step('check', async () => true))",
      'step: confirm',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> check',
      "check -> (await context.step('check', async () => true))",
      "(await context.step('check', async () => true)) -> confirm [yes]",
      "(await context.step('check', async () => true)) -> End [no]",
      'confirm -> End',
    ])
  })

  it('draws an operation on the right of && in an if condition', () => {
    const graph = parseHandler('typescript_short_circuit', 'inIfCondition')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.enabled',
      'step: probe',
      "condition: event.enabled && await context.step('probe', async () => true)",
      'step: run',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.enabled',
      'event.enabled -> probe [yes]',
      "event.enabled -> event.enabled && await context.step('probe', async () => true) [no]",
      "probe -> event.enabled && await context.step('probe', async () => true)",
      "event.enabled && await context.step('probe', async () => true) -> run [yes]",
      "event.enabled && await context.step('probe', async () => true) -> End [no]",
      'run -> End',
    ])
  })
})

describe('TypeScriptParser else { continue } and else { break } (DV-54)', () => {
  it('sends the no side of else { continue } to the loop header', () => {
    const graph = parseHandler('typescript_else_jumps', 'elseContinue')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'condition: item.ok',
      'step: ok',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> item.ok',
      'loop: const item of event.items -> End [done]',
      'item.ok -> ok [yes]',
      'item.ok -> loop: const item of event.items [no] (back)',
      'ok -> after',
      'after -> loop: const item of event.items [next] (back)',
    ])
  })

  it('sends the no side of else { break } out of the loop', () => {
    const graph = parseHandler('typescript_else_jumps', 'elseBreak')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'condition: item.ok',
      'step: process',
      'step: done',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> item.ok',
      'loop: const item of event.items -> done [done]',
      'item.ok -> process [yes]',
      'item.ok -> done [no]',
      'process -> loop: const item of event.items [next] (back)',
      'done -> End',
    ])
  })

  it('draws an else if that continues as a guard', () => {
    const graph = parseHandler('typescript_else_jumps', 'elseIfContinue')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'condition: item.first',
      'step: first',
      'condition: item.skip',
      'step: other',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> item.first',
      'loop: const item of event.items -> End [done]',
      'item.first -> first [yes]',
      'item.first -> item.skip [no]',
      'first -> after',
      'item.skip -> loop: const item of event.items [yes] (back)',
      'item.skip -> other [no]',
      'other -> after',
      'after -> loop: const item of event.items [next] (back)',
    ])
  })
})

describe('TypeScriptParser switch statements (DV-55)', () => {
  it('draws each case as a condition and rejoins after the switch', () => {
    const graph = parseHandler('typescript_switch', 'plainSwitch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'card'",
      'step: charge-card',
      "condition: event.kind === 'invoice'",
      'step: send-invoice',
      'step: reject',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'card'",
      "event.kind === 'card' -> charge-card [yes]",
      "event.kind === 'card' -> event.kind === 'invoice' [no]",
      'charge-card -> finish',
      "event.kind === 'invoice' -> send-invoice [yes]",
      "event.kind === 'invoice' -> reject [no]",
      'send-invoice -> finish',
      'reject -> finish',
      'finish -> End',
    ])
  })

  it('joins cases that share a body and reads a case block', () => {
    const graph = parseHandler('typescript_switch', 'sharedCases')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a' or event.kind === 'b'",
      'step: ab',
      "condition: event.kind === 'c'",
      'step: c',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a' or event.kind === 'b'",
      "event.kind === 'a' or event.kind === 'b' -> ab [yes]",
      "event.kind === 'a' or event.kind === 'b' -> event.kind === 'c' [no]",
      'ab -> finish',
      "event.kind === 'c' -> c [yes]",
      "event.kind === 'c' -> finish [no]",
      'c -> finish',
      'finish -> End',
    ])
  })

  it('leaves the switch on break and goes back to the loop on continue', () => {
    const graph = parseHandler('typescript_switch', 'breakInLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      "condition: item.kind === 'skip'",
      "condition: item.kind === 'first'",
      'step: first',
      'step: other',
      'step: after-switch',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      "loop: const item of event.items -> item.kind === 'skip'",
      'loop: const item of event.items -> End [done]',
      "item.kind === 'skip' -> loop: const item of event.items [yes] (back)",
      "item.kind === 'skip' -> item.kind === 'first' [no]",
      "item.kind === 'first' -> first [yes]",
      "item.kind === 'first' -> other [no]",
      'first -> after-switch',
      'other -> after-switch',
      'after-switch -> loop: const item of event.items [next] (back)',
    ])
  })

  it('ends the run from a case that returns', () => {
    const graph = parseHandler('typescript_switch', 'returnInCase')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'stop'",
      'step: stop',
      'step: go',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'stop'",
      "event.kind === 'stop' -> stop [yes]",
      "event.kind === 'stop' -> go [no]",
      'stop -> End',
      'go -> finish',
      'finish -> End',
    ])
  })
  it('draws a case with no break running into the next case', () => {
    const graph = parseHandler('typescript_switch', 'fallthrough')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.level === 'gold'",
      'step: gold-perk',
      "condition: event.level === 'silver'",
      'step: silver-perk',
      'step: basic',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.level === 'gold'",
      "event.level === 'gold' -> gold-perk [yes]",
      "event.level === 'gold' -> event.level === 'silver' [no]",
      'gold-perk -> silver-perk',
      "event.level === 'silver' -> silver-perk [yes]",
      "event.level === 'silver' -> basic [no]",
      'silver-perk -> finish',
      'basic -> finish',
      'finish -> End',
    ])
  })

  it('draws a fall-through past a case with no durable work and into default', () => {
    const graph = parseHandler('typescript_switch', 'fallIntoDefault')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.level === 'a'",
      'step: a',
      'step: rest',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.level === 'a'",
      "event.level === 'a' -> a [yes]",
      "event.level === 'a' -> rest [no]",
      'a -> rest',
      'rest -> finish',
      'finish -> End',
    ])
  })

  it('draws if (x) break in a case as a jump past the switch', () => {
    const graph = parseHandler('typescript_switch', 'breakInCase')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'step: first',
      'condition: event.skipRest',
      'step: second',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> first [yes]",
      "event.kind === 'a' -> other [no]",
      'first -> event.skipRest',
      'event.skipRest -> finish [yes]',
      'event.skipRest -> second [no]',
      'second -> finish',
      'other -> finish',
      'finish -> End',
    ])
  })

  it('draws a break guard at the start of a case', () => {
    const graph = parseHandler('typescript_switch', 'guardBreakInCase')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'condition: event.skip',
      'step: work',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> event.skip [yes]",
      "event.kind === 'a' -> other [no]",
      'event.skip -> finish [yes]',
      'event.skip -> work [no]',
      'work -> finish',
      'other -> finish',
      'finish -> End',
    ])
  })

  it('ends the run from the rest of a case after a break guard', () => {
    const graph = parseHandler('typescript_switch', 'returnAfterBreakGuard')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'condition: event.skip',
      'step: work',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> event.skip [yes]",
      "event.kind === 'a' -> other [no]",
      'event.skip -> finish [yes]',
      'event.skip -> work [no]',
      'work -> End',
      'other -> finish',
      'finish -> End',
    ])
  })

  it('draws a break in an if, an else and a nested block as a jump past the switch', () => {
    const graph = parseHandler('typescript_switch', 'breakNested')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'step: first',
      'condition: event.mode === 1',
      'step: mode-one',
      'condition: event.stop',
      'step: mode-one-more',
      'step: else-work',
      'condition: event.halt',
      'step: else-more',
      'step: rest-of-a',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> first [yes]",
      "event.kind === 'a' -> other [no]",
      'first -> event.mode === 1',
      'event.mode === 1 -> mode-one [yes]',
      'event.mode === 1 -> else-work [no]',
      'mode-one -> event.stop',
      'event.stop -> finish [yes]',
      'event.stop -> mode-one-more [no]',
      'mode-one-more -> rest-of-a',
      'else-work -> event.halt',
      'event.halt -> finish [yes]',
      'event.halt -> else-more [no]',
      'else-more -> rest-of-a',
      'rest-of-a -> finish',
      'other -> finish',
      'finish -> End',
    ])
    const flags = graph.nodes.filter((node) => node.breaksSwitch).map((node) => node.label)
    assert.deepEqual(flags, ['event.stop', 'event.halt'])
    assert.deepEqual(graph.nodes.filter((node) => node.breakable).map((node) => node.label), ["event.kind === 'a'"])
  })

  it('leaves the switch from an else branch with work, inside a loop, and the loop goes on', () => {
    const graph = parseHandler('typescript_switch', 'breakInElse')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      "condition: item.kind === 'a'",
      'condition: item.ready',
      'step: go',
      'step: wait',
      'step: after-ready',
      'step: other',
      'step: record',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      "loop: const item of event.items -> item.kind === 'a'",
      'loop: const item of event.items -> End [done]',
      "item.kind === 'a' -> item.ready [yes]",
      "item.kind === 'a' -> other [no]",
      'item.ready -> go [yes]',
      'item.ready -> wait [no]',
      'go -> after-ready',
      'wait -> record [break]',
      'after-ready -> record',
      'other -> record',
      'record -> loop: const item of event.items [next] (back)',
    ])
  })

  it('keeps a break in a loop in a case as a loop break', () => {
    const graph = parseHandler('typescript_switch', 'breakLoopInCase')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'loop: loop: const item of event.items',
      'step: each',
      'condition: item.done',
      'step: after-loop',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> loop: const item of event.items [yes]",
      "event.kind === 'a' -> other [no]",
      'loop: const item of event.items -> each',
      'loop: const item of event.items -> after-loop [done]',
      'each -> item.done',
      'item.done -> after-loop [yes]',
      'item.done -> loop: const item of event.items [no] (back)',
      'after-loop -> finish',
      'other -> finish',
      'finish -> End',
    ])
    assert.equal(graph.nodes.some((node) => node.breaksSwitch || node.breakable), false)
  })

  it('finds the switch from a later case when the first case returns', () => {
    const graph = parseHandler('typescript_switch', 'breakAfterReturnCase')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'stop'",
      'step: stop',
      "condition: event.kind === 'a'",
      'step: a',
      'condition: event.skip',
      'step: a-more',
      'step: other',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'stop'",
      "event.kind === 'stop' -> stop [yes]",
      "event.kind === 'stop' -> event.kind === 'a' [no]",
      'stop -> End',
      "event.kind === 'a' -> a [yes]",
      "event.kind === 'a' -> other [no]",
      'a -> event.skip',
      'event.skip -> finish [yes]',
      'event.skip -> a-more [no]',
      'a-more -> finish',
      'other -> finish',
      'finish -> End',
    ])
    const head = graph.nodes.find((node) => node.breakable)
    assert.equal(head?.label, "event.kind === 'stop'")
    assert.equal(head?.thenSkip, 5)
  })
})

describe('TypeScriptParser branches and combinator members added to a list (DV-58)', () => {
  it('draws operations pushed in a loop as a dynamic branch of the combinator', () => {
    const graph = parseHandler('typescript_pushed_branches', 'loopIntoList')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: Promise.all',
      '  branch load-? (dynamic)',
      '    step: load-?',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> Promise.all',
      'Promise.all -> load-?',
      'load-? -> after',
      'after -> End',
    ])
  })

  it('moves operations started in a loop and pushed as variables into the combinator', () => {
    const graph = parseHandler('typescript_pushed_branches', 'startedInLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: score-all',
      '  branch score (dynamic)',
      '    step: score',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> score-all',
      'score-all -> score',
      'score -> End',
    ])
  })

  it('draws operations pushed one by one as static branches', () => {
    const graph = parseHandler('typescript_pushed_branches', 'pushedOneByOne')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: both',
      '  branch first',
      '    step: first',
      '  branch second',
      '    step: second',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> both',
      'both -> first',
      'first -> End',
      'both -> second',
      'second -> End',
    ])
  })

  it('draws branch functions pushed in a loop as a dynamic branch of parallel', () => {
    const graph = parseHandler('typescript_pushed_branches', 'parallelBranchesInLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'parallel: fan-out',
      '  branch branch-step (dynamic)',
      '    step: branch-step',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> fan-out',
      'fan-out -> branch-step',
      'branch-step -> End',
    ])
  })

  it('draws operations pushed in a forEach callback as a dynamic branch', () => {
    const graph = parseHandler('typescript_pushed_branches', 'forEachIntoList')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'promiseAll: Promise.all',
      '  branch each (dynamic)',
      '    step: each',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> Promise.all',
      'Promise.all -> each',
      'each -> End',
    ])
  })
})

describe('TypeScriptParser durable calls in if conditions (DV-59)', () => {
  it('draws the durable calls in if and else if conditions before their conditions', () => {
    const graph = parseHandler('typescript_condition_calls', 'conditionCalls')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: first-check',
      "condition: await context.step('first-check', async () => event.a)",
      'step: first-body',
      'step: second-check',
      "condition: await context.step('second-check', async () => event.b)",
      'step: second-body',
      'step: else-body',
      'step: finish',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> first-check',
      "first-check -> await context.step('first-check', async () => event.a)",
      "await context.step('first-check', async () => event.a) -> first-body [yes]",
      "await context.step('first-check', async () => event.a) -> second-check [no]",
      'first-body -> finish',
      "second-check -> await context.step('second-check', async () => event.b)",
      "await context.step('second-check', async () => event.b) -> second-body [yes]",
      "await context.step('second-check', async () => event.b) -> else-body [no]",
      'second-body -> finish',
      'else-body -> finish',
      'finish -> End',
    ])
  })

  it('draws a condition call when the body has no durable work', () => {
    const graph = parseHandler('typescript_condition_calls', 'conditionOnly')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: only-check',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> only-check',
      'only-check -> End',
    ])
  })
})

describe('TypeScriptParser a finally block after a branch that returns (DV-60)', () => {
  it('runs the finally block on the path of a catch that returns', () => {
    const graph = parseHandler('typescript_finally_return', 'catchReturns')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: work',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> work',
      'try -> cleanup [error]',
      'work -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('runs the finally block after the catch work on a path that returns', () => {
    const graph = parseHandler('typescript_finally_return', 'catchWorkThenReturns')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: work',
      'step: compensate',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> work',
      'try -> compensate [error]',
      'work -> cleanup',
      'compensate -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('runs the finally block on the path of a try block that returns', () => {
    const graph = parseHandler('typescript_finally_return', 'tryReturns')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: work',
      'step: handle',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> work',
      'try -> handle [error]',
      'work -> cleanup',
      'handle -> cleanup',
      'cleanup -> End',
    ])
  })

  it('ends a try/finally with no catch at the return, after the finally block', () => {
    const graph = parseHandler('typescript_finally_return', 'finallyOnly')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: work',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> work',
      'work -> cleanup',
      'cleanup -> End',
    ])
  })

  it('sends a throw in a try with only a finally through the finally block', () => {
    const graph = parseHandler('typescript_finally_return', 'finallyOnlyGuard')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: !event.id',
      'step: work',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> !event.id',
      '!event.id -> cleanup [yes]',
      '!event.id -> work [no]',
      'work -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('sends an early return in a try with only a finally through the finally block', () => {
    const graph = parseHandler('typescript_finally_return', 'finallyOnlyEarlyReturn')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: event.done',
      'step: work',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> event.done',
      'event.done -> cleanup [yes]',
      'event.done -> work [no]',
      'work -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('ends the run after the finally block when the block and the catch both return', () => {
    const graph = parseHandler('typescript_finally_return', 'bothReturn')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: work',
      'step: handle',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> work',
      'try -> handle [error]',
      'work -> cleanup',
      'handle -> cleanup',
      'cleanup -> End',
    ])
  })
})

describe('TypeScriptParser loop bodies without braces and forEach callbacks (DV-62)', () => {
  it('draws loops whose bodies have no braces', () => {
    const graph = parseHandler('typescript_loop_bodies', 'bracelessBodies')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'step: each-item',
      'loop: loop: event.more',
      'step: while-step',
      'loop: loop: const item of event.items#2',
      'condition: item.ready',
      'step: ready-item',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> each-item',
      'loop: const item of event.items -> loop: event.more [done]',
      'each-item -> loop: const item of event.items [next] (back)',
      'loop: event.more -> while-step',
      'loop: event.more -> loop: const item of event.items#2 [done]',
      'while-step -> loop: event.more [next] (back)',
      'loop: const item of event.items#2 -> item.ready',
      'loop: const item of event.items#2 -> End [done]',
      'item.ready -> ready-item [yes]',
      'item.ready -> loop: const item of event.items#2 [no] (back)',
      'ready-item -> loop: const item of event.items#2 [next] (back)',
    ])
  })

  it('draws a forEach callback as a loop, with return as continue', () => {
    const graph = parseHandler('typescript_loop_bodies', 'forEachCallback')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: item of event.items',
      'condition: item.skip',
      'step: process',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: item of event.items',
      'loop: item of event.items -> item.skip',
      'loop: item of event.items -> after [done]',
      'item.skip -> loop: item of event.items [yes] (back)',
      'item.skip -> process [no]',
      'process -> loop: item of event.items [next] (back)',
      'after -> End',
    ])
  })

  it('draws a forEach callback with an expression body as a loop', () => {
    const graph = parseHandler('typescript_loop_bodies', 'forEachExpression')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "loop: loop: name of ['a', 'b'] x2",
      'step: literal',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> loop: name of ['a', 'b'] x2",
      "loop: name of ['a', 'b'] x2 -> literal",
      "loop: name of ['a', 'b'] x2 -> End [done]",
      "literal -> loop: name of ['a', 'b'] x2 [next] (back)",
    ])
  })

  it('leaves a forEach callback with no durable work out', () => {
    const graph = parseHandler('typescript_loop_bodies', 'forEachWithoutWork')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: only',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> only',
      'only -> End',
    ])
  })
})

describe('TypeScriptParser an else that throws, and rejoins past a returning clause (DV-47)', () => {
  it('sends an else that throws inside a try to its catch', () => {
    const graph = parseHandler('typescript_else_throws', 'elseThrowsInTry')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: event.ok',
      'step: work',
      'step: more',
      'step: recover',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> event.ok',
      'try -> recover [error]',
      'event.ok -> work [yes]',
      'event.ok -> try [no] (error)',
      'work -> more',
      'more -> after',
      'recover -> after',
      'after -> End',
    ])
  })

  it('sends an else that throws outside a try to End', () => {
    const graph = parseHandler('typescript_else_throws', 'elseThrowsOutsideTry')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.ok',
      'step: work',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.ok',
      'event.ok -> work [yes]',
      'event.ok -> End [no]',
      'work -> after',
      'after -> End',
    ])
  })

  it('rejoins a clause past a later else if that returns', () => {
    const graph = parseHandler('typescript_else_throws', 'chainRejoin')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.a',
      'step: x',
      'condition: event.b',
      'step: y',
      'step: tail',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.a',
      'event.a -> x [yes]',
      'event.a -> event.b [no]',
      'x -> tail',
      'event.b -> y [yes]',
      'event.b -> tail [no]',
      'y -> End',
      'tail -> End',
    ])
  })

  it('rejoins a case past a later case that returns', () => {
    const graph = parseHandler('typescript_else_throws', 'switchRejoin')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'step: x',
      "condition: event.kind === 'b'",
      'step: y',
      'step: tail',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> x [yes]",
      "event.kind === 'a' -> event.kind === 'b' [no]",
      'x -> tail',
      "event.kind === 'b' -> y [yes]",
      "event.kind === 'b' -> tail [no]",
      'y -> End',
      'tail -> End',
    ])
  })
})

describe('TypeScriptParser labeled switch and block (DV-52)', () => {
  it('reads break label in a case as leaving the labeled switch', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledSwitch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.kind === \'a\'',
      'step: prepare-a',
      'condition: event.skip',
      'step: finish-a',
      'condition: event.kind === \'b\'',
      'step: run-b',
      'step: run-default',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.kind === \'a\'',
      'event.kind === \'a\' -> prepare-a [yes]',
      'event.kind === \'a\' -> event.kind === \'b\' [no]',
      'prepare-a -> event.skip',
      'event.skip -> after [yes]',
      'event.skip -> finish-a [no]',
      'finish-a -> after',
      'event.kind === \'b\' -> run-b [yes]',
      'event.kind === \'b\' -> run-default [no]',
      'run-b -> after',
      'run-default -> after',
      'after -> End',
    ])
  })

  it('reads a break guard in a labeled block', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlock')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: first',
      'condition: !event.skip',
      'step: inside',
      'step: inside-too',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> first',
      'first -> !event.skip',
      '!event.skip -> inside [yes]',
      '!event.skip -> after [no]',
      'inside -> inside-too',
      'inside-too -> after',
      'after -> End',
    ])
  })

  it('reads a branch with work that ends with break label', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlockBranch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.ready',
      'step: ready',
      'step: not-ready',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.ready',
      'event.ready -> ready [yes]',
      'event.ready -> not-ready [no]',
      'ready -> after',
      'not-ready -> after',
      'after -> End',
    ])
  })

  it('reads a labeled block inside a loop body', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlockInLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'condition: !item.skip',
      'step: work',
      'step: record',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> !item.skip',
      'loop: const item of event.items -> End [done]',
      '!item.skip -> work [yes]',
      '!item.skip -> record [no]',
      'work -> record',
      'record -> loop: const item of event.items [next] (back)',
    ])
  })

  it('leaves the switch from a branch with work that ends with a plain break', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'switchBranchBreak')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.kind === \'a\'',
      'condition: event.retry',
      'step: retry-a',
      'step: run-a',
      'step: run-default',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.kind === \'a\'',
      'event.kind === \'a\' -> event.retry [yes]',
      'event.kind === \'a\' -> run-default [no]',
      'event.retry -> retry-a [yes]',
      'event.retry -> run-a [no]',
      'retry-a -> after [break]',
      'run-a -> after',
      'run-default -> after',
      'after -> End',
    ])
  })

  it('draws break label from a loop and an else in a labeled switch', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledSwitchDeep')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      "condition: event.kind === 'a'",
      'loop: loop: const item of event.items',
      'step: each',
      'condition: item.fatal',
      'step: after-loop',
      "condition: event.kind === 'b'",
      'condition: event.ready',
      'step: ready',
      'step: not-ready',
      'condition: event.giveUp',
      'step: retry',
      'step: after-b',
      'step: other',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      "Start -> event.kind === 'a'",
      "event.kind === 'a' -> loop: const item of event.items [yes]",
      "event.kind === 'a' -> event.kind === 'b' [no]",
      'loop: const item of event.items -> each',
      'loop: const item of event.items -> after-loop [done]',
      'each -> item.fatal',
      'item.fatal -> after [yes]',
      'item.fatal -> loop: const item of event.items [no] (back)',
      'after-loop -> after',
      "event.kind === 'b' -> event.ready [yes]",
      "event.kind === 'b' -> other [no]",
      'event.ready -> ready [yes]',
      'event.ready -> not-ready [no]',
      'ready -> after-b',
      'not-ready -> event.giveUp',
      'event.giveUp -> after [yes]',
      'event.giveUp -> retry [no]',
      'retry -> after-b',
      'after-b -> after',
      'other -> after',
      'after -> End',
    ])
  })

  it('draws break label from a loop in a labeled block, and leaves the loop too', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlockLoop')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'step: each',
      'condition: item.fatal',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> each',
      'loop: const item of event.items -> after [done]',
      'each -> item.fatal',
      'item.fatal -> after [yes]',
      'item.fatal -> loop: const item of event.items [no] (back)',
      'after -> End',
    ])
    assert.equal(graph.nodes.find((node) => node.kind === 'loop')?.breakable, true)
  })

  it('draws break label from an else in a labeled block that is one if', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlockElse')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: event.ready',
      'step: ready',
      'step: prepare',
      'condition: event.skip',
      'step: finish-prepare',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> event.ready',
      'event.ready -> ready [yes]',
      'event.ready -> prepare [no]',
      'ready -> after',
      'prepare -> event.skip',
      'event.skip -> after [yes]',
      'event.skip -> finish-prepare [no]',
      'finish-prepare -> after',
      'after -> End',
    ])
  })

  it('reads a labeled block of several units with a loop in it, and draws no jump for the break in the loop', () => {
    const graph = parseHandler('typescript_labeled_blocks', 'labeledBlockSeveral')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'loop: loop: const item of event.items',
      'step: each',
      'step: more',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> loop: const item of event.items',
      'loop: const item of event.items -> each',
      'loop: const item of event.items -> more [done]',
      'each -> loop: const item of event.items [next] (back)',
      'more -> after',
      'after -> End',
    ])
    assert.equal(graph.nodes.some((node) => node.breaksSwitch || node.breakable), false)
  })
})


describe('TypeScriptParser finally drawn once and finally that ends the run (DV-60)', () => {
  it('draws the finally once when the catch returns and the try carries on', () => {
    const graph = parseHandler('typescript_finally_once', 'catchReturnsTryCarriesOn')
    const tryNode = graph.nodes.find((node) => node.kind === 'try')
    assert.equal(tryNode?.finallyCount, 1)
    assert.equal(tryNode?.bodyCount, 2)
    assert.deepEqual(tryNode?.catches, [])
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: on error',
      'step: report',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> on error',
      'on error -> report [yes]',
      'on error -> cleanup [no]',
      'report -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('draws the finally once when the try returns and the catch carries on', () => {
    const graph = parseHandler('typescript_finally_once', 'tryReturnsCatchCarriesOn')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: on error',
      'step: report',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> on error',
      'on error -> report [yes]',
      'on error -> cleanup [no]',
      'report -> cleanup',
      'cleanup -> after',
      'after -> End',
      'cleanup -> End',
    ])
  })

  it('ends the run after the one finally when the try and the catch return', () => {
    const graph = parseHandler('typescript_finally_once', 'bothReturn')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: on error',
      'step: report',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> on error',
      'on error -> report [yes]',
      'on error -> cleanup [no]',
      'report -> cleanup',
      'cleanup -> End',
    ])
  })

  it('keeps flat nodes when no path leaves', () => {
    const graph = parseHandler('typescript_finally_once', 'neitherEnds')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'condition: on error',
      'step: report',
      'step: cleanup',
      'step: after',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> on error',
      'on error -> report [yes]',
      'on error -> cleanup [no]',
      'report -> cleanup',
      'cleanup -> after',
      'after -> End',
    ])
  })

  it('ends the run after a finally that returns, on every path', () => {
    const graph = parseHandler('typescript_finally_once', 'finallyReturns')
    assert.equal(graph.nodes.find((node) => node.label === 'cleanup')?.exits, true)
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'step: work',
      'step: handle',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> work',
      'try -> handle [error]',
      'work -> cleanup',
      'handle -> cleanup',
      'cleanup -> End',
    ])
  })

  it('ends the run after a finally that throws', () => {
    const graph = parseHandler('typescript_finally_once', 'finallyThrows')
    const cleanup = graph.nodes.find((node) => node.label === 'cleanup')
    assert.equal(cleanup?.exits, true)
    assert.equal(cleanup?.throws, true)
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'step: work',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> work',
      'work -> cleanup',
      'cleanup -> End',
    ])
  })

  it('ends the run after a finally that returns, with an early return in the block', () => {
    const graph = parseHandler('typescript_finally_once', 'finallyReturnsNoCatch')
    assert.deepEqual(listNodes(graph), [
      'start: Start',
      'try: try',
      'condition: event.stop',
      'step: work',
      'step: cleanup',
      'end: End',
    ])
    assert.deepEqual(listEdges(graph), [
      'Start -> try',
      'try -> event.stop',
      'event.stop -> cleanup [yes]',
      'event.stop -> work [no]',
      'work -> cleanup',
      'cleanup -> End',
    ])
  })
})


describe('map branch name and completion text (DV-73, DV-74)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'map_branch_names.ts'))
  const maps = graph.nodes.filter((node) => node.kind === 'map')

  it('names the branch of a map after its first operation, inline or in a named function', () => {
    assert.deepEqual(maps.map((map) => map.branches?.map((branch) => [branch.name, branch.dynamic])), [
      [['reserve-inline', true]],
      [['reserve-named', true]],
      [['counted', true]],
    ])
  })

  it('writes a threshold completion config like the other parsers', () => {
    assert.equal(maps[2].completionConfig, 'minSuccessful:1 toleratedFailures:2 toleratedPct:10%')
  })
})

describe('TypeScriptParser the retry strategy of a step (DV-71)', () => {
  it('reads an inline function as custom, a named strategy by its name, and no option as none', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'typescript_step_retry_strategy.ts'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.retryStrategy]),
      [
        ['inline', 'custom'],
        ['inline-async', 'custom'],
        ['inline-function', 'custom'],
        ['by-name', 'named'],
        ['none', undefined],
      ],
    )
  })
})
