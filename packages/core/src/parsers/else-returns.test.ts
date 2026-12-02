import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'

const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

const fixtures = [
  'python_else_returns.py',
  'typescript_else_returns.ts',
  'JavaElseReturns.java',
  'CSharpElseReturns.cs',
  'go_else_returns.go',
  'rust_else_returns.rs',
]

describe('else branches that end the run', () => {
  for (const fixture of fixtures) {
    describe(fixture, () => {
      const graph = parseFile(resolve(fixturesDir, fixture))
      const labels = new Map(graph.nodes.map((node) => [node.id, node.label]))
      const edges = graph.edges.map((edge) => ({
        from: labels.get(edge.from),
        to: labels.get(edge.to),
        label: edge.label,
      }))
      const conditions = graph.nodes.filter((node) => node.kind === 'condition')

      it('sends an else body that returns to End', () => {
        assert.ok(edges.some((e) => e.from === 'reject' && e.to === 'End'))
        assert.ok(!edges.some((e) => e.from === 'reject' && e.to === conditions[1].label))
      })

      it('lets the then branch skip the else and continue', () => {
        assert.ok(edges.some((e) => e.from === 'vip' && e.to === conditions[1].label))
      })

      it('sends the no path to End when the else has no durable calls', () => {
        assert.ok(edges.some((e) => e.from === conditions[1].label && e.to === 'End' && e.label === 'no'))
        assert.ok(edges.some((e) => e.from === 'rush' && e.to === 'finish'))
      })
    })
  }
})
