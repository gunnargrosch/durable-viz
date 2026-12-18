import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'

const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

function describeEdges(fixture: string): { nodes: string[]; edges: string[] } {
  const graph = parseFile(resolve(fixturesDir, fixture))
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]))
  return {
    nodes: graph.nodes.map((node) => node.label),
    edges: graph.edges.map((e) => `${labels.get(e.from)} -> ${labels.get(e.to)}${e.label ? ` [${e.label}]` : ''}`),
  }
}

const simple: [string, string][] = [
  ['python_guard_clause.py', 'event["skip"]'],
  ['typescript_guard_clause.ts', 'event.skip'],
  ['JavaGuardClause.java', 'order.isSkipped()'],
  ['CSharpGuardClause.cs', 'order.Skipped'],
  ['go_guard_clause.go', 'event.Skip'],
  ['rust_guard_clause.rs', 'event["skip"].as_bool().unwrap_or(false)'],
]

describe('guard clauses without durable calls', () => {
  for (const [fixture, condition] of simple) {
    it(`${fixture}: yes ends the run, no carries on`, () => {
      const { nodes, edges } = describeEdges(fixture)
      assert.deepEqual(nodes, ['Start', 'load', condition, 'finish', 'End'])
      assert.deepEqual(edges, [
        'Start -> load',
        `load -> ${condition}`,
        `${condition} -> End [yes]`,
        `${condition} -> finish [no]`,
        'finish -> End',
      ])
    })
  }
})

const nested: [string, string, string][] = [
  ['typescript_guard_nested.ts', 'event.premium', 'event.blocked'],
  ['JavaGuardNested.java', 'order.isPremium()', 'order.isBlocked()'],
  ['CSharpGuardNested.cs', 'order.Premium', 'order.Blocked'],
  ['go_guard_nested.go', 'event.Premium', 'event.Blocked'],
  ['rust_guard_nested.rs', 'event["premium"].as_bool().unwrap_or(false)', 'event["blocked"].as_bool().unwrap_or(false)'],
]

describe('guard clauses at the end of a branch that continues', () => {
  for (const [fixture, outer, guard] of nested) {
    it(`${fixture}: a returning inner if does not make the outer branch return`, () => {
      const { edges } = describeEdges(fixture)
      assert.ok(edges.includes(`${outer} -> finish [no]`))
      assert.ok(edges.includes(`premium -> ${guard}`))
      assert.ok(edges.includes(`${guard} -> End [yes]`))
      assert.ok(edges.includes(`${guard} -> finish [no]`))
    })
  }

  it('python_guard_nested.py: guards inside and after an elif chain', () => {
    const { edges } = describeEdges('python_guard_nested.py')
    assert.deepEqual(edges, [
      'Start -> load',
      'load -> event["premium"]',
      'event["premium"] -> premium [yes]',
      'event["premium"] -> event["trial"] [no]',
      'premium -> event["blocked"]',
      'event["blocked"] -> End [yes]',
      'event["blocked"] -> finish [no]',
      'event["trial"] -> End [yes]',
      'event["trial"] -> standard [no]',
      'standard -> finish',
      'finish -> End',
    ])
  })
})

describe('guard clauses written on one line or without braces', () => {
  it('python_guard_oneline.py: reads `if x: return ...` and keeps durable calls in it', () => {
    const { nodes, edges } = describeEdges('python_guard_oneline.py')
    assert.deepEqual(nodes, ['Start', 'load', 'event["skip"]', 'skip-step', 'event["x"]', 'finish', 'End'])
    assert.ok(edges.includes('event["skip"] -> skip-step [yes]'))
    assert.ok(edges.includes('skip-step -> End'))
    assert.ok(edges.includes('event["x"] -> End [yes]'))
    assert.ok(edges.includes('event["x"] -> finish [no]'))
  })

  it('JavaGuardBraceless.java: reads `if (x) return y;` and a braceless body', () => {
    const { nodes, edges } = describeEdges('JavaGuardBraceless.java')
    assert.deepEqual(nodes, ['Start', 'load', 'in.isEmpty()', 'braceless-step', 'in.isEmpty()', 'in == null', 'finish', 'End'])
    assert.ok(edges.includes('in.isEmpty() -> braceless-step [yes]'))
    assert.ok(edges.includes('in == null -> End [yes]'))
    assert.ok(edges.includes('in == null -> finish [no]'))
  })
})
