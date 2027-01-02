import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RustParser } from './rust.js'

const parser = new RustParser()
const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('RustParser', () => {
  it('parses the order_workflow example (named fn entry point)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    assert.equal(graph.name, 'rust_order_workflow_old')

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
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    const stepLabels = graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label)
    assert.ok(stepLabels.includes('validate-order'))
    assert.ok(stepLabels.includes('ship-order'))
  })

  it('extracts parallel branch names from Branch::new', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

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
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.maxConcurrency, 2)
  })

  it('extracts wait name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    const wait = graph.nodes.find((n) => n.kind === 'wait')
    assert.ok(wait)
    assert.equal(wait.label, 'warehouse-processing')
  })

  it('extracts wait_for_callback name', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    const callback = graph.nodes.find((n) => n.kind === 'waitForCallback')
    assert.ok(callback)
    assert.equal(callback.label, 'manager-approval')
  })

  it('detects condition nodes', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    const condition = graph.nodes.find((n) => n.kind === 'condition')
    assert.ok(condition)
    assert.ok(condition.condition?.includes('validated.is_some()'))
    assert.equal(condition.thenCount, 1)
  })

  it('includes source line numbers', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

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
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))

    assert.ok(graph.edges.length > 0)

    const startEdges = graph.edges.filter((e) => e.from === 'node_start')
    assert.equal(startEdges.length, 1)

    const endEdges = graph.edges.filter((e) => e.to === 'node_end')
    assert.ok(endEdges.length >= 1)
  })

  it('parses parallel_mixed with BranchSet branches', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_parallel_mixed_old.rs'))

    const parallel = graph.nodes.find((n) => n.kind === 'parallel')
    assert.ok(parallel)
    assert.equal(parallel.label, 'load-order')
    assert.equal(parallel.maxConcurrency, 2)
    assert.deepEqual(parallel.branches?.map((b) => b.name), ['load-profile', 'count-orders'])
  })

  it('extracts custom sub_type labels', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_config_old.rs'))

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
      () => parser.parseFile(resolve(fixturesDir, 'order_processor_old.py')),
      /No .*run\(\) entry point/
    )
  })

  it('parses the order_workflow_config example (all primitives + config)', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_config_old.rs'))

    const kinds = graph.nodes.map((n) => n.kind)
    for (const expected of ['step', 'map', 'invoke', 'runInChildContext', 'withRetry', 'waitForCondition', 'createCallback', 'promiseRace'] as const) {
      assert.ok(kinds.includes(expected), `Expected kind ${expected}`)
    }
  })

  it('attaches operations inside child contexts', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_config_old.rs'))

    const child = graph.nodes.find((n) => n.kind === 'runInChildContext')
    assert.ok(child)
    assert.deepEqual(child.children?.map((n) => n.label), ['compute'])
  })

  it('extracts config features from the order_workflow_config example', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_config_old.rs'))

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
    const example = parser.parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))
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

  it('draws a list filled by a loop as one dynamic branch (DV-58)', () => {
    const restockAll = combinator('restock-all')
    assert.equal(restockAll.kind, 'promiseAll')
    assert.deepEqual(restockAll.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['restock', true, ['restock']]])
    assert.equal(graph.nodes.filter((n) => n.label === 'restock').length, 0)
    assert.ok(!graph.nodes.some((n) => n.kind === 'loop'))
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
  const allLabels = (): string[] => {
    const out: string[] = []
    const walk = (list: typeof graph.nodes): void => {
      for (const n of list) {
        out.push(n.label)
        walk(n.children ?? [])
        for (const b of n.branches ?? []) walk(b.nodes)
      }
    }
    walk(graph.nodes)
    return out
  }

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
    assert.deepEqual(top.slice(0, 6), ['Start', 'prepare', 'started together', 'started together', 'started together', 'started together'])
    for (const member of ['payment-workflow', 'inventory-workflow', 'fetch-quote', 'cool-down', 'score-risk', 'audit', 'record', 'extra', 'join!', 'ship', 'notify']) {
      assert.ok(!top.includes(member), `${member} should only be in a branch`)
    }
  })

  it('groups a step, a wait and an invoke', () => {
    const node = groups[1]
    assert.deepEqual(branchNames(node), ['fetch-quote', 'cool-down', 'score-risk'])
    assert.deepEqual((node.branches ?? []).map((b) => b.nodes[0].kind), ['step', 'wait', 'invoke'])
    assert.equal(node.branches?.[2].nodes[0].target, 'risk-scorer')
  })

  it('draws one operation started early and the step before its await side by side (DV-68)', () => {
    const node = groups[2]
    assert.equal(node.label, 'started together')
    assert.deepEqual(branchNames(node), ['audit', 'record'])
    assert.deepEqual((node.branches ?? []).map((b) => b.nodes.map((n) => n.label)), [['audit'], ['record']])
    assert.equal(node.sourceLine, 39)
    assert.ok(!graph.nodes.some((n) => n.label === 'audit' || n.label === 'record'))
  })

  it('does not draw an operation twice when a combinator takes it', () => {
    const node = groups[3]
    const joined = node.branches?.[1].nodes[0]
    assert.equal(joined?.label, 'join!')
    assert.equal(joined?.startedTogether, undefined)
    assert.deepEqual(branchNames(joined ?? {}), ['left', 'right'])
    assert.ok(!groups.some((g) => branchNames(g).some((name) => ['left', 'right'].includes(name))))
    assert.equal(allLabels().filter((label) => label === 'left').length, 1)
    assert.equal(allLabels().filter((label) => label === 'extra').length, 1)
    // The combinator runs while `extra` runs, so the two are one group (DV-68).
    assert.deepEqual(branchNames(node), ['extra', 'join!'])
  })

  it('draws an operation between the starts and the awaits as one more branch (DV-50)', () => {
    const node = groups[4]
    assert.deepEqual(branchNames(node), ['ship', 'notify', 'meanwhile'])
    assert.deepEqual(node.branches?.[2].nodes.map((n) => n.label), ['meanwhile'])
    const top = graph.nodes.map((n) => n.label)
    assert.ok(!top.includes('meanwhile'))
    assert.equal(labelOf(graph.nodes[graph.nodes.indexOf(node) + 1].id), 'fulfil')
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
    assert.equal(groups.length, 5)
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
    const fourth = groups[3].id
    const fifth = groups[4].id
    assert.deepEqual(edgePairs(graph), [
      `node_start>${id('prepare')}`,
      `${id('prepare')}>${first}`,
      `${first}>${id('payment-workflow')}`,
      `${id('payment-workflow')}>${second}`,
      `${first}>${id('inventory-workflow')}`,
      `${id('inventory-workflow')}>${second}`,
      `${second}>${id('fetch-quote')}`,
      `${id('fetch-quote')}>${third}`,
      `${second}>${id('cool-down')}`,
      `${id('cool-down')}>${third}`,
      `${second}>${id('score-risk')}`,
      `${id('score-risk')}>${third}`,
      `${third}>${id('audit')}`,
      `${id('audit')}>${fourth}`,
      `${third}>${id('record')}`,
      `${id('record')}>${fourth}`,
      `${fourth}>${id('extra')}`,
      `${id('extra')}>${fifth}`,
      `${fourth}>${id('join!')}`,
      `${id('join!')}>${id('left')}`,
      `${id('left')}>${fifth}`,
      `${id('join!')}>${id('right')}`,
      `${id('right')}>${fifth}`,
      `${fifth}>${id('ship')}`,
      `${id('ship')}>${id('fulfil')}`,
      `${fifth}>${id('notify')}`,
      `${id('notify')}>${id('fulfil')}`,
      `${fifth}>${id('meanwhile')}`,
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

/** Like `edgeLines`, with a number after a label that more than one node has (`pack#1`, `pack#2`). */
function edgeNames(graph: ReturnType<RustParser['parseFile']>): string[] {
  const all: { id: string; label: string }[] = []
  const collect = (list: typeof graph.nodes): void => {
    for (const node of list) {
      all.push(node)
      for (const branch of node.branches ?? []) collect(branch.nodes)
    }
  }
  collect(graph.nodes)
  const names = new Map<string, string>()
  const seen = new Map<string, number>()
  for (const node of all) {
    const count = all.filter((other) => other.label === node.label).length
    const index = (seen.get(node.label) ?? 0) + 1
    seen.set(node.label, index)
    names.set(node.id, count > 1 ? `${node.label}#${index}` : node.label)
  }
  return graph.edges.map((edge) => `${names.get(edge.from)} -> ${names.get(edge.to)}${edge.label ? ` [${edge.label}]` : ''}${edge.style === 'back' ? ' (back)' : ''}`)
}

describe('RustParser labeled continue and break (DV-52)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_labeled_jumps.rs'))

  it('draws the guards and the branch that jump to the outer loop', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'loop: record in &batch.records', 'open-record', 'loop: part in &record.parts', 'part.corrupt', 'part.last',
      'part.flagged', 'report-part', 'upload-part', 'close-record', 'finish', 'End',
    ])
  })

  it('sends continue \'records to the outer loop, break \'records to what follows it, and leaves the inner loop done edge alone', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> loop: record in &batch.records',
      'loop: record in &batch.records -> open-record',
      'loop: record in &batch.records -> finish [done]',
      'open-record -> loop: part in &record.parts',
      'loop: part in &record.parts -> part.corrupt',
      'loop: part in &record.parts -> close-record [done]',
      'part.corrupt -> loop: record in &batch.records [yes] (back)',
      'part.corrupt -> part.last [no]',
      'part.last -> finish [yes]',
      'part.last -> part.flagged [no]',
      'part.flagged -> report-part [yes]',
      'part.flagged -> upload-part [no]',
      'report-part -> loop: record in &batch.records [next] (back)',
      'upload-part -> loop: part in &record.parts [next] (back)',
      'close-record -> loop: record in &batch.records [next] (back)',
      'finish -> End',
    ])
    const back = graph.edges.filter((edge) => edge.style === 'back').length
    assert.equal(back, 4)
  })

  it('draws a labeled jump from a match arm, in a bare loop with labels', () => {
    const arms = parser.parseFile(resolve(fixturesDir, 'rust_match_labeled.rs'))
    assert.deepEqual(edgeNames(arms), [
      'Start -> loop',
      'loop -> loop: row in &ev.rows',
      'loop -> finish [done]',
      'loop: row in &ev.rows -> loop: cell in &row.cells',
      'loop: row in &ev.rows -> ev.done [done]',
      'loop: cell in &row.cells -> cell.kind is Kind::Skip',
      'loop: cell in &row.cells -> store-row [done]',
      'cell.kind is Kind::Skip -> loop: row in &ev.rows [yes] (back)',
      'cell.kind is Kind::Skip -> cell.kind is Kind::Stop [no]',
      'cell.kind is Kind::Stop -> finish [yes]',
      'cell.kind is Kind::Stop -> cell.kind is Kind::Retry [no]',
      'cell.kind is Kind::Retry -> requeue [yes]',
      'cell.kind is Kind::Retry -> store-cell [no]',
      'requeue -> loop [next] (back)',
      'store-cell -> loop: cell in &row.cells [next] (back)',
      'store-row -> loop: row in &ev.rows [next] (back)',
      'ev.done -> finish [yes]',
      'ev.done -> next-page [no]',
      'next-page -> loop [next] (back)',
      'finish -> End',
    ])
  })

  it('draws a labeled jump in a parallel branch, in a child context, and one that ends a parallel or a race (round 2)', () => {
    const round2 = parser.parseFile(resolve(fixturesDir, 'rust_labeled_round2.rs'))
    assert.deepEqual(round2.nodes.map((n) => n.label), [
      'Start', 'loop: page in &batch.pages', 'open-page', 'loop: item in &page.items', 'item.stop', 'item.fan_out', 'fan-out',
      'item.race', 'fastest', 'store-item', 'clean-up', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(round2), [
      'Start -> loop: page in &batch.pages',
      'loop: page in &batch.pages -> open-page',
      'loop: page in &batch.pages -> clean-up [done]',
      'open-page -> loop: item in &page.items',
      'loop: item in &page.items -> item.stop',
      'loop: item in &page.items -> loop: page in &batch.pages [done] (back)',
      'item.stop -> clean-up [yes]',
      'item.stop -> item.fan_out [no]',
      'item.fan_out -> fan-out [yes]',
      'item.fan_out -> item.race [no]',
      'fan-out -> left-step [left]',
      'left-step -> loop: page in &batch.pages [next] (back)',
      'fan-out -> right-step [right]',
      'right-step -> loop: page in &batch.pages [next] (back)',
      'item.race -> fastest [yes]',
      'item.race -> store-item [no]',
      'fastest -> first',
      'first -> clean-up [break]',
      'fastest -> second',
      'second -> clean-up [break]',
      'store-item -> loop: item in &page.items [next] (back)',
      'clean-up -> finish',
      'finish -> End',
    ])
    const jumps = (node: { loopJump?: string; jumpDepth?: number; exits?: boolean }) => [node.loopJump, node.jumpDepth, node.exits]
    assert.deepEqual(jumps(round2.nodes.find((n) => n.label === 'fan-out') as never), ['continue', 1, true])
    assert.deepEqual(jumps(round2.nodes.find((n) => n.label === 'fastest') as never), ['break', 1, true])
    // The loops of a child context keep their own flags (a child's inside has no edges).
    const child = round2.nodes.find((n) => n.label === 'clean-up')
    assert.deepEqual(child?.children?.map((n) => n.label), ['loop: row in &batch.rows', 'loop: cell in &row.cells', 'cell.bad', 'clean-cell'])
    const bad = child?.children?.find((n) => n.label === 'cell.bad')
    assert.deepEqual([bad?.thenExits, bad?.loopJump, bad?.jumpDepth], [true, 'continue', 1])
  })

  it('keeps a jump to the innermost loop, labeled or not, as it was', () => {
    const jumps = parser.parseFile(resolve(fixturesDir, 'rust_loop_jump_branch.rs'))
    assert.ok(edgeLines(jumps).includes('part.empty -> loop: part in &record.parts [yes]'))
  })
})

describe('RustParser a branch that ends with return or continue (DV-48, DV-54)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_branch_ends.rs'))

  it('draws each way out of a branch that ends with an if, a loop, then return or continue', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'loop: record in &batch.records', 'record.kind == "skip"', 'record.audited', 'audit-skipped', 'record.ready', 'process', 'index',
      'batch.dry_run', 'loop: row in &batch.rows', 'preview', 'batch.partial', 'batch.notify', 'notify', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(graph), [
      'Start -> loop: record in &batch.records',
      'loop: record in &batch.records -> record.kind == "skip"',
      'loop: record in &batch.records -> batch.dry_run [done]',
      'record.kind == "skip" -> record.audited [yes]',
      'record.kind == "skip" -> record.ready [no]',
      'record.audited -> audit-skipped [yes]',
      'record.audited -> loop: record in &batch.records [no] (back)',
      'audit-skipped -> loop: record in &batch.records [next] (back)',
      'record.ready -> process [yes]',
      'record.ready -> loop: record in &batch.records [no] (back)',
      'process -> index',
      'index -> loop: record in &batch.records [next] (back)',
      'batch.dry_run -> loop: row in &batch.rows [yes]',
      'batch.dry_run -> batch.partial [no]',
      'loop: row in &batch.rows -> preview',
      'loop: row in &batch.rows -> End [done]',
      'preview -> loop: row in &batch.rows [next] (back)',
      'batch.partial -> batch.notify [yes]',
      'batch.partial -> finish [no]',
      'batch.notify -> notify [yes]',
      'batch.notify -> End [no]',
      'notify -> End',
      'finish -> End',
    ])
  })

  it('goes back to the loop from an else that only continues', () => {
    assert.ok(edgeNames(graph).includes('record.ready -> loop: record in &batch.records [no] (back)'))
    assert.ok(!edgeNames(graph).includes('record.ready -> End [no]'))
  })
})

describe('RustParser an operation on the right of && or || (DV-53)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_short_circuit.rs'))

  it('draws the operation after a condition on the left', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'start', 'event.auto_approve', 'check-policy', 'not (event.cached.is_some())', 'fetch-fresh',
      'event.vip', 'check-vip', 'event.vip && check-vip', 'perk', 'total', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(graph), [
      'Start -> start',
      'start -> event.auto_approve',
      'event.auto_approve -> check-policy [yes]',
      'event.auto_approve -> not (event.cached.is_some()) [no]',
      'check-policy -> not (event.cached.is_some())',
      'not (event.cached.is_some()) -> fetch-fresh [yes]',
      'not (event.cached.is_some()) -> event.vip [no]',
      'fetch-fresh -> event.vip',
      'event.vip -> check-vip [yes]',
      'event.vip -> event.vip && check-vip [no]',
      'check-vip -> event.vip && check-vip',
      'event.vip && check-vip -> perk [yes]',
      'event.vip && check-vip -> total [no]',
      'perk -> total',
      'total -> finish',
      'finish -> End',
    ])
  })

  it('draws no condition for a closure with no parameters or a reference', () => {
    assert.ok(!graph.nodes.some((n) => n.label.includes('compensate') || n.label.includes('total >')))
    assert.equal(graph.nodes.filter((n) => n.kind === 'condition').length, 4)
  })
})

describe('RustParser helper functions and match arms (DV-56)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_helper_functions.rs'))

  it('draws a helper where it is called, and the helpers that match arms call', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'validate', 'reserve', 'not (order.prepaid)', 'capture',
      'order.kind is Kind::Physical', 'pack', 'pickup-window',
      'order.kind is Kind::Digital', 'send-link',
      'order.kind is Kind::Gift', 'wrap', 'pack', 'pickup-window',
      'record', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(graph), [
      'Start -> validate',
      'validate -> reserve',
      'reserve -> not (order.prepaid)',
      'not (order.prepaid) -> capture [yes]',
      'not (order.prepaid) -> order.kind is Kind::Physical [no]',
      'capture -> order.kind is Kind::Physical',
      'order.kind is Kind::Physical -> pack#1 [yes]',
      'order.kind is Kind::Physical -> order.kind is Kind::Digital [no]',
      'pack#1 -> pickup-window#1',
      'pickup-window#1 -> record',
      'order.kind is Kind::Digital -> send-link [yes]',
      'order.kind is Kind::Digital -> order.kind is Kind::Gift [no]',
      'send-link -> record',
      'order.kind is Kind::Gift -> wrap [yes]',
      'order.kind is Kind::Gift -> record [no]',
      'wrap -> pack#2',
      'pack#2 -> pickup-window#2',
      'pickup-window#2 -> record',
      'record -> finish',
      'finish -> End',
    ])
  })

  it('reads a helper once each time it is called, and stops a helper that calls itself', () => {
    assert.equal(graph.nodes.filter((n) => n.label === 'pack').length, 2)
    assert.equal(graph.nodes.filter((n) => n.label === 'record').length, 1)
  })

  it('reads a return inside a helper as the end of the helper, not of the run', () => {
    const reserve = graph.nodes.find((n) => n.label === 'reserve')
    assert.equal(reserve?.exits, undefined)
    assert.ok(graph.nodes.some((n) => n.label === 'capture'))
    assert.ok(!edgeNames(graph).some((edge) => edge.endsWith('-> End') && !edge.startsWith('finish')))
  })

  it('draws an early return in a helper as a branch that rejoins after the call (DV-56)', () => {
    const returns = parser.parseFile(resolve(fixturesDir, 'rust_helper_returns.rs'))
    assert.deepEqual(returns.nodes.map((n) => n.label), [
      'Start', 'validate', 'reserve', 'not (order.prepaid)', 'order.on_account', 'invoice', 'capture', 'receipt',
      'order.express', 'email', 'let Some(address) = order.address.as_ref()', 'store', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(returns), [
      'Start -> validate',
      'validate -> reserve',
      'reserve -> not (order.prepaid)',
      'not (order.prepaid) -> order.on_account [yes]',
      'not (order.prepaid) -> order.express [no]',
      'order.on_account -> invoice [yes]',
      'order.on_account -> capture [no]',
      'invoice -> order.express',
      'capture -> receipt',
      'receipt -> order.express',
      'order.express -> email [yes]',
      'order.express -> let Some(address) = order.address.as_ref() [no]',
      'email -> let Some(address) = order.address.as_ref()',
      'let Some(address) = order.address.as_ref() -> store [yes]',
      'let Some(address) = order.address.as_ref() -> finish [no]',
      'store -> finish',
      'finish -> End',
    ])
    // No helper return ends the run.
    assert.ok(!edgeNames(returns).some((edge) => edge.endsWith('-> End') && !edge.startsWith('finish')))
    // A return as the last statement of a helper draws nothing.
    assert.ok(!returns.nodes.some((n) => n.label.includes('QUIET')))
  })

  it('draws a return nested in an inner if, a match arm or a guard as leaving the helper (DV-56)', () => {
    const leaves = parser.parseFile(resolve(fixturesDir, 'rust_helper_leaves.rs'))
    assert.deepEqual(leaves.nodes.map((n) => n.label), [
      'Start', 'validate', 'reserve', 'order.express', 'rush', 'order.blocked', 'release', 'order.cancelled', 'dispatch',
      'order.invalid', 'capture', 'log', 'order.flagged', 'escalate', 'order.frozen', 'review', 'close',
      'order.kind is Kind::Gift', 'wrap', 'order.kind is Kind::Bulk', 'ship', 'finish', 'End',
    ])
    assert.deepEqual(edgeNames(leaves), [
      'Start -> validate',
      'validate -> reserve',
      'reserve -> order.express',
      'order.express -> rush [yes]',
      'order.express -> order.invalid [no]',
      'rush -> order.blocked',
      // A nested branch with work, and a nested guard: both leave `settle`, and the run goes on with `audit`.
      'order.blocked -> release [yes]',
      'order.blocked -> order.cancelled [no]',
      'release -> log',
      'order.cancelled -> log [yes]',
      'order.cancelled -> dispatch [no]',
      'dispatch -> order.invalid',
      // `settle(..).await?` passes its error on: an `Err` return ends the run.
      'order.invalid -> End [yes]',
      'order.invalid -> capture [no]',
      'capture -> log',
      'log -> order.flagged',
      'order.flagged -> escalate [yes]',
      'order.flagged -> close [no]',
      'escalate -> order.frozen',
      // `let audited = audit(..).await;` keeps its result: `bail!` leaves `audit`, and the run goes on with `pick`.
      'order.frozen -> order.kind is Kind::Gift [yes]',
      'order.frozen -> review [no]',
      'review -> close',
      'close -> order.kind is Kind::Gift',
      // Match arms that return leave `pick`.
      'order.kind is Kind::Gift -> wrap [yes]',
      'order.kind is Kind::Gift -> order.kind is Kind::Bulk [no]',
      'wrap -> finish',
      'order.kind is Kind::Bulk -> finish [yes]',
      'order.kind is Kind::Bulk -> ship [no]',
      'ship -> finish',
      'finish -> End',
    ])
    assert.ok(!leaves.nodes.some((n) => n.id.startsWith('helper_end')))
  })

  it('draws a return in a loop of a helper, a helper in a loop and a helper in a helper (DV-56)', () => {
    const loops = parser.parseFile(resolve(fixturesDir, 'rust_helper_leaves_loops.rs'))
    assert.deepEqual(edgeNames(loops), [
      'Start -> loop: order in &orders',
      'loop: order in &orders -> load',
      'loop: order in &orders -> begin [done]',
      'load -> loop: line in &order.lines',
      'loop: line in &order.lines -> check',
      'loop: line in &order.lines -> pack [done]',
      'check -> line.missing',
      'line.missing -> backorder [yes]',
      'line.missing -> tally [no]',
      // The return leaves `find`: the loop of the caller goes on with `mark`.
      'backorder -> mark',
      'tally -> loop: line in &order.lines [next] (back)',
      'pack -> mark',
      'mark -> loop: order in &orders [next] (back)',
      'begin -> QUIET',
      'QUIET -> note [yes]',
      'QUIET -> seal [no]',
      'note -> SKIP',
      // A return in `inner` leaves `inner` only: `outer` goes on with `commit`.
      'SKIP -> commit [yes]',
      'SKIP -> flush [no]',
      'flush -> seal',
      'seal -> commit',
      'commit -> done',
      'done -> End',
    ])
  })

  it('follows a helper inside a child context in the SDK example', () => {
    const example = resolve(import.meta.dirname, '../../../..', '.sweep/sources/aws-durable-execution-sdk-rust/examples/coordination/child_fanout/src/main.rs')
    if (!existsSync(example)) return
    const fanout = parser.parseFile(example)
    const conditions: string[] = []
    const steps: string[] = []
    const visit = (list: typeof fanout.nodes): void => {
      for (const node of list) {
        if (node.kind === 'condition') conditions.push(node.label)
        if (node.kind === 'step') steps.push(node.label)
        visit(node.children ?? [])
        for (const branch of node.branches ?? []) visit(branch.nodes)
      }
    }
    visit(fanout.nodes)
    assert.equal(conditions.length, 3)
    assert.deepEqual(steps, ['reserve-stock', 'schedule-shipment', 'issue-license', 'deliver-download', 'activate-plan', 'provision-entitlements', 'schedule-renewal'])
  })
})

describe('RustParser branches and members added in a loop (DV-58)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_lists.rs'))
  const find = (label: string) => graph.nodes.find((n) => n.label === label)

  it('draws the members a loop pushes as one dynamic branch, and takes the loop out of the sequence', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'restock-all', 'first-hold', 'regions', 'shards', 'finish', 'End'])
    assert.deepEqual(find('restock-all')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['restock', true, ['restock']]])
    assert.deepEqual(find('first-hold')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['hold', true, ['hold']]])
  })

  it('draws a branch added to a set or a list in a loop as dynamic, and one added outside it as fixed', () => {
    assert.deepEqual(find('regions')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [
      ['per-region', true, ['sync-region']],
      ['summary', false, ['summarize']],
    ])
    assert.deepEqual(find('shards')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['per-shard', true, ['compact']]])
  })

  it('wires the edges through the branches', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> restock-all',
      'restock-all -> restock',
      'restock -> first-hold',
      'first-hold -> hold',
      'hold -> regions',
      'regions -> sync-region [per-region]',
      'sync-region -> shards',
      'regions -> summarize [summary]',
      'summarize -> shards',
      'shards -> compact [per-shard]',
      'compact -> finish',
      'finish -> End',
    ])
  })
})

describe('RustParser members pushed in a loop that holds a condition or a loop (DV-58)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_lists_nested.rs'))
  const find = (label: string) => graph.nodes.find((n) => n.label === label)

  it('takes the member out of an if or a nested loop as one dynamic branch, and keeps the rest of the body', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'loop: warehouse in &event.warehouses', 'check-stock', 'restock-all', 'first-hold',
      'loop: shard in &event.shards', 'not (shard.active)', 'skip-shard', 'shards', 'finish', 'End',
    ])
    assert.equal(find('loop: warehouse in &event.warehouses')?.bodyCount, 1)
    assert.equal(find('loop: shard in &event.shards')?.bodyCount, 2)
    assert.deepEqual(find('restock-all')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['restock', true, ['restock']]])
    assert.deepEqual(find('first-hold')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['hold', true, ['hold']]])
    assert.deepEqual(find('shards')?.branches?.map((b) => [b.name, b.dynamic, b.nodes.map((n) => n.label)]), [['per-shard', true, ['compact']]])
  })

  it('wires the loops that keep other work, and drops the ones that held only the push', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> loop: warehouse in &event.warehouses',
      'loop: warehouse in &event.warehouses -> check-stock',
      'loop: warehouse in &event.warehouses -> restock-all [done]',
      'check-stock -> loop: warehouse in &event.warehouses [next] (back)',
      'restock-all -> restock',
      'restock -> first-hold',
      'first-hold -> hold',
      'hold -> loop: shard in &event.shards',
      'loop: shard in &event.shards -> not (shard.active)',
      'loop: shard in &event.shards -> shards [done]',
      'not (shard.active) -> skip-shard [yes]',
      'not (shard.active) -> loop: shard in &event.shards [no] (back)',
      'skip-shard -> loop: shard in &event.shards [next] (back)',
      'shards -> compact [per-shard]',
      'compact -> finish',
      'finish -> End',
    ])
  })
})

describe('RustParser let else as a guard (DV-54, DV-48)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_let_else.rs'))

  it('draws a let-else that continues, breaks or returns as a guard, and one with durable work as a branch', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start', 'loop: record in &batch.records', 'not (let Some(payload) = record.payload.as_ref())', 'not (let Ok(id) = payload.parse::<u64>())',
      'process', 'not (let Some(first) = batch.records.first())', 'not (let Some(last) = batch.records.last())', 'report-empty', 'finish', 'End',
    ])
    const guard = (label: string) => graph.nodes.find((n) => n.label === label)
    assert.deepEqual([guard('not (let Some(payload) = record.payload.as_ref())')?.thenExits, guard('not (let Some(payload) = record.payload.as_ref())')?.loopJump], [true, 'continue'])
    assert.deepEqual([guard('not (let Ok(id) = payload.parse::<u64>())')?.thenExits, guard('not (let Ok(id) = payload.parse::<u64>())')?.loopJump], [true, 'break'])
    assert.equal(guard('report-empty')?.exits, true)
  })

  it('wires continue to the loop, break past it and return to End', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> loop: record in &batch.records',
      'loop: record in &batch.records -> not (let Some(payload) = record.payload.as_ref())',
      'loop: record in &batch.records -> not (let Some(first) = batch.records.first()) [done]',
      'not (let Some(payload) = record.payload.as_ref()) -> loop: record in &batch.records [yes] (back)',
      'not (let Some(payload) = record.payload.as_ref()) -> not (let Ok(id) = payload.parse::<u64>()) [no]',
      'not (let Ok(id) = payload.parse::<u64>()) -> not (let Some(first) = batch.records.first()) [yes]',
      'not (let Ok(id) = payload.parse::<u64>()) -> process [no]',
      'process -> loop: record in &batch.records [next] (back)',
      'not (let Some(first) = batch.records.first()) -> End [yes]',
      'not (let Some(first) = batch.records.first()) -> not (let Some(last) = batch.records.last()) [no]',
      'not (let Some(last) = batch.records.last()) -> report-empty [yes]',
      'not (let Some(last) = batch.records.last()) -> finish [no]',
      'report-empty -> End',
      'finish -> End',
    ])
  })
})

describe('RustParser loops on one line, with a long header, or as for_each (DV-62)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_loop_forms.rs'))

  it('draws each as a loop over its body', () => {
    assert.deepEqual(graph.nodes.map((n) => [n.label, n.bodyCount]).filter(([, count]) => count !== undefined), [
      ['loop: item in &event.items', 1],
      ['loop: item in event.items.iter().filter(|item| item.active)', 1],
      ['loop: entry in &event.items', 1],
      ['loop: job in event.jobs.iter()', 1],
    ])
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['one-line', 'filtered', 'each', 'each-concurrent', 'finish'])
  })

  it('wires the loops one after another, and reads a return in a for_each closure as the next item', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> loop: item in &event.items',
      'loop: item in &event.items -> one-line',
      'loop: item in &event.items -> loop: item in event.items.iter().filter(|item| item.active) [done]',
      'one-line -> loop: item in &event.items [next] (back)',
      'loop: item in event.items.iter().filter(|item| item.active) -> filtered',
      'loop: item in event.items.iter().filter(|item| item.active) -> loop: entry in &event.items [done]',
      'filtered -> loop: item in event.items.iter().filter(|item| item.active) [next] (back)',
      'loop: entry in &event.items -> each',
      'loop: entry in &event.items -> loop: job in event.jobs.iter() [done]',
      'each -> loop: entry in &event.items [next] (back)',
      'loop: job in event.jobs.iter() -> each-concurrent',
      'loop: job in event.jobs.iter() -> finish [done]',
      'each-concurrent -> loop: job in event.jobs.iter() [next] (back)',
      'finish -> End',
    ])
  })
})

describe('RustParser operations whose spans overlap (DV-50)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_started_overlap.rs'))
  const groups = graph.nodes.filter((n) => n.startedTogether)
  const branchSteps = (node: { branches?: { nodes: { label: string }[] }[] }) => (node.branches ?? []).map((b) => b.nodes.map((n) => n.label))

  it('groups operations that overlap through another member', () => {
    assert.deepEqual(branchSteps(groups[0]), [['a'], ['b'], ['c']])
  })

  it('leaves operations awaited before the next one starts as plain nodes', () => {
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'started together', 'd', 'e', 'started together', 'started together', 'h_ready()', 'optional', 'finish', 'End'])
  })

  it('draws the operations between the starts and the awaits as one more branch, named after the first', () => {
    assert.deepEqual(branchSteps(groups[1]), [['f'], ['g'], ['between-1', 'between-2']])
    assert.deepEqual(groups[1].branches?.map((b) => b.name), ['f', 'g', 'between-1'])
  })

  it('leaves a condition after the starts, and what it guards, after the group', () => {
    assert.deepEqual(branchSteps(groups[2]), [['h'], ['i']])
  })

  it('wires the edges through each group', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> started together#1',
      'started together#1 -> a',
      'a -> d',
      'started together#1 -> b',
      'b -> d',
      'started together#1 -> c',
      'c -> d',
      'd -> e',
      'e -> started together#2',
      'started together#2 -> f',
      'f -> started together#3',
      'started together#2 -> g',
      'g -> started together#3',
      'started together#2 -> between-1',
      'between-1 -> between-2',
      'between-2 -> started together#3',
      'started together#3 -> h',
      'h -> h_ready()',
      'started together#3 -> i',
      'i -> h_ready()',
      'h_ready() -> optional [yes]',
      'h_ready() -> finish [no]',
      'optional -> finish',
      'finish -> End',
    ])
  })
})

describe('RustParser a default retry strategy that pauses (DV-61)', () => {
  const marks = (file: string) => {
    const graph = parser.parseFile(resolve(fixturesDir, file))
    const found: [string, boolean | undefined][] = []
    const visit = (list: typeof graph.nodes): void => {
      for (const node of list) {
        if (node.kind === 'step' || node.kind === 'waitForCallback') found.push([node.label, node.pauses])
        visit(node.children ?? [])
        for (const branch of node.branches ?? []) visit(branch.nodes)
      }
    }
    visit(graph.nodes)
    return found
  }

  it('marks the steps and submitters that set no strategy of their own, and the ones whose own strategy pauses', () => {
    assert.deepEqual(marks('rust_default_retry_pauses.rs'), [
      ['inherits', true],
      ['own-calm', undefined],
      ['own-pausing', true],
      ['approval', true],
      ['own-submitter', undefined],
      ['in-block', true],
    ])
  })

  it('marks no step when the default does not pause, and not a with_retry block', () => {
    assert.deepEqual(marks('rust_default_retry_calm.rs'), [['inherits', undefined]])
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_default_retry_pauses.rs'))
    assert.equal(graph.nodes.find((n) => n.kind === 'withRetry')?.pauses, undefined)
  })

  it('reads a pausing strategy kept in a fn', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'rust_default_retry_pauses.rs'))
    assert.equal(graph.nodes.find((n) => n.label === 'own-pausing')?.pauses, true)
  })
})

describe('RustParser one start and the work before its await (DV-68)', () => {
  const graph = parser.parseFile(resolve(fixturesDir, 'rust_started_single.rs'))

  it('draws a plain start, a start with work only after a condition, and a start with work before it', () => {
    assert.deepEqual(graph.nodes.map((node) => node.label), ['Start', 'only', 'early', 'event.rush', 'in-if', 'late', 'started together', 'event.rush', 'after-if', 'End'])
    const group = graph.nodes.find((node) => node.startedTogether)!
    assert.deepEqual(group.branches!.map((branch) => ({ name: branch.name, nodes: branch.nodes.map((n) => n.label) })), [
      { name: 'slow', nodes: ['slow'] },
      { name: 'before', nodes: ['before'] },
    ])
    assert.equal(graph.nodes.filter((node) => node.startedTogether).length, 1)
  })

  const edgeNames = (g: typeof graph): string[] => {
    const labels = new Map<string, string>()
    const walk = (list: typeof graph.nodes): void => {
      for (const n of list) {
        labels.set(n.id, n.label)
        walk(n.children ?? [])
        for (const b of n.branches ?? []) walk(b.nodes)
      }
    }
    walk(g.nodes)
    return g.edges.map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}${edge.label ? ` [${edge.label}]` : ''}`)
  }

  it('has the edges of each', () => {
    assert.deepEqual(edgeNames(graph), [
      'Start -> only',
      'only -> early',
      'early -> event.rush',
      'event.rush -> in-if [yes]',
      'event.rush -> late [no]',
      'in-if -> late',
      'late -> started together',
      'started together -> slow',
      'slow -> event.rush',
      'started together -> before',
      'before -> event.rush',
      'event.rush -> after-if [yes]',
      'event.rush -> End [no]',
      'after-if -> End',
    ])
  })
})
