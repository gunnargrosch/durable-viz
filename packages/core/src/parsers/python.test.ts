import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseFile } from '../parser.js'
import { PythonParser } from './python.js'
import { isUnnamed } from '../otel.js'
import { buildEdges, type WorkflowEdge, type WorkflowNode } from '../graph.js'

const parser = new PythonParser()
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('PythonParser', () => {
  it('parses the order processor example', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    assert.equal(graph.name, 'order_processor_old')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('createCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names from name= arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    const stepLabels = graph.nodes
      .filter((n) => n.kind === 'step')
      .map((n) => n.label)

    assert.ok(stepLabels.includes('validate_order'))
    assert.ok(stepLabels.includes('process_payment'))
    assert.ok(stepLabels.includes('send_confirmation'))
  })

  it('takes name= from the step call, not from a call inside its lambda', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_nested_name_kwarg.py'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(steps.map((n) => n.label).slice(0, 2), ['outer', 'step'])
  })

  it('keeps the leading literal of a name= that is an expression, and reads a quote inside a literal', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_nested_name_kwarg.py'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.slice(2).map((n) => n.label),
      ['a-', 'x', 'lit', 'item-?', 'it\\"s'],
    )
  })

  it('follows helper functions with DurableContext', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke, 'Should find invoke from fulfill_order helper')
    // The invoke label comes from function_name= or name= argument
    assert.ok(invoke.label.length > 0)
  })

  it('detects condition with create_callback', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)

    const callback = graph.nodes.find((n) => n.kind === 'createCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager_approval')
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    const nodesWithLines = graph.nodes.filter((n) => n.sourceLine != null)
    assert.ok(nodesWithLines.length >= 4, `Expected at least 4 nodes with source lines, got ${nodesWithLines.length}`)

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')

    // Python has no closing brace, so End must land on the last statement,
    // not on a trailing blank line after it.
    assert.equal(end!.sourceLine, 83, 'End should land on the last statement')
    const lines = readFileSync(resolve(fixturesDir, 'order_processor_old.py'), 'utf-8').split('\n')
    assert.notEqual(lines[end!.sourceLine! - 1].trim(), '')
  })

  it('parses the functional durable_execution(handler) entry point', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_functional_entry.py'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.equal(step?.label, 'functional-step')
  })

  it('ignores @durable_execution in a comment above a functional entry point', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_functional_entry_comment.py'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(steps.map((n) => n.label), ['functional-step'])
  })

  it('attaches operations inside child contexts and retry blocks', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_nested.py'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['child-step'])

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry)
    assert.deepEqual(retry.children?.map((n) => n.label), ['retry-step'])

    const topLevelSteps = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(!topLevelSteps.includes('child-step'))
    assert.ok(!topLevelSteps.includes('retry-step'))
  })

  it('parses microvm and microvm_session calls with session jobs', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'microvm.py'))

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

  it('generates valid edges', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_old.py'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('throws for non-durable files', () => {
    assert.throws(
      () => parser.parseFile(resolve(fixturesDir, 'JavaOrderProcessorOld.java')),
      /No @durable_execution/
    )
  })

  it('detects with_retry', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const withRetry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(withRetry, 'Should detect with_retry')
    assert.equal(withRetry.label, 'retry-fulfillment')
  })

  it('extracts step_semantics from StepConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate_order')
    assert.ok(step, 'Should find validate_order step')
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
  })

  it('extracts a custom sub_type from StepConfig', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'validate_order')
    assert.equal(step?.subType, 'OrderValidation')
  })

  it('extracts nesting_type from parallel config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.nestingType, 'FLAT')
  })

  it('extracts completion_config from parallel config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel, 'Should find parallel node')
    assert.equal(parallel.completionConfig, 'first successful')
  })

  it('extracts tenant_id from invoke config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke, 'Should find invoke node')
    assert.equal(invoke.tenantId, 'tenant-abc-123')
  })

  it('extracts nesting_type from map config', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map, 'Should find map node')
    assert.equal(map.nestingType, 'FLAT')
    assert.equal(map.completionConfig, 'all completed')
  })

  it('extracts step name from function reference (no name=)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.py'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('do_work'), 'Should extract function name do_work')
  })

  it('prefers explicit name= over function reference', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.py'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('explicit-name'), 'Should use explicit-name when name= is a string')
  })

  it('reads a variable name= from a string constant in the function (DV-34)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'dynamic-names.py'))
    const labels = graph.nodes.map((n) => n.label)
    // comp_name = "runtime-name"; context.step(do_work(...), name=comp_name)
    assert.deepEqual(labels, ['Start', 'do_work', 'explicit-name', 'runtime-name', 'End'])
  })

  it('extracts step names from multi-line calls', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'multiline-names.py'))
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(labels.includes('validate_order'), 'Should extract name from multi-line call')
    assert.ok(labels.includes('process_payment'), 'Should extract name from multi-line call')
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'loops.py'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for for, while and async for loops', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), [
        'order in event["orders"]',
        'attempt in range(3)',
        'not is_done()',
        'item in stream(event)',
      ])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('ignored')))
    })

    it('should include a nested condition, its branch and the step after it in the body count', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order["vip"]', 'vip-perk', 'charge'])
    })

    it('should detect range counts and ignore a trailing comment on the header', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[1].label, 'loop: attempt in range(3) x3')
      assert.equal(loops[0].iterations, undefined)
    })

    it('should report source lines, including after a blank line at the start of a block', () => {
      const lines = Object.fromEntries(graph.nodes.map((n) => [n.label, n.sourceLine]))

      assert.equal(loops[0].sourceLine, 7)
      assert.equal(lines['validate'], 8)
      assert.equal(lines['vip-perk'], 10)
      assert.equal(lines['charge'], 11)
      assert.equal(lines['poll'], 18)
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
function edgeLines(graph: ReturnType<PythonParser['parseFile']>): string[] {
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

describe('PythonParser parallel and map branches', () => {
  const decorated = parser.parseFile(resolve(fixturesDir, 'python_decorated_branches.py'))
  const decoratedSource = readFileSync(resolve(fixturesDir, 'python_decorated_branches.py'), 'utf-8').split('\n')

  it('builds parallel branches from decorated branch functions', () => {
    const parallel = decorated.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel?.branches)
    assert.deepEqual(parallel.branches.map((b) => b.name), ['check-stock', 'check-fraud'])
    assert.deepEqual(parallel.branches[0].nodes.map((n) => n.label), ['check-stock-step'])
    assert.deepEqual(parallel.branches[1].nodes.map((n) => n.label), ['load-profile', 'score-fraud'])
  })

  it('does not repeat branch steps at the top level', () => {
    const top = decorated.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['load-order', 'finish'])
  })

  it('chains the steps inside a branch and joins every branch at the next step', () => {
    const edges = edgeLines(decorated)
    assert.ok(edges.includes('load-profile -> score-fraud'))
    assert.ok(edges.includes('check-stock-step -> finish'))
    assert.ok(edges.includes('score-fraud -> finish'))
  })

  it('gives branch nodes the line of their durable call', () => {
    const parallel = decorated.nodes.find((n) => n.kind === 'parallel')
    for (const branch of parallel?.branches ?? []) {
      for (const node of branch.nodes) {
        assert.ok(node.sourceLine, `${node.label} should have a source line`)
        assert.ok(decoratedSource[(node.sourceLine ?? 1) - 1].includes('ctx.step('), node.label)
      }
    }
  })

  it('resolves a map branch through a factory and ignores brackets in comments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_map_factory.py'))
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map?.branches)
    assert.equal(map.label, 'enrich-items')
    assert.equal(map.branches.length, 1)
    assert.equal(map.branches[0].dynamic, true)
    assert.deepEqual(map.branches[0].nodes.map((n) => n.label), ['enrich-?'])
    assert.ok(!graph.nodes.some((n) => n.label === 'BatchItem'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['plan', 'write'])
  })

  it('reads ParallelBranch lambdas as branches with their own steps', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.equal(parallel?.label, 'prepare-order')
    assert.deepEqual(parallel?.branches?.map((b) => b.name), ['reserve-inventory', 'process-payment'])
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes[0].label), ['reserve-inventory', 'process-payment'])
  })
})

describe('PythonParser if/elif/else and try/except', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_elif_try.py'))
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, ['order["vip"]', 'order["total"] > 100'])
  })

  it('sends an except block that returns to End', () => {
    assert.ok(edges.includes('try -> refund [PaymentError]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('charge -> order["vip"]'))
  })

  it('lets each if/elif body skip the later branches and rejoin at the next step', () => {
    assert.ok(edges.includes('order["vip"] -> vip-perk [yes]'))
    assert.ok(edges.includes('vip-perk -> finish'))
    assert.ok(edges.includes('order["vip"] -> order["total"] > 100 [no]'))
    assert.ok(edges.includes('order["total"] > 100 -> discount [yes]'))
    assert.ok(edges.includes('order["total"] > 100 -> standard [no]'))
    assert.ok(edges.includes('standard -> finish'))
  })

  it('rejoins after a nested except chain that ends an elif body', () => {
    assert.ok(edges.includes('discount -> try'))
    assert.ok(edges.includes('try -> notify'))
    assert.ok(edges.includes('try -> log-failure [NotifyError]'))
    assert.ok(edges.includes('try -> log-other [QueueError, TimeoutError]'))
    assert.ok(edges.includes('notify -> finish'))
    assert.ok(edges.includes('log-failure -> finish'))
    assert.ok(edges.includes('log-other -> finish'))
    assert.ok(!edges.includes('log-failure -> standard'))
  })

  it('keeps every node reachable', () => {
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
  })
})

describe('PythonParser source lines for End', () => {
  it('points End at the start of the final return statement', () => {
    const file = resolve(fixturesDir, 'python_elif_try.py')
    const lines = readFileSync(file, 'utf-8').split('\n')
    const end = parser.parseFile(file).nodes.find((n) => n.kind === 'end')
    assert.ok(lines[(end?.sourceLine ?? 1) - 1].includes('return context.step(finish'))
  })

  it('does not point End at a closing parenthesis', () => {
    const file = resolve(fixturesDir, 'python_decorated_branches.py')
    const lines = readFileSync(file, 'utf-8').split('\n')
    const end = parser.parseFile(file).nodes.find((n) => n.kind === 'end')
    assert.ok(!lines[(end?.sourceLine ?? 1) - 1].trim().startsWith(')'))
  })
})

describe('PythonParser: lambda arguments and invoke labels', () => {
  const graph = parseFile(resolve(fixturesDir, 'python_map_lambda_invoke.py'))
  const byLabel = (label: string) => graph.nodes.find((node) => node.label === label)

  it('should keep a lambda with several parameters as one map callback', () => {
    const map = byLabel('batch-process')
    assert.equal(map?.branches?.length, 1)
    assert.equal(map?.branches?.[0].nodes[0].label, 'process-?')
    assert.equal(map?.branches?.[0].nodes[0].sourceLine, 9)
    assert.equal(byLabel('ship-all')?.branches?.[0].nodes[0].label, 'ship-?')
  })

  it('should label an invoke with its operation name and keep the function as target', () => {
    const invoke = byLabel('invoke_fulfillment')
    assert.equal(invoke?.kind, 'invoke')
    assert.equal(invoke?.target, 'fulfillment-service')
    assert.equal(invoke?.tenantId, 'tenant-1')
  })

  it('should fall back to the function name for an invoke without a name', () => {
    const invoke = byLabel('audit-fn')
    assert.equal(invoke?.kind, 'invoke')
    assert.equal(invoke?.target, 'audit-fn')
  })
})

describe('step semantics names', () => {
  it('shows old and new SDK names the same way and hides the default', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_step_semantics.py'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics]),
      [['most-old', 'AtMostOncePerRetry'], ['most-new', 'AtMostOncePerRetry'], ['async', 'AtLeastOnceAsync'], ['least', undefined]],
    )
  })
})

describe('PythonParser extensions', () => {
  it('parses agentcore and agentcore_session calls with session jobs', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'agentcore.py'))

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
    const graph = parser.parseFile(resolve(fixturesDir, 'ai.py'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(steps.map((n) => [n.label, n.subType]), [
      ['decider.classify', 'DeciderClassify'],
      ['wants-human', 'DeciderCheck'],
      ['llm.ask', 'LlmAsk'],
    ])
  })

  it('ignores decider-like calls that do not take the durable context', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_ai_other_calls.py'))

    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['llm.ask'])
  })
})

describe('PythonParser extension imports and nesting', () => {
  const labels = (file: string) => {
    const graph = parser.parseFile(resolve(fixturesDir, file))
    return graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end').map((n) => `${n.kind}:${n.label}`)
  }

  it('finds decider, llm and agentcore through aliases, module imports and helpers', () => {
    assert.deepEqual(labels('python_ai_imports.py'), [
      'step:multiline-name',
      'step:decider.score',
      'step:llm.ask',
      'step:llm.ask',
      'agentcore:ac-attr',
      'agentcore:ac2-attr',
      'step:decider.check',
      'step:decider.label',
    ])
  })

  it('reads name= only from the call itself, and finds calls in lambdas, loops and session handlers', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_ai_nested.py'))
    const top = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end')
    assert.deepEqual(top.slice(0, 2).map((n) => n.label), ['outer', 'decider.check'])
    const child = top.find((n) => n.kind === 'runInChildContext')
    assert.deepEqual(child?.children?.map((n) => n.label), ['decider.check'])
    const session = top.find((n) => n.kind === 'agentcore')
    assert.deepEqual(session?.children?.map((n) => n.label), ['session-ask', 'job-in-helper'])
  })
})

describe('PythonParser handler defaults', () => {
  const stepsOf = (file: string) =>
    parser.parseFile(resolve(fixturesDir, file)).nodes.filter((n) => n.kind === 'step' || n.kind === 'runInChildContext')

  it('applies default_step_semantics and default_retry_strategy to steps that set nothing', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_handler_defaults.py'))
    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['inherits', 'AtLeastOnceAsync', 'RetryPresets.none'],
        ['own-semantics', 'AtMostOncePerRetry', 'RetryPresets.none'],
        ['explicit-default', undefined, 'RetryPresets.none'],
      ],
    )
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.deepEqual(child?.children?.map((n) => [n.label, n.stepSemantics]), [['in-child', 'AtLeastOnceAsync']])
    assert.ok(!JSON.stringify(graph).includes('semanticsExplicit'))
  })

  it('reads the defaults from the durable_execution(fn, ...) call form', () => {
    assert.deepEqual(
      stepsOf('python_handler_defaults_functional.py').map((n) => [n.label, n.stepSemantics]),
      [['first', 'AtMostOncePerRetry']],
    )
  })

  it('sets no default when the handler passes none', () => {
    assert.deepEqual(stepsOf('python_step_config_bleed.py').map((n) => [n.stepSemantics, n.retryStrategy]), [
      [undefined, undefined],
      ['AtMostOncePerRetry', undefined],
    ])
  })
})

describe('PythonParser config lookahead', () => {
  it('does not read the options of a later step into an unconfigured step', () => {
    const steps = parser.parseFile(resolve(fixturesDir, 'python_step_config_bleed.py')).nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(steps.map((n) => [n.label, n.stepSemantics]), [
      ['plain', undefined],
      ['at-most-once', 'AtMostOncePerRetry'],
    ])
  })
})

describe('PythonParser CompletionConfig constructor', () => {
  it('formats thresholds like the Rust parser and keeps factory names', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_completion_config.py'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'map' || n.kind === 'parallel').map((n) => [n.label, n.completionConfig]), [
      ['thresholds', 'minSuccessful:3 toleratedFailures:2 toleratedPct:10%'],
      ['one', 'minSuccessful:1'],
      ['factory', 'first successful'],
    ])
  })
})

describe('PythonParser pauses', () => {
  it('marks steps and callbacks with on_pause or a pausing retry strategy', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_pauses.py'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step' || n.kind === 'waitForCallback').map((n) => [n.label, n.pauses]),
      [
        ['hook', true],
        ['every', true],
        ['custom', true],
        ['plain', undefined],
        ['none', undefined],
        ['approval', true],
      ],
    )
  })
})

describe('PythonParser handler defaults and unreadable options', () => {
  it('keeps a default off steps that set their own retry or take a config it cannot read', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_handler_defaults_opaque.py'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.stepSemantics, n.retryStrategy]),
      [
        ['inherits', 'AtMostOncePerRetry', 'RetryPresets.none'],
        ['own-retry', 'AtMostOncePerRetry', 'RetryPresets.default'],
        ['config-variable', undefined, undefined],
      ],
    )
    assert.ok(!JSON.stringify(graph).includes('Explicit'))
  })
})

describe('PythonParser options of nested calls', () => {
  it('does not give an outer parallel the options of a parallel inside its branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_nested_config.py'))
    const outer = graph.nodes.find((n) => n.label === 'outer')
    assert.equal(outer?.nestingType, undefined)
    assert.equal(outer?.completionConfig, 'first successful')
  })
})

const publishedDir = resolve(fixturesDir, 'published')
const fromPatterns = (path: string) => resolve(publishedDir, 'serverless-patterns', path)
const fromSamples = (path: string) => resolve(publishedDir, 'sample-lambda-durable-functions', path)
const fromAiWorkflows = (path: string) => resolve(publishedDir, 'sample-ai-workflows-in-aws-lambda-durable-functions', path)

/** Edges as `from -> to [label]`, with `(back)` on edges that return to a loop. Node labels must be unique. */
function flowEdges(graph: ReturnType<PythonParser['parseFile']>): string[] {
  const labels = new Map<string, string>()
  const visit = (nodes: typeof graph.nodes) => {
    for (const node of nodes) {
      labels.set(node.id, node.label)
      visit(node.children ?? [])
      for (const branch of node.branches ?? []) visit(branch.nodes)
    }
  }
  visit(graph.nodes)
  return graph.edges.map((edge) => {
    const label = edge.label ? ` [${edge.label}]` : ''
    return `${labels.get(edge.from)} -> ${labels.get(edge.to)}${label}${edge.style === 'back' ? ' (back)' : ''}`
  })
}

const operationLabels = (graph: ReturnType<PythonParser['parseFile']>) =>
  graph.nodes.filter((n) => !['start', 'end', 'condition', 'loop', 'try'].includes(n.kind)).map((n) => n.label)

describe('PythonParser decorators around @durable_execution (DV-19)', () => {
  it('finds a handler with decorators above and below it, with multi-line arguments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_decorators.py'))
    assert.deepEqual(operationLabels(graph), ['first', 'second'])
  })

  it('reads handler defaults through a decorator and an async def', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_decorators_args.py'))
    assert.deepEqual(operationLabels(graph), ['only'])
    assert.equal(graph.nodes.find((n) => n.label === 'only')?.stepSemantics, 'AtMostOncePerRetry')
  })

  it('draws the payment processor with @metrics.log_metrics below the decorator', () => {
    const graph = parser.parseFile(fromSamples('Industry Solutions/Financial Services (FSI)/PaymentProcessing/payment_processor.py'))
    assert.deepEqual(operationLabels(graph), ['validate-payment', 'stripe-payment-result', 'create-payment-intent'])
    assert.deepEqual(graph.nodes.map((n) => n.kind === 'condition' ? n.label : undefined).filter(Boolean), [
      'not (is_timeout_sim)',
      'intent.get("declined")',
      'on CallbackError',
      'event_type == "payment_intent.succeeded"',
    ])
  })
})

describe('PythonParser multi-line strings and comments (DV-20, DV-25, DV-28)', () => {
  it('keeps the body past triple-quoted strings that start lines in column 0', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_multiline_strings.py'))
    assert.deepEqual(operationLabels(graph), ['before', 'wait-for-approval', 'after'])
  })

  it('ignores durable calls in docstrings, raw strings and comments', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_multiline_strings.py'))
    assert.ok(!graph.nodes.some((n) => n.kind === 'invoke' || n.kind === 'wait'))
  })

  it('draws the callback and process-decision after the SNS message of the human approval sample', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-human-approval/python/sam/src/lambda_function.py'))
    assert.deepEqual(operationLabels(graph), ['validate-request', 'wait-for-approval', 'process-decision'])
    assert.ok(flowEdges(graph).includes('wait-for-approval -> process-decision'))
  })

  it('draws no phantom invoke from the docstring of the saga workflow', () => {
    const graph = parser.parseFile(fromPatterns('saga-pattern-lambda-durable-functions/python/cdk/saga-pattern-cdk/lambda/saga-workflow/index.py'))
    assert.ok(!graph.nodes.some((n) => n.label === 'invoke'))
    assert.equal(operationLabels(graph)[0], 'generate-ids')
  })

  it('draws no phantom step from the docstring of the hitl workflow', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-hitl/python/sam/src/workflow/app.py'))
    assert.deepEqual(operationLabels(graph), ['approval_callback'])
  })

  it('draws the judge step after the map in llm_as_judge, past a nested def with a column-0 string', () => {
    const graph = parser.parseFile(fromAiWorkflows('python/src/llm_as_judge.py'))
    assert.deepEqual(operationLabels(graph), ['Get candidate answers', 'judge'])
    assert.deepEqual(flowEdges(graph).filter((edge) => edge.includes('judge')), ['Get candidate answers -> judge', 'judge -> End'])
  })
})

describe('PythonParser positional operation names (DV-21)', () => {
  it('reads the name from its place in each SDK signature', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_positional_names.py'))
    const top = graph.nodes.filter((n) => !['start', 'end'].includes(n.kind)).map((n) => `${n.kind}:${n.label}`)
    assert.deepEqual(top, [
      'step:generate joke',
      'step:review ?',
      'wait:pause',
      'wait:wait',
      'map:map items',
      'parallel:fan out',
      'runInChildContext:child work',
      'waitForCallback:await human',
      'createCallback:callback-name',
      'waitForCondition:poll job',
      'step:keyword wins',
      'step:fn',
    ])
  })

  it('reads positional names of operations inside a child context and parallel branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_positional_names.py'))
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.deepEqual(child?.children?.map((n) => n.label), ['inner'])
    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes[0].label), ['a', 'b'])
  })

  it('shows the names in the seven ai-workflows samples', () => {
    const labels = (file: string) => operationLabels(parser.parseFile(fromAiWorkflows(`python/src/${file}`)))
    assert.deepEqual(labels('prompt_chaining.py'), ['generate joke', 'review joke'])
    assert.deepEqual(labels('human_review.py'), ['extract fields', 'Await Human review'])
    assert.deepEqual(labels('structured_output.py'), ['extract'])
    assert.deepEqual(labels('parallel_invocation.py'), ['Get perspectives'])
    assert.deepEqual(labels('llm_as_judge.py'), ['Get candidate answers', 'judge'])
    assert.deepEqual(labels('durable_strands_agent.py'), ['strands agent'])
    assert.deepEqual(labels('agent.py'), ['converse', 'tool:?'])
  })
})

describe('PythonParser checks inside step functions (DV-22)', () => {
  it('draws no condition from a step function, a retry strategy or a status check', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_step_function_checks.py'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label), ['event.get("premium")'])
    assert.deepEqual(operationLabels(graph), ['validate', 'premium', 'finish'])
    assert.deepEqual(flowEdges(graph), [
      'Start -> validate',
      'validate -> event.get("premium")',
      'event.get("premium") -> premium [yes]',
      'event.get("premium") -> finish [no]',
      'premium -> finish',
      'finish -> End',
    ])
  })

  it('leaves the div_nums check out of the parallel execution sample', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-parallel-execution/python/sam/src/lambda_function.py'))
    assert.ok(!graph.nodes.some((n) => n.label === 'num2 == 0'))
    assert.deepEqual(graph.nodes.find((n) => n.kind === 'parallel')?.branches?.map((b) => b.name), ['addition', 'subtraction', 'multiplication', 'division'])
  })

  it('leaves the validate_webhook check out of the webhook sample', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-webhook/python/sam/src/webhook_processor.py'))
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'condition'), [])
    assert.deepEqual(operationLabels(graph), ['validate-webhook', 'process-business-logic', 'finalize-processing'])
  })
})

describe('PythonParser continue and break in a loop body (DV-23)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_continue_break.py'))
  const edges = flowEdges(graph)
  const records = 'loop: record in event["records"]'

  it('sends "yes" of a guard that only continues back to the loop, and "no" on into the body', () => {
    assert.ok(edges.includes(`check.get("skip") -> ${records} [yes] (back)`))
    assert.ok(edges.includes('check.get("skip") -> not check["ok"] [no]'))
  })

  it('sends a branch that does work and then continues back to the loop, past the rest of the body', () => {
    assert.ok(edges.includes('not check["ok"] -> reject [yes]'))
    assert.ok(edges.includes('not check["ok"] -> enrich [no]'))
    assert.ok(edges.includes(`reject -> ${records} [next] (back)`))
    assert.ok(edges.includes(`notify -> ${records} [next] (back)`))
    assert.ok(!edges.includes('reject -> enrich'))
  })

  it('handles an inline continue and a continue that ends the body', () => {
    assert.ok(edges.includes('other.hidden -> loop: other in event["others"] [yes] (back)'))
    assert.ok(edges.includes('other.hidden -> handle [no]'))
    assert.ok(edges.includes('other.last -> loop: other in event["others"] [yes] (back)'))
  })

  it('sends "yes" of a break guard to what follows the loop, and a branch that breaks after its work', () => {
    const breaks = flowEdges(parser.parseFile(resolve(fixturesDir, 'python_break.py')))
    assert.ok(breaks.includes('status["done"] -> loop: True [yes]'))
    assert.ok(breaks.includes('status["done"] -> pause [no]'))
    assert.ok(breaks.includes('status["failed"] -> loop: True [yes]'))
    assert.ok(breaks.includes('status["failed"] -> loop: job in event["jobs"] [no] (back)'))
    assert.ok(breaks.includes('result["ok"] -> save [yes]'))
    assert.ok(breaks.includes('save -> finish [break]'))
    assert.ok(breaks.includes('backoff -> loop: True [next] (back)'))
  })

  it('draws the skip in the ddb-streams processor', () => {
    const streams = parser.parseFile(fromPatterns('lambda-durable-ddb-streams/python/sam/src/processor.py'))
    const lines = flowEdges(streams)
    const loop = 'loop: record in event.get("Records", [])'
    assert.deepEqual(operationLabels(streams), ['validate_record', 'enrich_record', 'send_notification'])
    assert.ok(lines.includes('validate_record -> validation.get("skip_processing")'))
    assert.ok(lines.includes(`validation.get("skip_processing") -> ${loop} [yes] (back)`))
    assert.ok(lines.includes('validation.get("skip_processing") -> enrich_record [no]'))
  })

  it('draws the skip in the esm-and-chaining handler', () => {
    const chaining = parser.parseFile(fromPatterns('lambda-durable-esm-and-chaining/python/sam/src/durable_pipeline/handler.py'))
    const lines = flowEdges(chaining)
    assert.deepEqual(operationLabels(chaining), ['validate-data-?', 'transform-data-?', 'store-data-?'])
    assert.ok(lines.includes("validate-data-? -> not validation_result.get('is_valid', False)"))
    assert.ok(lines.includes("not validation_result.get('is_valid', False) -> loop: record in event.get('Records', []) [yes] (back)"))
    assert.ok(lines.includes("not validation_result.get('is_valid', False) -> transform-data-? [no]"))
  })
})

describe('PythonParser try and except paths (DV-24)', () => {
  it('ends the path at a return in the try, and draws operations after the except on the error path', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_try_returns.py'))
    const edges = flowEdges(graph)
    assert.deepEqual(operationLabels(graph), ['wait-for-ack', 'notify', 'resolve-acknowledged', 'resolve-timeout'])
    assert.ok(edges.includes('notify -> try'))
    assert.ok(edges.includes('try -> resolve-acknowledged'))
    assert.ok(edges.includes('try -> resolve-timeout [CallbackError]'))
    assert.ok(edges.includes('resolve-acknowledged -> End'))
    assert.ok(!edges.includes('resolve-acknowledged -> resolve-timeout'))
  })

  it('leaves out the try around json.loads, which has no durable work', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_try_returns.py'))
    assert.ok(!graph.nodes.some((n) => n.label === 'on ValueError' || n.kind === 'try' && n.catches?.some((c) => c.label === 'ValueError')))
    const plain = parser.parseFile(resolve(fixturesDir, 'python_try_no_durable_work.py'))
    assert.deepEqual(plain.nodes.map((n) => n.label), ['Start', 'work', 'End'])
  })

  it('draws the error edge of a try whose every path ends the run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_try_all_paths_end.py'))
    const edges = flowEdges(graph)
    assert.ok(edges.includes('Start -> try'))
    assert.ok(edges.includes('try -> start'))
    assert.ok(edges.includes('try -> End [Exception]'))
    // An else that raises goes to the except clause, not to End (DV-47)
    assert.ok(edges.includes('task["code"] == "ok" -> try [no]'))
    assert.ok(edges.includes('task["exit"] == 0 -> try [no]'))
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
  })

  it('draws nothing for a try that only waits on a callback and handles the error without durable work, as in the other languages', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_try_callback_wait.py'))
    assert.ok(flowEdges(graph).includes('start -> terminate'))
    assert.ok(!graph.nodes.some((n) => n.kind === 'condition' || n.kind === 'try'))
  })

  it('draws resolve-incident on the acknowledged path in the investigation sample', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-investigation-escalation/python/sam/src/lambda_function.py'))
    const edges = flowEdges(graph)
    assert.ok(edges.includes('notify-oncall -> try'))
    assert.ok(edges.includes('try -> resolve-incident'))
    assert.ok(edges.includes('try -> resolve-unacknowledged [CallbackError]'))
    assert.ok(edges.includes('resolve-incident -> End'))
  })

  it('connects the error edge of the ecs sync handler', () => {
    const graph = parser.parseFile(fromPatterns('lambda-durable-functions-ecs/python/sam/src/sync_handler.py'))
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
    assert.ok(flowEdges(graph).includes('try -> End [Exception]'))
  })

  it('goes from configure-runner to terminate-microvm in the GitHub runners orchestrator, past a try that only waits on the callback', () => {
    const graph = parser.parseFile(fromSamples('Industry Solutions/Software/GitHubRunnersOnMicroVMs/functions/orchestrator/handler.py'))
    assert.ok(flowEdges(graph).includes('configure-runner -> terminate-microvm'))
  })
})

describe('PythonParser saga orchestrator loop (DV-29)', () => {
  const graph = parser.parseFile(fromPatterns('lambda-durable-saga-python-sam/src/orchestrator.py'))

  it('puts the compensation steps in the loop body, in order', () => {
    const loopIndex = graph.nodes.findIndex((n) => n.kind === 'loop')
    assert.equal(graph.nodes[loopIndex].bodyCount, 5)
    assert.deepEqual(graph.nodes.slice(loopIndex + 1, loopIndex + 6).map((n) => n.label), [
      'try',
      'step_name == "payment"',
      'compensate_payment',
      'step_name == "inventory"',
      'compensate_inventory',
    ])
  })

  it('sends the last compensation step back to the loop, like the first one', () => {
    const edges = flowEdges(graph)
    const loop = 'loop: step_name, step_data in reversed(completed_steps)'
    assert.ok(edges.includes(`compensate_payment -> ${loop} [next] (back)`))
    assert.ok(edges.includes(`compensate_inventory -> ${loop} [next] (back)`))
    assert.ok(!edges.includes('compensate_inventory -> End'))
    assert.ok(edges.includes(`${loop} -> End [done]`))
  })

  it('still ends the run at a return inside a loop body', () => {
    const edges = flowEdges(parser.parseFile(resolve(fixturesDir, 'python_loop_return.py')))
    assert.ok(edges.includes('stop -> End'))
    assert.ok(!edges.some((edge) => edge.startsWith('stop -> loop')))
  })
})

/** Top-level node labels, with the nodes of branches and children after their parent. */
function labelTree(nodes: ReturnType<PythonParser['parseFile']>['nodes']): string[] {
  return nodes.flatMap((node) => [
    `${node.kind} ${node.label}`,
    ...(node.children ?? []).flatMap((child) => labelTree([child]).map((line) => `  ${line}`)),
    ...(node.branches ?? []).flatMap((branch) => [`  branch ${branch.name}`, ...labelTree(branch.nodes).map((line) => `    ${line}`)]),
  ])
}

describe('PythonParser operation names from string constants (DV-34)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_constant_names.py'))

  it('reads a name from a module-level or local string constant', () => {
    assert.deepEqual(labelTree(graph.nodes), [
      'start Start',
      'step prepare',
      'waitForCallback review',
      'wait cool-off',
      'step audit',
      'step UNKNOWN_NAME',
      'end End',
    ])
  })

  it('keeps the edges in order', () => {
    assert.deepEqual(flowEdges(graph), [
      'Start -> prepare',
      'prepare -> review',
      'review -> cool-off',
      'cool-off -> audit',
      'audit -> UNKNOWN_NAME',
      'UNKNOWN_NAME -> End',
    ])
  })

  it('leaves a name assigned two different values unresolved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dv-py-'))
    const file = join(dir, 'h.py')
    writeFileSync(file, [
      'from aws_durable_execution_sdk_python import DurableContext, durable_execution',
      "STAGE = 'a'",
      'if DEBUG:',
      "    STAGE = 'b'",
      "LABEL = 'x' 'y'",
      '',
      '@durable_execution',
      'def handler(event, context: DurableContext):',
      '    context.step(lambda _: 1, name=STAGE)',
      '    context.step(lambda _: 1, name=LABEL)',
      '',
    ].join('\n'))
    const labels = parser.parseFile(file).nodes.map((n) => n.label)
    assert.deepEqual(labels, ['Start', 'STAGE', 'LABEL', 'End'])
  })
})

describe('PythonParser with_retry given a function reference (DV-35)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_with_retry_ref.py'))

  it('draws the retried function and a child context function as children', () => {
    assert.deepEqual(labelTree(graph.nodes), [
      'start Start',
      "step export_ready",
      "condition observed['status'] != 'READY'",
      'withRetry drain',
      '  step mint_download_url',
      '  step store_records',
      'runInChildContext announce',
      '  step publish_result',
      'end End',
    ])
  })

  it('sends the guard\'s "no" to the retry, not to End', () => {
    assert.deepEqual(flowEdges(graph), [
      'Start -> export_ready',
      "export_ready -> observed['status'] != 'READY'",
      "observed['status'] != 'READY' -> End [yes]",
      "observed['status'] != 'READY' -> drain [no]",
      'drain -> announce',
      'announce -> End',
    ])
  })

  it('labels an unnamed with_retry with the fallback label', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dv-py-'))
    const file = join(dir, 'h.py')
    writeFileSync(file, [
      'from aws_durable_execution_sdk_python import DurableContext, durable_execution',
      '',
      '@durable_execution',
      'def handler(event, context: DurableContext):',
      '    def body(child, attempt):',
      "        return child.step(lambda _: 1, name='inner')",
      '    return with_retry(context, body)',
      '',
    ].join('\n'))
    const retry = parser.parseFile(file).nodes.find((n) => n.kind === 'withRetry')
    assert.equal(retry?.label, 'retry')
    assert.ok(retry && isUnnamed(retry))
    assert.deepEqual(retry?.children?.map((n) => n.label), ['inner'])
  })
})

describe('PythonParser operations in if and while headers (DV-36)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_step_in_condition.py'))

  it('draws the step before the condition and names it in the condition', () => {
    assert.deepEqual(labelTree(graph.nodes), [
      'start Start',
      'step leader',
      'condition not leader',
      'step freshness',
      "condition freshness and event.get('force')",
      'step refresh',
      "condition event.get('stale')",
      'step expire',
      'loop loop: more_work',
      'step more_work',
      'step work',
      'step finish',
      'end End',
    ])
  })

  it('runs a while header\'s step on every pass', () => {
    const loop = graph.nodes.find((n) => n.kind === 'loop')
    assert.equal(loop?.bodyCount, 2)
    const edges = flowEdges(graph)
    assert.ok(edges.includes('Start -> leader'))
    assert.ok(edges.includes('leader -> not leader'))
    assert.ok(edges.includes('not leader -> End [yes]'))
    assert.ok(edges.includes('not leader -> freshness [no]'))
    assert.ok(edges.includes('freshness -> freshness and event.get(\'force\')'))
    assert.ok(edges.includes('loop: more_work -> more_work'))
    assert.ok(edges.includes('work -> loop: more_work [next] (back)'))
    assert.ok(edges.includes('loop: more_work -> finish [done]'))
  })
})

describe('PythonParser operations in for headers (DV-36)', () => {
  it('draws the step of a for header once, before the loop', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dv-py-'))
    const file = join(dir, 'h.py')
    writeFileSync(file, [
      'from aws_durable_execution_sdk_python import DurableContext, durable_execution',
      '',
      '@durable_execution',
      'def handler(event, context: DurableContext):',
      "    for item in context.step(lambda _: [1, 2], name='list_items'):",
      "        context.step(lambda _: item, name='handle')",
      '',
    ].join('\n'))
    const graph = parser.parseFile(file)
    assert.deepEqual(labelTree(graph.nodes), ['start Start', 'step list_items', 'loop loop: item in list_items', 'step handle', 'end End'])
    assert.ok(flowEdges(graph).includes('list_items -> loop: item in list_items'))
  })
})

describe('PythonParser helper steps drawn where the helper runs (DV-37)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_helper_step.py'))

  it('draws the helper\'s step in the branch and at its own call, not before the parallel', () => {
    assert.deepEqual(labelTree(graph.nodes), [
      'start Start',
      'parallel extract_sources',
      '  branch extract_inventory',
      '    step snapshot_?',
      'step load',
      'step snapshot_?',
      'end End',
    ])
  })

  it('starts at the parallel', () => {
    const edges = flowEdges(graph)
    assert.equal(edges[0], 'Start -> extract_sources')
    assert.ok(edges.includes('extract_sources -> snapshot_? [extract_inventory]'))
    assert.ok(edges.includes('load -> snapshot_?'))
  })
})

describe('PythonParser unnamed operations (DV-33)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_unnamed_map.py'))

  it('labels an unnamed operation with the fallback label, not an argument', () => {
    assert.deepEqual(labelTree(graph.nodes), [
      'start Start',
      'map map',
      '  branch process_item',
      '    step process_item',
      'step step',
      'step step',
      'parallel parallel',
      '  branch process',
      '    step process_item',
      'map map',
      '  branch process_item',
      '    step process_item',
      'wait wait',
      'end End',
    ])
    const operations = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end')
    assert.ok(operations.every((n) => isUnnamed(n)))
  })

  it('chains the unnamed operations in order', () => {
    assert.deepEqual(flowEdges(graph), [
      'Start -> map',
      'map -> process_item',
      'process_item -> step',
      'step -> step',
      'step -> parallel',
      'parallel -> process_item [process]',
      'process_item -> map',
      'map -> process_item',
      'process_item -> wait',
      'wait -> End',
    ])
  })
})

/** Edges as `from>to:label~back`, with try nodes named try1, try2 and so on in the order of `nodes`. */
function tryEdges(nodes: WorkflowNode[], edges: WorkflowEdge[]): string[] {
  const names = new Map<string, string>()
  let tries = 0
  for (const node of nodes) names.set(node.id, node.kind === 'try' ? `try${++tries}` : node.label)
  return edges.map((edge) => `${names.get(edge.from)}>${names.get(edge.to)}${edge.label ? `:${edge.label}` : ''}${edge.style === 'back' ? '~back' : ''}`)
}

describe('PythonParser try blocks (DV-38)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_try_blocks.py'))
  const edges = tryEdges(graph.nodes, graph.edges)
  const tries = graph.nodes.filter((n) => n.kind === 'try')
  const describeTry = (index: number) => {
    const node = tries[index]
    const start = graph.nodes.indexOf(node)
    return { body: node.bodyCount, catches: node.catches?.map((c) => [c.label, c.count, c.exits, c.loopJump]), next: graph.nodes[start + 1].label }
  }

  it('emits the try, its block and each clause as flat nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'load',
      'try', 'charge', 'ship', 'refund',
      'try', 'reserve', 'release',
      'try', 'audit',
      'try', 'notify',
      'try', 'sync', 'log-timeout', 'log-invalid',
      'try', 'lock', 'confirm-lock', 'back-off', 'unlock',
      'order["express"]', 'try', 'dispatch', 'reroute',
      'settle',
      'loop: item in event["items"]', 'try', 'process', 'stamp', 'quarantine', 'publish',
      'try', 'open-account', 'try', 'welcome', 'fallback-mail', 'close-account',
      'on QuoteError', 'default-quote',
      'finish', 'End',
    ])
    assert.equal(tries.length, 10)
  })

  it('draws one catch with work: an error edge from the try, and every block step before it', () => {
    assert.deepEqual(describeTry(0), { body: 2, catches: [['PaymentError', 1, undefined, undefined]], next: 'charge' })
    assert.deepEqual(edges.slice(edges.indexOf('load>try1'), edges.indexOf('try2>reserve')), [
      'load>try1', 'try1>charge', 'try1>refund:PaymentError', 'charge>ship', 'ship>try2', 'refund>try2',
    ])
  })

  it('sends a catch that rethrows after work to End', () => {
    assert.ok(edges.includes('try2>release:StockError'))
    assert.ok(edges.includes('release>End'))
    assert.ok(edges.includes('reserve>try3'))
    assert.equal(graph.nodes.find((n) => n.label === 'release')?.exits, true)
  })

  it('sends an empty catch that rethrows to End, and one that swallows past the try', () => {
    assert.deepEqual(describeTry(2), { body: 1, catches: [['Exception', 0, true, undefined]], next: 'audit' })
    assert.ok(edges.includes('try3>End:Exception'))
    assert.deepEqual(describeTry(3), { body: 1, catches: [['Exception', 0, undefined, undefined]], next: 'notify' })
    assert.ok(edges.includes('try4>try5:Exception'))
    assert.ok(edges.includes('notify>try5'))
  })

  it('draws one error edge for each typed clause, with a bare except as error', () => {
    assert.deepEqual(describeTry(4).catches, [
      ['TimeoutError, CallbackError', 1, undefined, undefined],
      ['ValidationError', 1, undefined, undefined],
      ['error', 0, true, undefined],
    ])
    assert.deepEqual(edges.slice(edges.indexOf('try5>sync'), edges.indexOf('try6>lock')), [
      'try5>sync',
      'try5>log-timeout:TimeoutError, CallbackError',
      'try5>log-invalid:ValidationError',
      'try5>End:error',
      'sync>try6',
      'log-timeout>try6',
      'log-invalid>try6',
    ])
  })

  it('puts the else block at the end of the try block and draws finally on both paths', () => {
    assert.deepEqual(describeTry(5), { body: 2, catches: [['LockError', 1, undefined, undefined]], next: 'lock' })
    assert.deepEqual(edges.slice(edges.indexOf('try6>lock'), edges.indexOf('unlock>order["express"]')), [
      'try6>lock', 'try6>back-off:LockError', 'lock>confirm-lock', 'confirm-lock>unlock', 'back-off>unlock',
    ])
    assert.ok(edges.includes('unlock>order["express"]'))
  })

  it('ends the run at a return at the end of the try block, and draws the catch in a branch', () => {
    assert.equal(graph.nodes.find((n) => n.label === 'dispatch')?.exits, true)
    assert.deepEqual(describeTry(6), { body: 1, catches: [['DispatchError', 1, undefined, undefined]], next: 'dispatch' })
    assert.deepEqual(edges.slice(edges.indexOf('order["express"]>try7:yes'), edges.indexOf('settle>loop: item in event["items"]')), [
      'order["express"]>try7:yes',
      'order["express"]>settle:no',
      'try7>dispatch',
      'try7>reroute:DispatchError',
      'dispatch>End',
      'reroute>settle',
    ])
  })

  it('draws a try inside a child context', () => {
    const child = graph.nodes.find((n) => n.label === 'settle')
    assert.ok(child?.children)
    assert.deepEqual(child.children.map((n) => n.label), ['try', 'capture', 'record', 'void'])
    const end: WorkflowNode = { id: 'end', kind: 'end', label: 'End' }
    const childEdges = tryEdges([...child.children, end], buildEdges([...child.children, end]))
    assert.deepEqual(childEdges, ['try1>capture', 'try1>void:PaymentError', 'capture>record', 'record>End', 'void>End'])
  })

  it('goes back to the loop from a catch that continues, and from the end of the loop body', () => {
    assert.deepEqual(describeTry(7), { body: 2, catches: [['ItemError', 1, undefined, undefined]], next: 'process' })
    assert.equal(graph.nodes.find((n) => n.label === 'quarantine')?.loopJump, 'continue')
    const loop = 'loop: item in event["items"]'
    assert.deepEqual(edges.slice(edges.indexOf(`settle>${loop}`), edges.indexOf('try9>open-account')), [
      `settle>${loop}`,
      `${loop}>try8`,
      `${loop}>try9:done`,
      'try8>process',
      'try8>quarantine:ItemError',
      'process>stamp',
      'stamp>publish',
      `quarantine>${loop}:next~back`,
      `publish>${loop}:next~back`,
    ])
  })

  it('counts a nested try in the outer block and carries it past the outer clause', () => {
    assert.deepEqual(describeTry(8), { body: 4, catches: [['AccountError', 1, undefined, undefined]], next: 'open-account' })
    assert.deepEqual(describeTry(9), { body: 1, catches: [['MailError', 1, undefined, undefined]], next: 'welcome' })
    assert.deepEqual(edges.slice(edges.indexOf('try9>open-account'), edges.indexOf('on QuoteError>default-quote:yes')), [
      'try9>open-account',
      'try9>close-account:AccountError',
      'open-account>try10',
      'try10>welcome',
      'try10>fallback-mail:MailError',
      'welcome>on QuoteError',
      'fallback-mail>on QuoteError',
      'close-account>on QuoteError',
    ])
  })

  it('draws a catch with work as an on-error condition when the try has no durable work', () => {
    assert.equal(graph.nodes.filter((n) => n.label === 'on QuoteError').length, 1)
    assert.ok(edges.includes('on QuoteError>default-quote:yes'))
    assert.ok(edges.includes('on QuoteError>finish:no'))
    assert.ok(edges.includes('default-quote>finish'))
  })

  it('draws exactly these edges', () => {
    assert.deepEqual(edges, [
      'Start>load',
      'load>try1',
      'try1>charge',
      'try1>refund:PaymentError',
      'charge>ship',
      'ship>try2',
      'refund>try2',
      'try2>reserve',
      'try2>release:StockError',
      'reserve>try3',
      'release>End',
      'try3>audit',
      'try3>End:Exception',
      'audit>try4',
      'try4>notify',
      'try4>try5:Exception',
      'notify>try5',
      'try5>sync',
      'try5>log-timeout:TimeoutError, CallbackError',
      'try5>log-invalid:ValidationError',
      'try5>End:error',
      'sync>try6',
      'log-timeout>try6',
      'log-invalid>try6',
      'try6>lock',
      'try6>back-off:LockError',
      'lock>confirm-lock',
      'confirm-lock>unlock',
      'back-off>unlock',
      'unlock>order["express"]',
      'order["express"]>try7:yes',
      'order["express"]>settle:no',
      'try7>dispatch',
      'try7>reroute:DispatchError',
      'dispatch>End',
      'reroute>settle',
      'settle>loop: item in event["items"]',
      'loop: item in event["items"]>try8',
      'loop: item in event["items"]>try9:done',
      'try8>process',
      'try8>quarantine:ItemError',
      'process>stamp',
      'stamp>publish',
      'quarantine>loop: item in event["items"]:next~back',
      'publish>loop: item in event["items"]:next~back',
      'try9>open-account',
      'try9>close-account:AccountError',
      'open-account>try10',
      'try10>welcome',
      'try10>fallback-mail:MailError',
      'welcome>on QuoteError',
      'fallback-mail>on QuoteError',
      'close-account>on QuoteError',
      'on QuoteError>default-quote:yes',
      'on QuoteError>finish:no',
      'default-quote>finish',
      'finish>End',
    ])
  })

  it('reaches every node', () => {
    const reached = new Set(graph.edges.map((e) => e.to))
    for (const node of graph.nodes) {
      if (node.kind !== 'start') assert.ok(reached.has(node.id), `${node.label} should have an incoming edge`)
    }
  })
})

describe('PythonParser try blocks in published samples (DV-38)', () => {
  const edgesOf = (file: string) => {
    const sample = parser.parseFile(file)
    return tryEdges(sample.nodes, sample.edges)
  }

  it('draws the saga orchestrator: the forward steps in one try, the compensation in a loop', () => {
    const edges = edgesOf(fromPatterns('lambda-durable-saga-python-sam/src/orchestrator.py'))
    const loop = 'loop: step_name, step_data in reversed(completed_steps)'
    assert.deepEqual(edges, [
      'Start>try1',
      'try1>reserve_inventory',
      `try1>${loop}:Exception`,
      'reserve_inventory>process_payment',
      'process_payment>confirm_order',
      'confirm_order>End',
      `${loop}>try2`,
      `${loop}>End:done`,
      'try2>step_name == "payment"',
      `try2>${loop}:Exception~back`,
      'step_name == "payment">compensate_payment:yes',
      'step_name == "payment">step_name == "inventory":no',
      `compensate_payment>${loop}:next~back`,
      'step_name == "inventory">compensate_inventory:yes',
      `step_name == "inventory">${loop}:no~back`,
      `compensate_inventory>${loop}:next~back`,
    ])
  })

  it('draws the callback wait of the batch orchestrator inside the try, with the catch ending the run', () => {
    const edges = edgesOf(fromSamples('Industry Solutions/Software/BedrockBatchInference/batch_orchestrator.py'))
    assert.ok(edges.includes('submit-job>try1'))
    assert.ok(edges.includes('try1>wait-for-bedrock'))
    assert.ok(edges.includes('try1>End:CallbackError'))
    assert.ok(edges.includes('wait-for-bedrock>read-output'))
    assert.ok(!edges.some((edge) => edge.includes('on CallbackError')))
  })
})

describe('PythonParser a map over a function with no durable work (DV-40)', () => {
  it('draws the map with no branch, for a lambda and for a function reference', () => {
    const graph = parser.parseFile(fromAiWorkflows('python/src/parallel_invocation.py'))
    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.equal(map?.label, 'Get perspectives')
    assert.deepEqual(map?.branches, [])
  })
})

/** Edges as `from>to:label~back~err`, naming nodes by label and numbering a label that repeats (try1, try2, ...). */
function exactEdges(graph: ReturnType<PythonParser['parseFile']>): string[] {
  const all: WorkflowNode[] = []
  const walk = (list: WorkflowNode[]) => {
    for (const node of list) {
      all.push(node)
      for (const branch of node.branches ?? []) walk(branch.nodes)
      walk(node.children ?? [])
    }
  }
  walk(graph.nodes)
  const counts = new Map<string, number>()
  for (const node of all) counts.set(node.label, (counts.get(node.label) ?? 0) + 1)
  const seen = new Map<string, number>()
  const names = new Map<string, string>()
  for (const node of all) {
    const nth = (seen.get(node.label) ?? 0) + 1
    seen.set(node.label, nth)
    names.set(node.id, (counts.get(node.label) ?? 0) > 1 ? `${node.label}${nth}` : node.label)
  }
  return graph.edges.map((edge) =>
    `${names.get(edge.from)}>${names.get(edge.to)}${edge.label ? `:${edge.label}` : ''}${edge.style === 'back' ? '~back' : ''}${edge.toError ? '~err' : ''}`)
}

describe('PythonParser thrown errors in a try (DV-47, DV-48)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_throw_in_try.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'condition:not event.get("id")',
      'try:try',
      'step:load',
      'condition:order["blocked"]',
      'step:charge',
      'step:reject',
      'try:try',
      'condition:event["strict"]',
      'step:audit',
      'step:ship',
      'step:alert',
      'try:try',
      'try:try',
      'step:reserve',
      'step:confirm',
      'step:cancel',
      'try:try',
      'step:sync',
      'step:log-timeout',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>not event.get("id")',
      'not event.get("id")>End:yes',
      'not event.get("id")>try1:no',
      'try1>load',
      'try1>reject:ValueError',
      'load>order["blocked"]',
      'order["blocked"]>try1:yes~err',
      'order["blocked"]>charge:no',
      'charge>try2',
      'reject>try2',
      'try2>event["strict"]',
      'try2>alert:RuntimeError',
      'event["strict"]>audit:yes',
      'event["strict"]>ship:no',
      'audit>try2~err',
      'ship>try3',
      'alert>try3',
      'try3>try4',
      'try3>cancel:Exception',
      'try4>reserve',
      'try4>try3:KeyError~err',
      'reserve>confirm',
      'confirm>try5',
      'cancel>try5',
      'try5>sync',
      'try5>log-timeout:TimeoutError',
      'sync>End',
      'log-timeout>End',
    ])
  })

  it('marks a raise in a guard, a branch and a catch as thrown, so it goes to the catch of the try it is in', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.throws).map((n) => n.label), ['not event.get("id")', 'order["blocked"]', 'audit', 'log-timeout'])
    assert.equal(graph.nodes.find((n) => n.label === 'audit')?.exits, true)
    const rethrows = graph.nodes.filter((n) => n.kind === 'try').map((n) => n.catches?.map((c) => [c.label, c.exits, c.throws]))
    assert.deepEqual(rethrows[3], [['KeyError', true, true]])
  })

  it('sends a raise outside any try to End, and a raise inside one to that try', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('not event.get("id")>End:yes'))
    assert.ok(edges.includes('order["blocked"]>try1:yes~err'))
    assert.ok(edges.includes('audit>try2~err'))
    assert.ok(edges.includes('try4>try3:KeyError~err'))
    assert.ok(edges.includes('log-timeout>End'))
  })
})

describe('PythonParser try else clause (DV-49, DV-48)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_try_else.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'try:try',
      'step:lock',
      'step:confirm',
      'condition:event["strict"]',
      'step:back-off',
      'try:try',
      'step:reserve',
      'step:ship',
      'step:release',
      'try:try',
      'step:pack',
      'condition:event["gift"]',
      'step:wrap',
      'condition:event["retry"]',
      'step:repack',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>try1',
      'try1>lock',
      'try1>back-off:LockError',
      'lock>confirm',
      'confirm>event["strict"]',
      'event["strict"]>End:yes',
      'event["strict"]>try2:no',
      'back-off>try2',
      'try2>reserve',
      'try2>release:StockError',
      'reserve>ship',
      'ship>End',
      'release>try3',
      'try3>pack',
      'try3>event["retry"]:PackError',
      'pack>event["gift"]',
      'event["gift"]>wrap:yes',
      'event["gift"]>End:no',
      'wrap>End',
      'event["retry"]>repack:yes',
      'event["retry"]>End:no',
      'repack>End',
    ])
  })

  it('draws the else nodes after the try group, and an error in them is not caught', () => {
    const tries = graph.nodes.filter((n) => n.kind === 'try')
    assert.deepEqual(tries.map((n) => [n.bodyCount, n.elseCount]), [[3, 2], [2, 1], [3, undefined]])
    const strict = graph.nodes.find((n) => n.label === 'event["strict"]')
    assert.deepEqual([strict?.thenExits, strict?.throws], [true, true])
    assert.ok(exactEdges(graph).includes('event["strict"]>End:yes'))
  })

  it('ends a try block and a catch that finish with an if and then a return', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('event["gift"]>End:no'))
    assert.ok(edges.includes('wrap>End'))
    assert.ok(edges.includes('event["retry"]>End:no'))
    assert.ok(edges.includes('repack>End'))
  })
})

describe('PythonParser operations in headers and expressions (DV-51, DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_header_operations.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'step:check-stock',
      'condition:check-stock',
      'step:reserve',
      'step:check-backorder',
      'condition:check-backorder',
      'step:backorder',
      'step:reject',
      'step:is-member',
      'condition:is-member',
      'step:has-credit',
      'condition:is-member and has-credit',
      'step:discount',
      'condition:event["notify"]',
      'step:notify',
      'condition:not (event["address"])',
      'step:look-up',
      'condition:event["rush"]',
      'step:express',
      'step:standard',
      'condition:not (event["known"])',
      'step:compute-tax',
      'condition:event["paid"]',
      'step:receipt',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>check-stock1',
      'check-stock1>check-stock2',
      'check-stock2>reserve:yes',
      'check-stock2>check-backorder1:no',
      'reserve>is-member1',
      'check-backorder1>check-backorder2',
      'check-backorder2>backorder:yes',
      'check-backorder2>reject:no',
      'backorder>is-member1',
      'reject>is-member1',
      'is-member1>is-member2',
      'is-member2>has-credit:yes',
      'is-member2>is-member and has-credit:no',
      'has-credit>is-member and has-credit',
      'is-member and has-credit>discount:yes',
      'is-member and has-credit>event["notify"]:no',
      'discount>event["notify"]',
      'event["notify"]>notify:yes',
      'event["notify"]>not (event["address"]):no',
      'notify>not (event["address"])',
      'not (event["address"])>look-up:yes',
      'not (event["address"])>event["rush"]:no',
      'look-up>event["rush"]',
      'event["rush"]>express:yes',
      'event["rush"]>standard:no',
      'express>not (event["known"])',
      'standard>not (event["known"])',
      'not (event["known"])>compute-tax:yes',
      'not (event["known"])>event["paid"]:no',
      'compute-tax>event["paid"]',
      'event["paid"]>receipt:yes',
      'event["paid"]>End:no',
      'receipt>End',
    ])
  })

  it('reads an if header over several lines, an elif header and two calls in one header', () => {
    const labels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(labels.slice(0, 8), ['check-stock', 'reserve', 'check-backorder', 'backorder', 'reject', 'is-member', 'has-credit', 'discount'])
    const edges = exactEdges(graph)
    assert.ok(edges.includes('check-stock2>check-backorder1:no'))
    assert.ok(edges.includes('reserve>is-member1'))
  })

  it('draws an operation on the right of and, or and in a conditional expression behind a condition', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => [n.label, n.thenCount, n.thenSkip])
    assert.deepEqual(conditions.slice(4), [
      ['event["notify"]', 1, undefined],
      ['not (event["address"])', 1, undefined],
      ['event["rush"]', 1, 1],
      ['not (event["known"])', 1, undefined],
      ['event["paid"]', 1, undefined],
    ])
    const receipt = graph.nodes.find((n) => n.label === 'receipt')
    assert.equal(receipt?.exits, true)
  })
})

describe('PythonParser match statements and else with continue (DV-55, DV-54)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_match.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'condition:event["kind"] == "refund"',
      'step:refund',
      'condition:event["kind"] == "exchange" or event["kind"] == "replace"',
      'step:exchange',
      'condition:event["kind"] matches {"kind": "gift", "wrap": True}',
      'step:gift',
      'condition:event["kind"] == "void" and event["admin"]',
      'step:reject',
      'step:close',
      'loop:loop: item in event["items"]',
      'condition:item["type"] == "skip"',
      'condition:item["type"] == "stop"',
      'condition:item["type"] == "pack"',
      'step:pack',
      'step:label',
      'loop:loop: item in event["items"]',
      'condition:item["ready"]',
      'step:ship',
      'step:notify',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>event["kind"] == "refund"',
      'event["kind"] == "refund">refund:yes',
      'event["kind"] == "refund">event["kind"] == "exchange" or event["kind"] == "replace":no',
      'refund>close',
      'event["kind"] == "exchange" or event["kind"] == "replace">exchange:yes',
      'event["kind"] == "exchange" or event["kind"] == "replace">event["kind"] matches {"kind": "gift", "wrap": True}:no',
      'exchange>End',
      'event["kind"] matches {"kind": "gift", "wrap": True}>gift:yes',
      'event["kind"] matches {"kind": "gift", "wrap": True}>event["kind"] == "void" and event["admin"]:no',
      'gift>close',
      'event["kind"] == "void" and event["admin"]>End:yes',
      'event["kind"] == "void" and event["admin"]>reject:no',
      'reject>close',
      'close>loop: item in event["items"]1',
      'loop: item in event["items"]1>item["type"] == "skip"',
      'loop: item in event["items"]1>loop: item in event["items"]2:done',
      'item["type"] == "skip">loop: item in event["items"]1:yes~back',
      'item["type"] == "skip">item["type"] == "stop":no',
      'item["type"] == "stop">loop: item in event["items"]2:yes',
      'item["type"] == "stop">item["type"] == "pack":no',
      'item["type"] == "pack">pack:yes',
      'item["type"] == "pack">label:no',
      'pack>label',
      'label>loop: item in event["items"]1:next~back',
      'loop: item in event["items"]2>item["ready"]',
      'loop: item in event["items"]2>End:done',
      'item["ready"]>ship:yes',
      'item["ready"]>loop: item in event["items"]2:no~back',
      'ship>notify',
      'notify>loop: item in event["items"]2:next~back',
    ])
  })

  it('draws a condition per case, with case _ as the else', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions.slice(0, 4), [
      'event["kind"] == "refund"',
      'event["kind"] == "exchange" or event["kind"] == "replace"',
      'event["kind"] matches {"kind": "gift", "wrap": True}',
      'event["kind"] == "void" and event["admin"]',
    ])
  })

  it('reads continue and break in a case as jumps of the loop', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('item["type"] == "skip">loop: item in event["items"]1:yes~back'))
    assert.ok(edges.includes('item["type"] == "stop">loop: item in event["items"]2:yes'))
  })

  it('sends the no side of an if with else: continue back to the loop', () => {
    const ready = graph.nodes.find((n) => n.label === 'item["ready"]')
    assert.equal(ready?.elseJump, 'continue')
    assert.ok(exactEdges(graph).includes('item["ready"]>loop: item in event["items"]2:no~back'))
  })
})

describe('PythonParser loop forms and branch lists (DV-62, DV-58)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_loop_forms.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'loop:loop: item in event["items"]',
      'step:pack',
      'loop:loop: event["pending"]',
      'wait:poll',
      'loop:loop: item in event["items"]',
      'step:label',
      'parallel:deploy-all',
      'parallel:check-all',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>loop: item in event["items"]1',
      'loop: item in event["items"]1>pack',
      'loop: item in event["items"]1>loop: event["pending"]:done',
      'pack>loop: item in event["items"]1:next~back',
      'loop: event["pending"]>poll',
      'loop: event["pending"]>loop: item in event["items"]2:done',
      'poll>loop: event["pending"]:next~back',
      'loop: item in event["items"]2>label',
      'loop: item in event["items"]2>deploy-all:done',
      'label>loop: item in event["items"]2:next~back',
      'deploy-all>deploy-?',
      'deploy-?>check-all',
      'deploy-all>audit',
      'audit>check-all',
      'check-all>check',
      'check>End',
    ])
  })

  it('reads a loop body on the header line and a comprehension that calls an operation', () => {
    const loops = graph.nodes.filter((n) => n.kind === 'loop').map((n) => [n.loopHeader, n.bodyCount])
    assert.deepEqual(loops, [['item in event["items"]', 1], ['event["pending"]', 1], ['item in event["items"]', 1]])
  })

  it('draws the branches of a list built with append in a loop and with a comprehension', () => {
    const [deploy, check] = graph.nodes.filter((n) => n.kind === 'parallel')
    assert.deepEqual(deploy.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [
      ['deploy-?', true, ['deploy-?']],
      ['audit', false, ['audit']],
    ])
    assert.deepEqual(check.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['check', true, ['check']]])
  })
})

describe('PythonParser pausing default retry strategy (DV-61)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_default_pause.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'step:load',
      'step:quick',
      'waitForCallback:approval',
      'waitForCallback:own-approval',
      'wait:pause',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>load',
      'load>quick',
      'quick>approval',
      'approval>own-approval',
      'own-approval>pause',
      'pause>End',
    ])
  })

  it('marks the steps and callbacks that inherit a default retry strategy that pauses', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.pauses).map((n) => n.label), ['load', 'approval'])
  })

  it('marks nothing for a default that does not pause', () => {
    const plain = parser.parseFile(resolve(fixturesDir, 'python_default_retry_plain.py'))
    assert.deepEqual(plain.nodes.filter((n) => n.pauses), [])
  })
})


describe('PythonParser finally drawn once on every path (DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_finally_paths.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'try:try',
      'step:charge',
      'condition:event["free"]',
      'step:capture',
      'step:void',
      'step:release',
      'try:try',
      'condition:event["locked"]',
      'step:audit',
      'step:flush',
      'try:try',
      'step:scan',
      'step:rescan',
      'step:close',
      'step:hold',
      'step:unlock',
      'try:try',
      'step:load',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>try1',
      'try1>charge',
      'try1>void:ChargeError',
      'charge>event["free"]',
      'event["free"]>release:yes',
      'event["free"]>capture:no',
      'capture>release',
      'void>release',
      'release>try2',
      'try2>event["locked"]',
      'event["locked"]>flush:yes',
      'event["locked"]>audit:no',
      'audit>flush',
      'flush>try3',
      'try3>scan',
      'try3>rescan:ScanError',
      'scan>close',
      'rescan>close',
      'close>hold',
      'hold>unlock',
      'unlock>try4',
      'try4>load',
      'try4>End:LoadError',
      'load>End',
      'release>End',
      'flush>End',
    ])
  })

  it('sets finallyCount on a try with a finally that does durable work, and draws the finally once', () => {
    const tries = graph.nodes.filter((n) => n.kind === 'try')
    assert.deepEqual(tries.map((n) => n.finallyCount), [1, 1, 1, undefined])
    assert.deepEqual(tries.map((n) => n.catches?.length), [1, 0, 1, 1])
    for (const name of ['release', 'flush', 'close', 'unlock']) assert.equal(graph.nodes.filter((n) => n.label === name).length, 1, name)
  })

  it('sends a return in the block and a catch that returns through the finally, then to End', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('event["free"]>release:yes'))
    assert.ok(edges.includes('void>release'))
    assert.ok(edges.includes('release>End'))
    assert.ok(edges.includes('release>try2'))
    assert.ok(!edges.includes('event["free"]>End:yes'))
    assert.ok(!edges.includes('void>End'))
  })

  it('sends a raise in a try with only a finally through it, and on to End', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('event["locked"]>flush:yes'))
    assert.ok(edges.includes('flush>End'))
    assert.ok(!edges.includes('event["locked"]>End:yes'))
  })

  it('draws a try with a finally and no early exit as flat nodes, with no try node', () => {
    const edges = exactEdges(graph)
    assert.ok(edges.includes('close>hold'))
    assert.ok(edges.includes('hold>unlock'))
    assert.ok(edges.includes('unlock>try4'))
  })
})

describe('PythonParser else that raises in a try (DV-47)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_else_raise.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'try:try',
      'condition:event["known"]',
      'step:process',
      'step:report',
      'condition:event["ready"]',
      'step:ship',
      'end:End',
    ])
  })

  it('draws the edges', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>try',
      'try>event["known"]',
      'try>report:ValueError',
      'event["known"]>process:yes',
      'event["known"]>try:no~err',
      'process>event["ready"]',
      'report>event["ready"]',
      'event["ready"]>ship:yes',
      'event["ready"]>End:no',
      'ship>End',
    ])
  })

  it('sets elseThrows, so an else that raises goes to the except clause inside a try and to End outside one', () => {
    assert.deepEqual(graph.nodes.filter((n) => n.elseThrows).map((n) => n.label), ['event["known"]', 'event["ready"]'])
    const edges = exactEdges(graph)
    assert.ok(edges.includes('event["known"]>try:no~err'))
    assert.ok(edges.includes('event["ready"]>End:no'))
  })
})

describe('PythonParser a helper with a try (round 1 limit)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_helper_try.py'))

  it('draws the helper\'s try at each call site, since it runs at each', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'try:try',
      'step:lock',
      'step:back-off',
      'step:pay',
      'try:try',
      'step:lock',
      'step:back-off',
      'end:End',
    ])
    assert.deepEqual(exactEdges(graph), [
      'Start>try1',
      'try1>lock1',
      'try1>back-off1:LockError',
      'lock1>pay',
      'back-off1>pay',
      'pay>try2',
      'try2>lock2',
      'try2>back-off2:LockError',
      'lock2>End',
      'back-off2>End',
    ])
  })
})

describe('PythonParser operations in brackets on the right of and/or (DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_operand_brackets.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'condition:event["a"] and event["b"]',
      'step:first',
      'condition:event["notify"]',
      'step:second',
      'condition:event["batch"]',
      'step:third',
      'condition:not (event["x"])',
      'step:fourth',
      'condition:not (event["y"])',
      'step:fifth',
      'condition:event["lazy"]',
      'step:sixth',
      'end:End',
    ])
  })

  it('draws the edges: each operation behind the condition of the and/or it is in, also inside brackets and after a bracketed operand', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>event["a"] and event["b"]',
      'event["a"] and event["b"]>first:yes',
      'event["a"] and event["b"]>event["notify"]:no',
      'first>event["notify"]',
      'event["notify"]>second:yes',
      'event["notify"]>event["batch"]:no',
      'second>event["batch"]',
      'event["batch"]>third:yes',
      'event["batch"]>not (event["x"]):no',
      'third>not (event["x"])',
      'not (event["x"])>fourth:yes',
      'not (event["x"])>not (event["y"]):no',
      'fourth>not (event["y"])',
      'not (event["y"])>fifth:yes',
      'not (event["y"])>event["lazy"]:no',
      'fifth>event["lazy"]',
      'event["lazy"]>sixth:yes',
      'event["lazy"]>End:no',
      'sixth>End',
    ])
  })
})

describe('PythonParser finally that ends the run (DV-60)', () => {
  it('ends the run on every path when the finally returns', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_finally_override.py'))
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start', 'try:try', 'step:charge', 'step:void', 'step:release', 'step:never', 'end:End',
    ])
    assert.deepEqual(exactEdges(graph), [
      'Start>try',
      'try>charge',
      'try>void:ChargeError',
      'charge>release',
      'void>release',
      'release>End',
      'never>End',
    ])
    assert.deepEqual(graph.nodes.filter((n) => n.exits).map((n) => n.label), ['release'])
  })

  it('ends the run when a try with only a finally raises in it', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_finally_override_flat.py'))
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), ['start:Start', 'step:hold', 'step:unlock', 'end:End'])
    assert.deepEqual(exactEdges(graph), [
      'Start>hold',
      'hold>unlock',
      'unlock>End',
    ])
    assert.deepEqual(graph.nodes.filter((n) => n.throws).map((n) => n.label), ['unlock'])
  })
})

describe('PythonParser continue and break out of a try with a finally in a loop (DV-48, DV-60)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_finally_loop_jump.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'loop:loop: item in event["items"]',
      'try:try',
      'step:fetch',
      'condition:item["skip"]',
      'condition:item["stop"]',
      'step:store',
      'step:note',
      'step:close',
      'step:done',
      'end:End',
    ])
  })

  it('sends a continue and a break through the finally, drawn once', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>loop: item in event["items"]',
      'loop: item in event["items"]>try',
      'loop: item in event["items"]>done:done',
      'try>fetch',
      'try>note:FetchError',
      'fetch>item["skip"]',
      'item["skip"]>close:yes',
      'item["skip"]>item["stop"]:no',
      'item["stop"]>close:yes',
      'item["stop"]>store:no',
      'store>close',
      'note>close',
      'close>loop: item in event["items"]:next~back',
      'done>End',
      'close>done:break',
    ])
  })
})

describe('PythonParser a helper called in an expression with other operations (DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_expression_order.py'))

  it('draws the nodes in source order', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'step:first',
      'step:audit',
      'condition:event["ok"]',
      'step:third',
      'step:audit',
      'condition:not (event["late"])',
      'step:fourth',
      'end:End',
    ])
  })

  it('draws the edges in source order', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>first',
      'first>audit1',
      'audit1>event["ok"]',
      'event["ok"]>third:yes',
      'event["ok"]>audit2:no',
      'third>audit2',
      'audit2>not (event["late"])',
      'not (event["late"])>fourth:yes',
      'not (event["late"])>End:no',
      'fourth>End',
    ])
  })
})

describe('PythonParser several durable calls on one line (DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_same_line_calls.py'))

  it('draws every call on the line, in source order', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}@${n.sourceLine}`), [
      'start:Start@6',
      'step:a@6',
      'step:b@6',
      'step:c@7',
      'step:d@7',
      'step:e@8',
      'step:f@8',
      'step:g@9',
      'wait:h@9',
      'loop:loop: item in event["items"]@10',
      'step:i@11',
      'step:j@11',
      'end:End@12',
    ])
  })

  it('chains them one after the other, also in a loop', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>a',
      'a>b',
      'b>c',
      'c>d',
      'd>e',
      'e>f',
      'f>g',
      'g>h',
      'h>loop: item in event["items"]',
      'loop: item in event["items"]>i',
      'loop: item in event["items"]>End:done',
      'i>j',
      'j>loop: item in event["items"]:next~back',
    ])
  })
})

describe('PythonParser helpers passed the context (DV-37)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_context_helpers.py'))

  it('draws a module-level and a nested function that gets the context as its first argument, where it is called', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}@${n.sourceLine}`), [
      'start:Start@19',
      'step:validate@22',
      'step:charge@5',
      'step:audit@10',
      'step:reserve@20',
      'step:ship@25',
      'end:End@26',
    ])
    assert.deepEqual(exactEdges(graph), [
      'Start>validate',
      'validate>charge',
      'charge>audit',
      'audit>reserve',
      'reserve>ship',
      'ship>End',
    ])
  })

  it('follows the context through a helper to the function it passes it to, and leaves out one never given the context', () => {
    assert.ok(!graph.nodes.some((n) => n.label === 'unused'))
  })

  it('draws a nested function once when its parameter has the handler context name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dv-py-'))
    const file = join(dir, 'shadow.py')
    writeFileSync(file, [
      'from aws_durable_execution_sdk_python import DurableContext, durable_execution',
      '',
      '@durable_execution',
      'def handler(event: dict, context: DurableContext) -> dict:',
      '    def reserve(context, item):',
      '        context.step(lambda _: item, name="reserve")',
      '',
      '    reserve(context, 1)',
      '    context.step(lambda _: 2, name="ship")',
      '    return {}',
      '',
    ].join('\n'))
    const shadow = parser.parseFile(file)
    assert.deepEqual(shadow.nodes.map((n) => `${n.kind}:${n.label}`), ['start:Start', 'step:reserve', 'step:ship', 'end:End'])
    assert.deepEqual(exactEdges(shadow), ['Start>reserve', 'reserve>ship', 'ship>End'])
  })
})

describe('PythonParser break in a match in a loop, and a match in a match (DV-55)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_match_break.py'))

  it('draws the nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), [
      'start:Start',
      'loop:loop: item in event["items"]',
      'condition:item["type"] == "box"',
      'condition:item["size"] == "huge"',
      'condition:item["size"] == "small"',
      'step:small',
      'step:boxed',
      'condition:item["type"] == "stop"',
      'step:stop',
      'step:label',
      'step:close',
      'end:End',
    ])
  })

  it('sends a break in a case to the end of the loop, and a case of the inner match on to the code after it', () => {
    assert.deepEqual(exactEdges(graph), [
      'Start>loop: item in event["items"]',
      'loop: item in event["items"]>item["type"] == "box"',
      'loop: item in event["items"]>close:done',
      'item["type"] == "box">item["size"] == "huge":yes',
      'item["type"] == "box">item["type"] == "stop":no',
      'item["size"] == "huge">close:yes',
      'item["size"] == "huge">item["size"] == "small":no',
      'item["size"] == "small">small:yes',
      'item["size"] == "small">loop: item in event["items"]:no~back',
      'small>boxed',
      'boxed>label',
      'item["type"] == "stop">stop:yes',
      'item["type"] == "stop">label:no',
      'stop>close:break',
      'label>loop: item in event["items"]:next~back',
      'close>End',
    ])
  })

  it('does not treat a match as a breakable region: a Python break leaves the loop', () => {
    assert.ok(graph.nodes.every((n) => !n.breakable && !n.breaksSwitch))
  })
})

describe('PythonParser a call that starts where an earlier call closes (DV-53)', () => {
  it('reads the second call with its own name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_call_after_close.py'))
    assert.deepEqual(graph.nodes.map((n) => `${n.kind}:${n.label}`), ['start:Start', 'step:p', 'step:q', 'end:End'])
  })
})

describe('PythonParser virtual child context and retry strategy (DV-73, DV-75)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'python_virtual_retry.py'))
  const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)

  it('draws is_virtual=True as a flat child context', () => {
    assert.equal(byLabel('virtual-child')?.nestingType, 'FLAT')
    assert.equal(byLabel('virtual-child')?.subType, 'Settlement')
    assert.equal(byLabel('real-child')?.nestingType, undefined)
    assert.equal(byLabel('default-child')?.nestingType, undefined)
  })

  it('labels the strategy of a retry block, and leaves a block without one unlabelled', () => {
    assert.equal(byLabel('with-strategy')?.retryStrategy, 'create_retry_strategy')
    assert.equal(byLabel('default-strategy')?.retryStrategy, undefined)
  })
})

describe('PythonParser the retry strategy of a step (DV-78)', () => {
  it('reads the name in the step\'s own config, custom for a lambda, and nothing when there is none', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'python_step_retry_strategy.py'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.retryStrategy]),
      [
        ['preset', 'RetryPresets.none'],
        ['factory', 'create_retry_strategy'],
        ['inline', 'custom'],
        ['none', undefined],
      ],
    )
  })
})
