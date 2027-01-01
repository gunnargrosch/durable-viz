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

describe('Java try-with-resources', () => {
  const file = resolve(fixturesDir, 'JavaTryWithResources.java')
  const graph = parseFile(file)
  const sourceLines = readFileSync(file, 'utf-8').split('\n')

  it('reads a parallel opened in the resource list, with its branches', () => {
    const parallel = graph.nodes.find((node) => node.kind === 'parallel')
    assert.equal(parallel?.label, 'analyze')
    assert.deepEqual(parallel?.branches?.map((b) => b.name), ['sentiment', 'entities'])
    assert.deepEqual(parallel?.branches?.map((b) => b.nodes[0].label), ['run-sentiment', 'run-entities'])
    assert.ok(sourceLines[(parallel?.sourceLine ?? 1) - 1].includes('ctx.parallel('))
  })

  it('draws the try as a group whose error edge goes to the catch, and the steps around it (DV-38)', () => {
    const labels = new Map(graph.nodes.map((node) => [node.id, node.kind === 'try' ? 'try' : node.label]))
    const edges = graph.edges.map((e) => `${labels.get(e.from)} -> ${labels.get(e.to)}${e.label ? ` [${e.label}]` : ''}`)
    assert.deepEqual(graph.nodes.filter((n) => n.kind === 'step').map((n) => n.label), ['load', 'recover', 'finish'])
    assert.ok(!graph.nodes.some((n) => n.kind === 'condition'))
    assert.ok(edges.includes('load -> try'))
    assert.ok(edges.includes('try -> analyze'))
    assert.ok(edges.includes('try -> recover [Exception]'))
    assert.ok(edges.includes('recover -> End'))
    assert.equal(edges.filter((edge) => edge.endsWith('-> finish')).length, 2)
  })
})

describe('a try whose catch clause ends with a loop', () => {
  const graph = parseFile(resolve(fixturesDir, 'python_except_loop.py'))
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]))
  const edges = graph.edges.map((e) => `${labels.get(e.from)} -> ${labels.get(e.to)}${e.label ? ` [${e.label}]` : ''}`)

  it('sends the normal path past the loop to End, not into the loop', () => {
    assert.ok(edges.includes('work -> End'), edges.join('\n'))
    assert.ok(!edges.some((edge) => edge.startsWith('work -> loop')))
  })

  it('enters the loop on the error edge and leaves it to End', () => {
    assert.ok(edges.some((edge) => edge.startsWith('try -> loop') && edge.endsWith('[Exception]')))
    assert.ok(edges.some((edge) => edge.startsWith('loop') && edge.endsWith('-> End [done]')))
  })
})
