import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'

const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('Rust map branches', () => {
  const file = resolve(fixturesDir, 'rust_map_branch.rs')
  const graph = parseFile(file)
  const sourceLines = readFileSync(file, 'utf-8').split('\n')
  const maps = graph.nodes.filter((node) => node.kind === 'map')

  it('shows the map closure as one dynamic branch with its steps', () => {
    assert.deepEqual(maps.map((m) => m.label), ['increment-items', 'double-items'])
    assert.equal(maps[0].branches?.length, 1)
    assert.equal(maps[0].branches?.[0].dynamic, true)
    assert.deepEqual(maps[0].branches?.[0].nodes.map((n) => n.label), ['increment'])
  })

  it('resolves a map callback given as a named function', () => {
    assert.deepEqual(maps[1].branches?.[0].nodes.map((n) => n.label), ['double'])
  })

  it('gives the branch steps a source line and keeps them out of the top level', () => {
    for (const map of maps) {
      const step = map.branches?.[0].nodes[0]
      assert.ok(sourceLines[(step?.sourceLine ?? 1) - 1].includes('.step('))
    }
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['plan', 'finish'])
  })
})

describe('Java dynamic names', () => {
  const graph = parseFile(resolve(fixturesDir, 'JavaDynamicNames.java'))
  const labels = graph.nodes.filter((node) => node.kind === 'step').map((node) => node.label)

  it('shows a ? for the runtime part of a name', () => {
    assert.deepEqual(labels, ['load', 'enrich-?', 'audit-?-?', 'plain'])
  })
})
