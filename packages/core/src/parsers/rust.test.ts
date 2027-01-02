import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RustParser } from './rust.js'

const parser = new RustParser()
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('RustParser', () => {
  it('parses the order_workflow example (named fn entry point)', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    assert.equal(graph.name, 'order_workflow')

    const kinds = graph.nodes.map((n) => n.kind)
    assert.ok(kinds.includes('start'))
    assert.ok(kinds.includes('end'))
    assert.ok(kinds.includes('step'))
    assert.ok(kinds.includes('parallel'))
    assert.ok(kinds.includes('wait'))
    assert.ok(kinds.includes('waitForCallback'))
    assert.ok(kinds.includes('condition'))
  })

  it('extracts step names from the builder chain', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const stepLabels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('ship-order'))
  })

  it('extracts parallel branch names from Branch::new', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'prepare-order')
    assert.ok(parallel.branches)
    assert.equal(parallel.branches.length, 2)

    const branchNames = parallel.branches.map((b) => b.name)
    assert.ok(branchNames.includes('check-inventory'))
    assert.ok(branchNames.includes('reserve-payment'))
  })

  it('extracts max_concurrency from parallel/map', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.maxConcurrency, 2)
  })

  it('extracts wait name', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.ok(wait)
    assert.equal(wait.label, 'warehouse-processing')
  })

  it('extracts wait_for_callback name', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('detects condition nodes', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.condition?.includes('validated.is_some()'))
    assert.equal(condition.thenCount, 1)
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    const nodesWithLines = graph.nodes.filter((n) => n.sourceLine != null)
    assert.ok(nodesWithLines.length >= 5, `Expected at least 5 nodes with source lines, got ${nodesWithLines.length}`)

    const start = graph.nodes.find((n) => n.kind === 'start')
    const end = graph.nodes.find((n) => n.kind === 'end')
    assert.ok(start?.sourceLine, 'Start should have a source line')
    assert.ok(end?.sourceLine, 'End should have a source line')
    assert.ok(end!.sourceLine! > start!.sourceLine!, 'End should follow Start')
    assert.equal(end!.sourceLine, 47, 'End should land on the start of the final if/else expression, not its closing brace')
  })

  it('generates valid edges', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('parses parallel_mixed with BranchSet branches', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_parallel_mixed.rs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'load-order')
    assert.equal(parallel.maxConcurrency, 2)
    assert.deepEqual(parallel.branches?.map((b) => b.name), ['load-profile', 'count-orders'])
  })

  it('extracts custom sub_type labels', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow_config.rs'))

    const step = graph.nodes.find((n) => n.kind === 'step' && n.label === 'charge-payment')
    assert.equal(step?.subType, 'ChargeCard')

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.equal(child?.subType, 'Settlement')

    const callback = graph.nodes.find((n) => n.kind === 'createCallback')
    assert.equal(callback?.subType, 'ManagerApproval')
  })

  it('parses inline closure entry points and combinator calls', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_combinators.rs'))

    const race = graph.nodes.find((n) => n.kind === 'promiseRace')
    assert.ok(race)
    assert.ok((race.branches ?? []).every((b) => b.nodes[0].kind === 'step'))
  })

  it('falls back to the variable name when .name(&var) is not resolvable', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_combinators.rs'))

    const race = graph.nodes.find((n) => n.kind === 'promiseRace')
    assert.ok(race)
    const labels = (race.branches ?? []).flatMap((b) => b.nodes.map((n) => n.label))
    assert.deepEqual(labels, ['name', 'second'])
  })

  it('resolves a local string constant for .name(ident)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_const_name.rs'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.ok(step)
    assert.equal(step.label, 'hello-world')
  })

  it('extracts step semantics and retry strategy', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_const_name.rs'))

    const step = graph.nodes.find((n) => n.kind === 'step')
    assert.ok(step)
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(step.retryStrategy, 'retry_strategy')
  })

  it('throws for non-durable files', () => {
    assert.throws(
      () => parser.parseFile(resolve(examplesDir, 'order_processor.py')),
      /No .*run\(\) entry point/
    )
  })

  it('parses the order_workflow_config example (all primitives + config)', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow_config.rs'))

    const kinds = graph.nodes.map((n) => n.kind)
    for (const expected of ['step', 'map', 'invoke', 'runInChildContext', 'withRetry', 'waitForCondition', 'createCallback', 'promiseRace'] as const) {
      assert.ok(kinds.includes(expected), `Expected kind ${expected}`)
    }
  })

  it('attaches operations inside child contexts', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow_config.rs'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['compute'])
  })

  it('extracts config features from the order_workflow_config example', () => {
    const graph = parser.parseFile(resolve(examplesDir, 'order_workflow_config.rs'))

    const map = graph.nodes.find((n) => n.kind === 'map')
    assert.ok(map)
    assert.equal(map.maxConcurrency, 2)
    assert.ok(map.completionConfig?.includes('toleratedFailures:1'))

    const invoke = graph.nodes.find((n) => n.kind === 'invoke')
    assert.ok(invoke)
    assert.equal(invoke.tenantId, 'tenant-abc-123')
    assert.equal(invoke.target, 'tenant-fulfillment')

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.equal(child.nestingType, 'FLAT')

    const retry = graph.nodes.find((n) => n.kind === 'withRetry')
    assert.ok(retry)
    assert.equal(retry.nestingType, 'FLAT')

    const step = graph.nodes.find((n) => n.label === 'charge-payment')
    assert.ok(step)
    assert.equal(step.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(step.retryStrategy, 'retry_strategy')
  })

  describe('loops', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_loops.rs'))
    const loops = graph.nodes.filter((n) => n.kind === 'loop')

    it('should emit a loop node for for, while and loop statements', () => {
      assert.deepEqual(loops.map((n) => n.loopHeader), ['order in orders.iter()', 'attempt in 0..3', '!done', ''])
    })

    it('should not emit a loop node when the body has no durable calls', () => {
      assert.ok(!graph.nodes.some((n) => n.loopHeader?.includes('ignored')))
    })

    it('should include a nested condition, its branch and the step after it in the body count', () => {
      const orderLoop = loops[0]
      const index = graph.nodes.indexOf(orderLoop)
      const body = graph.nodes.slice(index + 1, index + 1 + (orderLoop.bodyCount ?? 0))

      assert.deepEqual(body.map((n) => n.label), ['validate', 'order == "vip"', 'vip-perk', 'charge'])
    })

    it('should detect literal range counts', () => {
      assert.equal(loops[1].iterations, 3)
      assert.equal(loops[1].label, 'loop: attempt in 0..3 x3')
      assert.equal(loops[0].iterations, undefined)
    })

    it('should handle a labeled while loop and a bare loop', () => {
      assert.equal(loops[2].label, 'loop: !done')
      assert.equal(loops[3].label, 'loop')
    })

    it('should report source lines for the loop and the steps inside it', () => {
      const lines = Object.fromEntries(graph.nodes.map((n) => [n.label, n.sourceLine]))

      assert.equal(loops[0].sourceLine, 8)
      assert.equal(lines['validate'], 9)
      assert.equal(lines['vip-perk'], 11)
      assert.equal(lines['charge'], 13)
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
function edgeLines(graph: ReturnType<RustParser['parseFile']>): string[] {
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

describe('RustParser parallel branches', () => {
  const fixturePath = resolve(fixturesDir, 'rust_named_branches.rs')
  const graph = parser.parseFile(fixturePath)
  const sourceLines = readFileSync(fixturePath, 'utf-8').split('\n')
  const parallel = graph.nodes.find((n) => n.kind === 'parallel')

  it('builds a branch from an async fn referenced by name', () => {
    assert.ok(parallel?.branches)
    assert.deepEqual(parallel.branches.map((b) => b.name), ['stock', 'risk', 'audit'])
    assert.deepEqual(parallel.branches[0].nodes.map((n) => n.label), ['reserve-units', 'confirm-units'])
  })

  it('names a one-line closure step after its own .name and keeps it in the branch', () => {
    assert.deepEqual(parallel?.branches?.[1].nodes.map((n) => n.label), ['score-risk'])
    const top = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.deepEqual(top, ['load-order', 'record'])
  })

  it('takes the parallel label and config from the call itself', () => {
    assert.equal(parallel?.label, 'run-checks')
    assert.equal(parallel?.maxConcurrency, 3)
  })

  it('falls back to a placeholder when a branch function is not in the file', () => {
    assert.equal(parallel?.branches?.[2].nodes.length, 1)
    assert.equal(parallel?.branches?.[2].nodes[0].label, 'audit')
    assert.ok(sourceLines[(parallel?.branches?.[2].nodes[0].sourceLine ?? 1) - 1].includes('external::audit_branch'))
  })

  it('gives branch nodes the line of their durable call', () => {
    for (const branch of parallel?.branches ?? []) {
      for (const node of branch.nodes) {
        assert.ok(node.sourceLine, `${node.label} should have a source line`)
      }
    }
    assert.ok(sourceLines[(parallel?.branches?.[0].nodes[0].sourceLine ?? 1) - 1].includes('.step('))
    assert.ok(sourceLines[(parallel?.branches?.[1].nodes[0].sourceLine ?? 1) - 1].includes('score-risk'))
  })

  it('chains the steps inside a branch and joins every branch at the next step', () => {
    const edges = edgeLines(graph)
    assert.ok(edges.includes('reserve-units -> confirm-units'))
    assert.ok(edges.includes('confirm-units -> record'))
    assert.ok(edges.includes('score-risk -> record'))
    assert.ok(edges.includes('audit -> record'))
  })

  it('shows the real steps of the inline closure branches in the shipped example', () => {
    const example = parser.parseFile(resolve(examplesDir, 'order_workflow.rs'))
    const prepared = example.nodes.find((n) => n.kind === 'parallel')
    assert.deepEqual(prepared?.branches?.map((b) => b.name), ['check-inventory', 'reserve-payment'])
    assert.deepEqual(prepared?.branches?.map((b) => b.nodes.map((n) => n.label)), [['inventory'], ['payment']])
    assert.ok(prepared?.branches?.every((b) => b.nodes.every((n) => n.sourceLine)))
  })

  it('sets the End line at the start of the final expression', () => {
    assert.equal(sourceLines[(graph.nodes[graph.nodes.length - 1].sourceLine ?? 1) - 1].trim(), 'Ok(order)')
    const chains = parser.parseFile(resolve(fixturesDir, 'rust_else_chains.rs'))
    const endLine = chains.nodes[chains.nodes.length - 1].sourceLine ?? 1
    const chainLines = readFileSync(resolve(fixturesDir, 'rust_else_chains.rs'), 'utf-8').split('\n')
    assert.equal(chainLines[endLine - 1].trim(), 'Ok(serde_json::json!({')
  })
})

describe('RustParser if / else if / else', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_else_chains.rs'))
  const edges = edgeLines(graph)

  it('emits one condition per clause, in order', () => {
    const conditions = graph.nodes.filter((n) => n.kind === 'condition').map((n) => n.label)
    assert.deepEqual(conditions, [
      'screening.is_err()',
      'order["tier"] == "gold"',
      'order["total"].as_i64().unwrap_or(0) > 500',
      'order["tier"] == "silver"',
      'not (order["gift"].as_bool().unwrap_or(false))',
      'order["express"].as_bool().unwrap_or(false) && order["paid"].as_bool().unwrap_or(false)',
    ])
  })

  it('sends an early return in an if body to End', () => {
    assert.ok(edges.includes('screening.is_err() -> refund [yes]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('screening.is_err() -> order["tier"] == "gold" [no]'))
  })

  it('reaches the else body through the last condition, and converges on the join step', () => {
    assert.ok(edges.includes('order["tier"] == "silver" -> silver-perk [yes]'))
    assert.ok(edges.includes('order["tier"] == "silver" -> standard [no]'))
    assert.ok(edges.includes('order["tier"] == "gold" -> order["tier"] == "silver" [no]'))
    const join = 'not (order["gift"].as_bool().unwrap_or(false))'
    assert.ok(edges.includes(`silver-perk -> ${join}`))
    assert.ok(edges.includes(`standard -> ${join}`))
  })

  it('rejoins a nested chain after the enclosing chain', () => {
    const join = 'not (order["gift"].as_bool().unwrap_or(false))'
    assert.ok(edges.includes('gold-perk -> order["total"].as_i64().unwrap_or(0) > 500'))
    assert.ok(edges.includes(`gold-bonus -> ${join}`))
    assert.ok(edges.includes(`gold-standard -> ${join}`))
  })

  it('wraps an else in a negated condition when the if body has no durable calls', () => {
    const join = 'order["express"].as_bool().unwrap_or(false) && order["paid"].as_bool().unwrap_or(false)'
    assert.ok(edges.includes('not (order["gift"].as_bool().unwrap_or(false)) -> ship-plain [yes]'))
    assert.ok(edges.includes(`not (order["gift"].as_bool().unwrap_or(false)) -> ${join} [no]`))
    assert.ok(edges.includes(`ship-plain -> ${join}`))
  })

  it('keeps a multi-line condition as one condition and reports its source line', () => {
    const condition = graph.nodes.find((n) => n.label.startsWith('order["express"]'))
    assert.equal(condition?.sourceLine, 39)
  })

  it('does not repeat steps from inside the bodies at the top level', () => {
    const steps = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.equal(new Set(steps).size, steps.length)
  })
})

describe('step semantics names', () => {
  it('shows old and new SDK names the same way and hides the default', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_step_semantics.rs'))

    const steps = graph.nodes.filter((n) => n.kind === 'step')
    assert.deepEqual(
      steps.map((n) => [n.label, n.stepSemantics]),
      [['most-old', 'AtMostOncePerRetry'], ['most-new', 'AtMostOncePerRetry'], ['async', 'AtLeastOnceAsync'], ['least', undefined]],
    )
  })
})

describe('RustParser handler defaults', () => {
  const stepsOf = (file: string) => new Map(
    parser.parseFile(resolve(fixturesDir, file)).nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n]),
  )

  it('applies defaults from a local Options variable, to nested steps too', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_handler_defaults_inline.rs'))
    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    const steps = new Map([...graph.nodes, ...(child?.children ?? [])].filter((n) => n.kind === 'step').map((n) => [n.label, n]))
    assert.equal(steps.get('plain')?.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(steps.get('plain')?.retryStrategy, 'retry_strategy')
    assert.equal(steps.get('nested')?.stepSemantics, 'AtMostOncePerRetry')
    assert.equal(steps.get('nested')?.retryStrategy, 'retry_strategy')
  })

  it('keeps an explicit at-least-once step when the default is at-most-once', () => {
    const step = stepsOf('rust_handler_defaults_inline.rs').get('explicit-default')
    assert.equal(step?.stepSemantics, undefined)
    assert.equal('semanticsExplicit' in (step ?? {}), false)
  })

  it('reads defaults from an inline Options expression', () => {
    assert.equal(stepsOf('rust_handler_defaults_closure.rs').get('only')?.stepSemantics, 'AtLeastOnceAsync')
  })

  it('reads defaults from an options() function (default_step_semantics example)', () => {
    const steps = stepsOf('rust_default_semantics.rs')
    const semantics = [...steps.values()].map((n) => [n.label, n.stepSemantics])
    assert.ok(semantics.some(([, s]) => s === 'AtLeastOnceAsync'))
    assert.deepEqual(semantics.filter(([label]) => label === 'create-key'), [['create-key', undefined]])
  })

  it('reads default_retry_strategy from an options() function; own strategy still set', () => {
    const steps = stepsOf('rust_default_retry_strategy.rs')
    assert.equal(steps.get('no-retry-by-default')?.retryStrategy, 'retry_strategy')
    assert.equal(steps.get('retry-override')?.retryStrategy, 'retry_strategy')
  })

  it('applies no defaults when the handler passes none', () => {
    const steps = stepsOf('rust_step_semantics.rs')
    assert.equal(steps.get('least')?.stepSemantics, undefined)
    assert.equal(steps.get('least')?.retryStrategy, undefined)
  })
})

describe('RustParser retry_strategy_config and pauses', () => {
  const nodes = () => new Map(parser.parseFile(resolve(fixturesDir, 'rust_retry_strategy_config.rs')).nodes.map((n) => [n.label, n]))

  it('detects .retry_strategy_config(..) like .retry_strategy(..)', () => {
    assert.equal(nodes().get('configured')?.retryStrategy, 'retry_strategy')
    assert.equal(nodes().get('configured')?.pauses, undefined)
  })

  it('marks with_pause retry decisions and submitter_on_pause as pausing', () => {
    assert.equal(nodes().get('pausing-decision')?.pauses, true)
    assert.equal(nodes().get('approval')?.pauses, true)
    assert.equal(nodes().get('calm')?.pauses, undefined)
  })

  it('parses the step_on_pause example: retry config, pause_every and on_pause', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_step_on_pause.rs'))
    assert.deepEqual(graph.nodes.map((n) => n.kind), ['start', 'step', 'end'])
    const step = graph.nodes[1]
    assert.equal(step.label, 'call-partner')
    assert.equal(step.retryStrategy, 'retry_strategy')
    assert.equal(step.pauses, true)
  })
})

describe('RustParser pause marks', () => {
  it('marks the step with the hook, not the parallel that holds it', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_parallel_nested_pause.rs'))
    const marked: string[] = []
    const visit = (nodes: typeof graph.nodes): void => {
      for (const node of nodes) {
        if (node.pauses) marked.push(node.label)
        visit(node.children ?? [])
        for (const branch of node.branches ?? []) visit(branch.nodes)
      }
    }
    visit(graph.nodes)
    assert.deepEqual(marked, ['pausing'])
  })
})

describe('RustParser pause_every values', () => {
  it('marks a step only when pause_every is not zero', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_pause_every_values.rs'))
    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === 'step').map((n) => [n.label, n.pauses]),
      [
        ['zero', undefined],
        ['zero-typed', undefined],
        ['three', true],
      ],
    )
  })
})

describe('RustParser combinators', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'combinators.rs'))
  const combinator = (label: string) => {
    const node = graph.nodes.find((n) => n.label === label)
    assert.ok(node, `no node labelled ${label}`)
    return node
  }
  const branchLabels = (label: string) => (combinator(label).branches ?? []).map((b) => b.name)

  it('draws try_join_all as promiseAll with one branch per variable member', () => {
    const node = combinator('run-checks')
    assert.equal(node.kind, 'promiseAll')
    assert.deepEqual(branchLabels('run-checks'), ['check-inventory', 'fraud-screen'])
    assert.ok((node.branches ?? []).every((b) => !b.dynamic && b.nodes.length === 1))
    assert.equal(node.noOperation, undefined)
    assert.equal(node.completionConfig, undefined)
  })

  it('maps join_all, select_ok and race to their kinds', () => {
    assert.equal(combinator('notify-customer').kind, 'promiseAllSettled')
    assert.deepEqual(branchLabels('notify-customer'), ['send-email', 'send-sms', 'send-push'])
    assert.equal(combinator('first-carrier').kind, 'promiseAny')
    assert.deepEqual(branchLabels('first-carrier'), ['book-acme', 'book-globex'])
    assert.equal(combinator('payment-or-timeout').kind, 'promiseRace')
    const kinds = (combinator('payment-or-timeout').branches ?? []).map((b) => b.nodes[0].kind)
    assert.deepEqual(kinds, ['step', 'wait'])
  })

  it('reads members written inline in the argument list', () => {
    const node = combinator('try join all')
    assert.equal(node.kind, 'promiseAll')
    assert.deepEqual(branchLabels('try join all'), ['quote-ground', 'quote-air'])
    const lines = (node.branches ?? []).map((b) => b.nodes[0].sourceLine)
    assert.ok(lines[1]! > lines[0]!)
  })

  it('uses the .name(...) label, or the method name when there is none', () => {
    assert.ok(graph.nodes.some((n) => n.kind === 'promiseAll' && n.label === 'run-checks'))
    assert.ok(graph.nodes.some((n) => n.kind === 'promiseAll' && n.label === 'try join all'))
  })

  it('removes member operations from the main sequence and keeps the order of the rest', () => {
    const labels = graph.nodes.map((n) => n.label)
    for (const member of ['check-inventory', 'fraud-screen', 'quote-ground', 'send-email', 'book-acme', 'charge-card', 'archive-order']) {
      assert.ok(!labels.includes(member), `${member} should only be in a branch`)
    }
    assert.ok(labels.indexOf('log-checks') < labels.indexOf('run-checks'))
    assert.ok(labels.indexOf('validate-order') < labels.indexOf('log-checks'))
  })

  it('reads a map over items as one dynamic branch', () => {
    const reserve = combinator('reserve-all')
    assert.equal(reserve.branches?.length, 1)
    assert.equal(reserve.branches?.[0].dynamic, true)
    assert.equal(reserve.branches?.[0].nodes[0].label, 'reserve-item')
    assert.ok(!graph.nodes.some((n) => n.label === 'reserve-item'))
  })

  it('follows .map(ChildBuilder::spawn) back to the builders it spawns', () => {
    const gather = combinator('gather-fulfillments')
    assert.equal(gather.branches?.length, 1)
    assert.equal(gather.branches?.[0].dynamic, true)
    assert.equal(gather.branches?.[0].nodes[0].kind, 'runInChildContext')
    assert.ok(!graph.nodes.some((n) => n.label === 'fulfill-item'))
  })

  it('reads an inline map passed straight to the combinator', () => {
    const audit = combinator('audit-all')
    assert.equal(audit.kind, 'promiseAllSettled')
    assert.equal(audit.branches?.[0].dynamic, true)
    assert.equal(audit.branches?.[0].nodes[0].label, 'audit-record')
  })

  it('emits tokio::join! as promiseAll with noOperation', () => {
    const joined = combinator('join!')
    assert.equal(joined.kind, 'promiseAll')
    assert.equal(joined.noOperation, true)
    assert.deepEqual(branchLabels('join!'), ['settle-timer', 'reconcile-ledger'])
    assert.equal(joined.branches?.[0].nodes[0].kind, 'wait')
    assert.ok(!graph.nodes.some((n) => n.label === 'settle-timer' || n.label === 'reconcile-ledger'))
  })

  it('sets noOperation only on join!', () => {
    const flagged = graph.nodes.filter((n) => n.noOperation).map((n) => n.label)
    assert.deepEqual(flagged, ['join!', 'started together'])
  })

  it('keeps a combinator without branches when its list is filled by a loop', () => {
    const restockAll = combinator('restock-all')
    assert.equal(restockAll.kind, 'promiseAll')
    assert.equal(restockAll.branches, undefined)
    assert.ok(graph.nodes.some((n) => n.label === 'restock'))
  })

  it('leaves out only the member it cannot resolve', () => {
    assert.deepEqual(branchLabels('wrap-up'), ['archive-order'])
  })

  it('draws spawned handles awaited one by one as started together (DV-3)', () => {
    const labels = graph.nodes.map((n) => n.label)
    assert.ok(!labels.includes('tally-a'))
    assert.ok(!labels.includes('tally-b'))
    const together = combinator('started together')
    assert.equal(together.startedTogether, true)
    assert.deepEqual(branchLabels('started together'), ['tally-a', 'tally-b'])
  })

  it('never drops an operation: every step in the fixture appears once', () => {
    const all: string[] = []
    const walk = (nodes: typeof graph.nodes) => {
      for (const n of nodes) {
        if (n.kind === 'step' || n.kind === 'wait') all.push(n.label)
        for (const b of n.branches ?? []) walk(b.nodes)
      }
    }
    walk(graph.nodes)
    for (const label of ['check-inventory', 'fraud-screen', 'quote-ground', 'quote-air', 'send-push', 'book-globex', 'payment-deadline', 'restock', 'tally-a', 'finish']) {
      assert.equal(all.filter((l) => l === label).length, 1, `${label} appears once`)
    }
  })
})

describe('RustParser combinators over members started in an enclosing block', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_combinator_blocks.rs'))
  const node = (label: string) => {
    const found = [...graph.nodes, ...graph.nodes.flatMap((n) => (n.branches ?? []).flatMap((b) => b.nodes))].find((n) => n.label === label)
    assert.ok(found, `no node labelled ${label}`)
    return found
  }
  const branchLabels = (label: string) => (node(label).branches ?? []).map((b) => b.nodes[0].label)
  const edge = (from: string, to: string) => graph.edges.find((e) => e.from === node(from).id && e.to === node(to).id)
  const topLevel = graph.nodes.filter((n) => n.kind !== 'start' && n.kind !== 'end').map((n) => n.label)

  it('draws a combinator matched on its result with its outer members', () => {
    assert.deepEqual(branchLabels('settle'), ['charge', 'notify'])
    assert.ok(graph.edges.some((e) => e.from === 'node_start' && e.to === node('settle').id))
    // The match on the result is a decision: only the Err arm runs `compensate`.
    assert.ok(edge('notify', 'settle is Err(_)'))
    assert.ok(edge('settle is Err(_)', 'compensate'))
    assert.ok(!topLevel.includes('charge') && !topLevel.includes('notify'))
  })

  it('moves outer members into a combinator inside an if, and keeps the condition counts', () => {
    assert.deepEqual(branchLabels('fulfil'), ['reserve', 'ship'])
    const cond = graph.nodes[graph.nodes.findIndex((n) => n.id === node('fulfil').id) - 1]
    assert.equal(cond.kind, 'condition')
    assert.equal(cond.thenCount, 1)
    assert.equal(cond.thenSkip, undefined)
    const yes = graph.edges.find((e) => e.from === cond.id && e.to === node('fulfil').id)
    assert.ok(yes)
    const no = graph.edges.find((e) => e.from === cond.id && e.to === node('outer-item').id)
    assert.ok(no)
    assert.ok(edge('reserve', 'outer-item') && edge('ship', 'outer-item'))
  })

  it('resolves a shadowed variable to the nearest declaration', () => {
    assert.deepEqual(branchLabels('shadowed'), ['inner-item', 'other'])
    assert.ok(topLevel.includes('outer-item'))
  })

  it('leaves a member started in a loop and combined after it unresolved', () => {
    assert.equal(node('after-loop').branches, undefined)
    const loop = graph.nodes.find((n) => n.kind === 'loop')
    assert.ok(loop)
    assert.equal(loop.bodyCount, 1)
    assert.ok(graph.edges.some((e) => e.from === loop.id && e.to === node('after-loop').id))
  })

  it('mixes an outer member with an inline one', () => {
    assert.deepEqual(branchLabels('mixed'), ['audit', 'inline'])
    assert.ok(!topLevel.includes('audit'))
    assert.ok(graph.edges.some((e) => e.from === node('audit').id && e.to === 'node_end'))
  })
})

describe('RustParser conditions that are not the workflow\'s (DV-22)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_step_checks.rs'))

  it('draws no condition for an if inside a step, a retry or wait strategy, or a condition check', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'validate-order', 'charge', 'audit', 'poll-status', 'status == "failed"', 'ship', 'End',
    ])
  })

  it('draws no condition for a strategy closure kept in a variable', () => {
    assert.ok(!graph.nodes.some((node) => node.label.includes('attempt')))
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

describe('RustParser continue and break in a loop (DV-23)', () => {
  it('draws a guard that continues as skipping the rest of the body', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_skip.rs'))
    const edges = edgeLines(graph)
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start', 'loop: record in &batch.records', 'validate', 'validation.skip', 'enrich', 'notify',
      'loop: i in 0..batch.pages', 'fetch-page', 'page.is_last', 'store-page', 'End',
    ])
    assert.ok(edges.includes('validation.skip -> loop: record in &batch.records [yes]'), edges.join('\n'))
    assert.ok(edges.includes('validation.skip -> enrich [no]'))
    assert.ok(!edges.includes('validation.skip -> End [yes]'))
    const guard = graph.nodes.find((node) => node.label === 'validation.skip')
    assert.equal(graph.edges.find((edge) => edge.from === guard?.id && edge.label === 'yes')?.style, 'back')
  })

  it('draws a break as leaving the loop', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_skip.rs'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('page.is_last -> End [yes]'), edges.join('\n'))
    assert.ok(edges.includes('page.is_last -> store-page [no]'))
  })

  it('sends a branch that ends with continue back to its loop, in a labeled loop too', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_jump_branch.rs'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('archive -> loop: record in &batch.records [next]'), edges.join('\n'))
    assert.ok(!edges.includes('archive -> End'))
    assert.ok(edges.includes('part.empty -> loop: part in &record.parts [yes]'))
    assert.ok(edges.includes('loop: part in &record.parts -> index [done]'))
  })

  it('reads break and continue in a bare loop', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_match_guards.rs'))
    const edges = edgeLines(graph)
    assert.ok(edges.includes('item.done -> try-charge [yes]'), edges.join('\n'))
    assert.ok(edges.includes('item.skip -> loop [yes]'))
    assert.ok(edges.includes('item.skip -> handle [no]'))
  })
})

describe('RustParser error handling and match (DV-24)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_errors.rs'))
  const edges = edgeLines(graph)

  it('draws the operation in the header of an if let before its condition', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label).slice(0, 5), [
      'Start', 'reserve', 'charge', 'let Err(error) = charge', 'release-inventory',
    ])
    assert.ok(edges.includes('charge -> let Err(error) = charge'), edges.join('\n'))
  })

  it('draws a closure that only the error branch calls on that branch', () => {
    assert.ok(edges.includes('let Err(error) = charge -> release-inventory [yes]'))
    assert.ok(edges.includes('let Err(error) = charge -> await-approval [no]'))
    assert.ok(edges.includes('release-inventory -> End'))
    assert.ok(!edges.includes('Start -> release-inventory'))
  })

  it('draws each match arm as a condition, not as a sequence', () => {
    assert.ok(edges.includes('approval is Ok(decision) if decision == "approved" -> ship [yes]'), edges.join('\n'))
    assert.ok(edges.includes('approval is Ok(decision) if decision == "approved" -> approval is Ok(_) [no]'))
    assert.ok(edges.includes('ship -> close'))
    assert.ok(edges.includes('approval is Ok(_) -> refund [yes]'))
    assert.ok(edges.includes('refund -> End'))
    assert.ok(edges.includes('approval is Err(_) -> escalate [yes]'))
    assert.ok(edges.includes('approval is Err(_) -> close [no]'))
    assert.ok(edges.includes('escalate -> close'))
  })

  it('draws no decision for an Err arm that only passes the error on, and one for an Err arm that answers', () => {
    const guards = parser.parseFile(resolve(fixturesDir, 'rust_match_guards.rs'))
    const labels = guards.nodes.map((node) => node.label)
    assert.ok(!labels.some((label) => label.includes('serde_json')))
    assert.ok(!labels.some((label) => label.includes('validate(')))
    assert.ok(labels.includes('parse(&event) is Err(_)'))
    const edges = edgeLines(guards)
    assert.ok(edges.includes('parse(&event) is Err(_) -> End [yes]'))
    assert.ok(edges.includes('try-charge -> try-charge is Err(_)'))
    assert.ok(edges.includes('try-charge is Err(_) -> refund [yes]'))
  })
})

describe('RustParser an operation in an if or match expression (DV-27)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_if_expression.rs'))
  const edges = edgeLines(graph)

  it('draws the operation of a branch as conditional', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), [
      'Start',
      'not (let Some(id) = event.id.clone())', 'generate-order-id',
      'event.express', 'label-express',
      'event.tier.as_str() is "gold"', 'price-gold',
      'event.tier.as_str() is not "gold" | "silver"', 'price-default',
      'ship', 'End',
    ])
    assert.ok(edges.includes('not (let Some(id) = event.id.clone()) -> generate-order-id [yes]'), edges.join('\n'))
    assert.ok(edges.includes('not (let Some(id) = event.id.clone()) -> event.express [no]'))
    assert.ok(edges.includes('event.express -> label-express [yes]'))
    assert.ok(edges.includes('event.express -> event.tier.as_str() is "gold" [no]'))
  })

  it('leaves out the operation for a value that another arm handles', () => {
    assert.ok(edges.includes('event.tier.as_str() is not "gold" | "silver" -> price-default [yes]'))
    assert.ok(edges.includes('event.tier.as_str() is not "gold" | "silver" -> ship [no]'))
    assert.ok(edges.includes('price-gold -> ship'))
  })
})

describe('RustParser operations started together (DV-3)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_started_together.rs'))
  const groups = graph.nodes.filter((n) => n.startedTogether)
  const branchNames = (node: { branches?: { name: string }[] }) => (node.branches ?? []).map((b) => b.name)
  const edgePairs = (g: typeof graph) => g.edges.map((e) => `${e.from}>${e.to}`)
  const labelOf = (id: string) => graph.nodes.find((n) => n.id === id)?.label

  it('draws two child contexts started one after another as one started together node', () => {
    const node = groups[0]
    assert.equal(node.kind, 'promiseAll')
    assert.equal(node.label, 'started together')
    assert.equal(node.noOperation, true)
    assert.equal(node.startedTogether, true)
    assert.deepEqual(branchNames(node), ['payment-workflow', 'inventory-workflow'])
    assert.ok((node.branches ?? []).every((b) => !b.dynamic && b.nodes.length === 1 && b.nodes[0].kind === 'runInChildContext'))
    assert.deepEqual(node.branches?.[0].nodes[0].children?.map((c) => c.label), ['charge-card'])
    assert.equal(node.sourceLine, 13)
  })

  it('puts the node where the first one starts and takes the operations out of the sequence', () => {
    const top = graph.nodes.map((n) => n.label)
    assert.deepEqual(top.slice(0, 5), ['Start', 'prepare', 'started together', 'started together', 'audit'])
    for (const member of ['payment-workflow', 'inventory-workflow', 'fetch-quote', 'cool-down', 'score-risk', 'ship', 'notify']) {
      assert.ok(!top.includes(member), `${member} should only be in a branch`)
    }
  })

  it('groups a step, a wait and an invoke', () => {
    const node = groups[1]
    assert.deepEqual(branchNames(node), ['fetch-quote', 'cool-down', 'score-risk'])
    assert.deepEqual((node.branches ?? []).map((b) => b.nodes[0].kind), ['step', 'wait', 'invoke'])
    assert.equal(node.branches?.[2].nodes[0].target, 'risk-scorer')
  })

  it('keeps one operation started early and awaited late alone as a plain node', () => {
    const audit = graph.nodes.find((n) => n.label === 'audit')
    assert.equal(audit?.kind, 'step')
    assert.ok(graph.nodes.some((n) => n.label === 'record'))
    assert.ok(!groups.some((g) => branchNames(g).includes('audit')))
  })

  it('does not draw an operation twice when a combinator takes it', () => {
    const joined = graph.nodes.find((n) => n.label === 'join!')
    assert.deepEqual(branchNames(joined ?? {}), ['left', 'right'])
    assert.equal(joined?.startedTogether, undefined)
    assert.ok(!groups.some((g) => branchNames(g).some((name) => ['left', 'right', 'extra'].includes(name))))
    assert.equal(graph.nodes.filter((n) => n.label === 'extra').length, 1)
  })

  it('draws an operation between the starts and the awaits in sequence after the group', () => {
    const node = groups[2]
    assert.deepEqual(branchNames(node), ['ship', 'notify'])
    const top = graph.nodes.map((n) => n.id)
    assert.equal(labelOf(top[top.indexOf(node.id) + 1]), 'meanwhile')
  })

  it('draws a started together group inside a child context', () => {
    const fulfil = graph.nodes.find((n) => n.label === 'fulfil')
    assert.equal(fulfil?.children?.length, 1)
    const inner = fulfil?.children?.[0]
    assert.equal(inner?.startedTogether, true)
    assert.deepEqual(branchNames(inner ?? {}), ['inner-a', 'inner-b'])
  })

  it('leaves an operation that is awaited inside a branch as it is', () => {
    const top = graph.nodes.map((n) => n.label)
    assert.ok(top.includes('maybe-a') && top.includes('maybe-b'))
    assert.equal(groups.length, 3)
  })

  it('wires the edges through each group', () => {
    const all: { id: string; label: string }[] = []
    const collect = (list: typeof graph.nodes): void => {
      for (const n of list) {
        all.push(n)
        collect(n.children ?? [])
        for (const b of n.branches ?? []) collect(b.nodes)
      }
    }
    collect(graph.nodes)
    const id = (label: string) => all.find((n) => n.label === label)?.id ?? `missing ${label}`
    const first = groups[0].id
    const second = groups[1].id
    const third = groups[2].id
    assert.deepEqual(edgePairs(graph), [
      `node_start>${id('prepare')}`,
      `${id('prepare')}>${first}`,
      `${first}>${id('payment-workflow')}`,
      `${id('payment-workflow')}>${second}`,
      `${first}>${id('inventory-workflow')}`,
      `${id('inventory-workflow')}>${second}`,
      `${second}>${id('fetch-quote')}`,
      `${id('fetch-quote')}>${id('audit')}`,
      `${second}>${id('cool-down')}`,
      `${id('cool-down')}>${id('audit')}`,
      `${second}>${id('score-risk')}`,
      `${id('score-risk')}>${id('audit')}`,
      `${id('audit')}>${id('record')}`,
      `${id('record')}>${id('extra')}`,
      `${id('extra')}>${id('join!')}`,
      `${id('join!')}>${id('left')}`,
      `${id('left')}>${third}`,
      `${id('join!')}>${id('right')}`,
      `${id('right')}>${third}`,
      `${third}>${id('ship')}`,
      `${id('ship')}>${id('meanwhile')}`,
      `${third}>${id('notify')}`,
      `${id('notify')}>${id('meanwhile')}`,
      `${id('meanwhile')}>${id('fulfil')}`,
      `${id('fulfil')}>${id('maybe-a')}`,
      `${id('maybe-a')}>${id('maybe-b')}`,
      `${id('maybe-b')}>${id('finish')}`,
      `${id('finish')}>node_end`,
    ])
  })
})

describe('RustParser tokio::try_join! (DV-39)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_try_join.rs'))

  it('draws try_join! as a combinator with one branch per handle', () => {
    const joined = graph.nodes.find((n) => n.label === 'try_join!')
    assert.equal(joined?.kind, 'promiseAll')
    assert.equal(joined?.noOperation, true)
    assert.deepEqual(joined?.branches?.map((b) => b.nodes.map((n) => n.label)), [['charge-card'], ['reserve-stock']])
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'try_join!', 'confirm-order', 'End'])
  })
})

describe('RustParser a guard between operations started together (DV-3)', () => {
  it('starts a new group after a condition, since the operations after it may not run', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_started_guard.rs'))
    const shape = graph.nodes.map((n) => n.startedTogether ? `together[${n.branches?.map((b) => b.nodes[0].label).join(',')}]` : `${n.kind}:${n.label}`)
    assert.deepEqual(shape.slice(1, 4), ['step:audit', shape[2], 'together[charge,reserve]'])
    assert.equal(graph.nodes[2].kind, 'condition')
  })
})
