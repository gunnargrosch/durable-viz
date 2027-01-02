import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'
import { formatDuration, renderMermaid } from './mermaid.js'
import { buildEdges, loopLabel, type RunOverlay, type WorkflowGraph, type WorkflowNode } from '../graph.js'

const examplesDir = resolve(import.meta.dirname, '../../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures')

describe('renderMermaid', () => {
  it('produces valid Mermaid syntax for TypeScript', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph)

    assert.ok(output.startsWith('graph TD'))
    assert.ok(output.includes('node_start'))
    assert.ok(output.includes('node_end'))
    assert.ok(output.includes('-->'))
  })

  it('supports LR direction', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph, { direction: 'LR' })

    assert.ok(output.startsWith('graph LR'))
  })

  it('includes style directives for all nodes', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph)

    const styleLines = output.split('\n').filter((l) => l.trimStart().startsWith('style '))
    const nodeCount = graph.nodes.length
    // Branch nodes also get styles
    const branchNodeCount = graph.nodes
      .filter((n) => n.branches)
      .reduce((sum, n) => sum + (n.branches?.reduce((s, b) => s + b.nodes.length, 0) ?? 0), 0)

    assert.ok(styleLines.length >= nodeCount + branchNodeCount - 2, // start/end might not get styled in some cases
      `Expected at least ${nodeCount + branchNodeCount - 2} style lines, got ${styleLines.length}`)
  })

  it('includes click callbacks for nodes with source lines', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph)

    const clickLines = output.split('\n').filter((l) => l.includes('call onNodeClick'))
    assert.ok(clickLines.length >= 4, `Expected at least 4 click callbacks, got ${clickLines.length}`)
    assert.ok(clickLines.some((l) => l.includes('node_start')), 'Start should be clickable')
    assert.ok(clickLines.some((l) => l.includes('node_end')), 'End should be clickable')
  })

  it('wraps parallel branches in subgraph', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('subgraph'), 'Should contain a subgraph for parallel branches')
    assert.ok(output.includes('end'), 'Should close the subgraph')
    assert.ok(output.includes('stroke-dasharray'), 'Subgraph should have dashed border')
  })

  it('uses nbsp padding in edge labels', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('&nbsp;'), 'Edge labels should have nbsp padding')
  })

  it('does not use reserved node IDs', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))

    const nodeIds = graph.nodes.map((n) => n.id)
    assert.ok(!nodeIds.includes('start'), 'Should not use reserved ID "start"')
    assert.ok(!nodeIds.includes('end'), 'Should not use reserved ID "end"')
  })

  it('includes config annotations in labels for TypeScript', () => {
    const graph = parseFile(resolve(fixturesDir, 'order-workflow-config-old.ts'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('flat'), 'Should show FLAT nesting annotation')
    assert.ok(output.includes('minSuccessful:1'), 'Should show completion config annotation')
    assert.ok(output.includes('AtMostOncePerRetry'), 'Should show step semantics annotation')
    assert.ok(output.includes('tenant tenant-abc-123'), 'Should show tenant ID annotation')
  })

  it('includes config annotations in labels for Python', () => {
    const graph = parseFile(resolve(fixturesDir, 'order_processor_with_retry_old.py'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('flat'), 'Should show FLAT nesting annotation for Python')
    assert.ok(output.includes('tenant tenant-abc-123'), 'Should show tenant ID for Python')
  })

  it('includes config annotations in labels for Java', () => {
    const graph = parseFile(resolve(fixturesDir, 'JavaOrderProcessorFuturesOld.java'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('flat'), 'Should show FLAT nesting annotation for Java')
    assert.ok(output.includes('tenant tenant-abc-123'), 'Should show tenant ID for Java')
    assert.ok(output.includes('allOf') || output.includes('anyOf'), 'Should include promise combinator')
  })

  it('includes Rust primitives and max_concurrency annotation', () => {
    const graph = parseFile(resolve(fixturesDir, 'rust_order_workflow_old.rs'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('validate-order'), 'Should include the Rust step label')
    assert.ok(output.includes('prepare-order'), 'Should include the Rust parallel label')
    assert.ok(output.includes('concurrency 2'), 'Should show max_concurrency annotation')
    assert.ok(output.includes('manager-approval'), 'Should include the callback label')
  })

  it('renders Go primitives, subgraphs, and config annotations', () => {
    const graph = parseFile(resolve(fixturesDir, 'go_order_workflow_config_old.go'))
    const output = renderMermaid(graph)

    assert.ok(output.includes('charge-payment'), 'Should include the Go step label')
    assert.ok(output.includes('reserve-inventory'), 'Should include the Go map label')
    assert.ok(output.includes('subgraph'), 'Should wrap map branches in a subgraph')
    assert.ok(output.includes('AtMostOncePerRetry'), 'Should show step semantics annotation')
    assert.ok(output.includes('tenant tenant-001'), 'Should show tenant ID annotation')
    assert.ok(output.includes('flat'), 'Should show FLAT nesting annotation')
    assert.ok(output.includes('concurrency 4'), 'Should show maxConcurrency annotation')
  })
})

describe('renderMermaid loops', () => {
  function loopGraph(nodes: WorkflowNode[]): WorkflowGraph {
    const allNodes: WorkflowNode[] = [
      { id: 'node_start', kind: 'start', label: 'Start' },
      ...nodes,
      { id: 'node_end', kind: 'end', label: 'End' },
    ]
    return { name: 'loops', nodes: allNodes, edges: buildEdges(allNodes) }
  }

  const loop = (id: string, header: string, bodyCount: number, iterations?: number): WorkflowNode => ({
    id,
    kind: 'loop',
    label: loopLabel(header, iterations),
    loopHeader: header,
    bodyCount,
    iterations,
  })

  it('should render the loop header, a body subgraph and a dashed back-edge', () => {
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'const order of orders', 2),
      { id: 'step_2', kind: 'step', label: 'validate' },
      { id: 'step_3', kind: 'step', label: 'charge' },
      { id: 'step_4', kind: 'step', label: 'notify' },
    ]))

    assert.ok(output.includes('loop_1("loop: const order of<br>orders")'))
    assert.ok(output.includes('subgraph sub_loop_1'))
    assert.ok(output.includes('step_3 -.->|&nbsp;&nbsp;next&nbsp;&nbsp;| loop_1'))
    assert.ok(output.includes('loop_1 -->|&nbsp;&nbsp;done&nbsp;&nbsp;| step_4'))
    assert.ok(output.includes('style loop_1 fill:'))
  })

  it('should close the subgraph after the last body node', () => {
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'x', 1),
      { id: 'step_2', kind: 'step', label: 'inside' },
      { id: 'step_3', kind: 'step', label: 'outside' },
    ]))
    const lines = output.split('\n')
    const subgraphIndex = lines.findIndex((line) => line.includes('subgraph sub_loop_1'))
    const insideIndex = lines.findIndex((line) => line.includes('step_2['))
    const endIndex = lines.findIndex((line, i) => i > subgraphIndex && line.trim() === 'end')
    const outsideIndex = lines.findIndex((line) => line.includes('step_3['))

    assert.ok(subgraphIndex < insideIndex && insideIndex < endIndex && endIndex < outsideIndex)
  })

  it('should nest subgraphs for nested loops', () => {
    const output = renderMermaid(loopGraph([
      loop('outer', 'a', 3),
      { id: 'step_a', kind: 'step', label: 'a' },
      loop('inner', 'b', 1),
      { id: 'step_b', kind: 'step', label: 'b' },
    ]))
    const lines = output.split('\n').map((line) => line.trim())

    assert.equal(lines.filter((line) => line.startsWith('subgraph ')).length, 2)
    assert.equal(lines.filter((line) => line === 'end').length, 2)
    assert.ok(lines.indexOf('subgraph sub_outer[" "]') < lines.indexOf('subgraph sub_inner[" "]'))
  })

  it('should keep a parallel node inside a loop body with its own subgraph', () => {
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'x', 1),
      {
        id: 'par_2',
        kind: 'parallel',
        label: 'fan out',
        branches: [{ name: 'a', dynamic: false, nodes: [{ id: 'invoke_3', kind: 'invoke', label: 'a' }] }],
      },
    ]))

    assert.ok(output.includes('subgraph sub_loop_1'))
    assert.ok(output.includes('subgraph sub_par_2'))
    assert.ok(output.includes('invoke_3 -.->|&nbsp;&nbsp;next&nbsp;&nbsp;| loop_1'))
  })

  it('should keep comparison operators readable in loop headers', () => {
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'attempt < 3', 1, 3),
      { id: 'step_2', kind: 'step', label: 'try' },
    ]))

    assert.ok(output.includes('loop: attempt #lt; 3 x3"'))
  })

  it('should break long loop headers into short lines', () => {
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'attempt := 0; attempt < 3; attempt++', 1, 3),
      { id: 'step_2', kind: 'step', label: 'try' },
    ]))

    assert.ok(output.includes('loop_1("loop: attempt := 0;<br>attempt #lt; 3;<br>attempt++ x3")'))
  })

  it('should keep comparison operators readable in condition labels', () => {
    const cond: WorkflowNode = { id: 'cond_1', kind: 'condition', label: 'order.Total > 10000', condition: 'order.Total > 10000', thenCount: 1 }
    const output = renderMermaid(loopGraph([cond, { id: 'step_2', kind: 'step', label: 'approve' }]))

    assert.ok(output.includes('cond_1{"order.Total #gt; 10000"}'))
  })

  it('should keep parentheses, brackets, braces and pipes in loop and condition labels', () => {
    const cond: WorkflowNode = {
      id: 'cond_1',
      kind: 'condition',
      label: 'items[0] || cfg.get({a: 1})',
      condition: 'items[0] || cfg.get({a: 1})',
      thenCount: 1,
    }
    const output = renderMermaid(loopGraph([
      loop('loop_1', 'var x in GetItems(id)', 1),
      cond,
      { id: 'step_2', kind: 'step', label: 'work' },
    ]))

    assert.ok(output.includes('loop_1("loop: var x in<br>GetItems(id)")'))
    assert.ok(output.includes('cond_1{"items[0] || cfg.get({a: 1})"}'))
  })

  it('should escape quotes and hash signs inside quoted labels', () => {
    const cond: WorkflowNode = { id: 'cond_1', kind: 'condition', label: 'tag == "#vip"', condition: 'tag == "#vip"', thenCount: 1 }
    const output = renderMermaid(loopGraph([cond, { id: 'step_2', kind: 'step', label: 'work' }]))

    assert.ok(output.includes('cond_1{"tag == #quot;#35;vip#quot;"}'))
  })
})

describe('renderMermaid card style', () => {
  it('emits class assignments instead of style lines', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph, { style: 'card' })

    assert.ok(output.startsWith('graph TD'))
    assert.ok(!output.split('\n').some((l) => l.trimStart().startsWith('style ')))
    assert.ok(output.includes('class node_start dv-terminal'))
    assert.ok(output.split('\n').some((l) => /^\s+class \S+ dv-step$/.test(l)))
  })

  it('renders a two-line label with kind and name', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph, { style: 'card' })

    assert.ok(output.includes("<span class='dv-kind'>Step</span>"))
    assert.ok(output.includes("<span class='dv-name'>"))
  })

  it('keeps classic output as the default', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))

    assert.equal(renderMermaid(graph), renderMermaid(graph, { style: 'classic' }))
    assert.ok(!renderMermaid(graph).includes('dv-'))
  })

  it('labels every node in a graph with parallel branches', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const output = renderMermaid(graph, { style: 'card' })
    const classLines = output.split('\n').filter((l) => /^\s+class \S+ dv-/.test(l))
    const branchNodes = graph.nodes.reduce((sum, n) => sum + (n.branches?.reduce((s, b) => s + b.nodes.length, 0) ?? 0), 0)

    assert.equal(classLines.length, graph.nodes.length + branchNodes)
  })
})

describe('renderMermaid card style with nested operations', () => {
  it('classes nested child nodes and drops container style lines', () => {
    const graph = parseFile(resolve(import.meta.dirname, '../../test-fixtures/nested_context.ts'))
    const output = renderMermaid(graph, { style: 'card' })
    const nestedIds = graph.nodes.flatMap((n) => n.children?.map((c) => c.id) ?? [])

    assert.ok(nestedIds.length > 0)
    for (const id of nestedIds) assert.ok(output.includes(`class ${id} dv-`), `missing class for ${id}`)
    assert.ok(!output.split('\n').some((l) => l.trimStart().startsWith('style ')))
  })
})

describe('renderMermaid MicroVM operations', () => {
  it('renders MicroVM cards and nests session jobs', () => {
    const graph = parseFile(resolve(import.meta.dirname, '../../test-fixtures/microvm.ts'))

    const classic = renderMermaid(graph)
    assert.ok(classic.includes('build'))
    assert.ok(classic.includes('pipeline'))
    assert.ok(classic.includes('write'))
    assert.ok(classic.includes('read'))

    const card = renderMermaid(graph, { style: 'card' })
    assert.ok(card.includes("<span class='dv-kind'>MicroVM</span>"))
    assert.ok(card.includes("<span class='dv-kind'>MicroVM session</span>"))
    assert.ok(card.includes("<span class='dv-kind'>MicroVM job</span>"))
    assert.ok(!card.includes('subtype MicrovmSession'))
    assert.ok(!card.includes('subtype MicrovmSessionJob'))
    assert.ok(card.includes('sub_pipeline') || card.includes('sub_microvm_'))
    assert.ok(card.split('\n').some((l) => /^\s+class \S+ dv-microvm$/.test(l)))
  })
})

describe('renderMermaid with a run overlay', () => {
  const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
  const ids = (label: string) => {
    const visit = (nodes: WorkflowNode[]): WorkflowNode | undefined => nodes
      .map((node) => node.label === label ? node : visit([...(node.children ?? []), ...(node.branches ?? []).flatMap((branch) => branch.nodes)]))
      .find(Boolean)
    const node = visit(graph.nodes)
    assert.ok(node, `no node ${label}`)
    return node.id
  }
  const overlay: RunOverlay = {
    executionArn: 'arn:aws:lambda:us-west-2:123456789012:function:orders:1/durable-execution/run/1',
    executionStatus: 'SUCCEEDED',
    nodes: {
      [ids('validate-order')]: { runIds: ['a'], status: 'succeeded', attempts: 3, durationMs: 4200 },
      [ids('manager-approval')]: { runIds: [], status: 'notRun', attempts: 0 },
      [ids('fulfill-order')]: { runIds: ['b'], status: 'failed', attempts: 1, durationMs: 0.4, error: "Can't ship" },
    },
    takenEdges: graph.edges.filter((edge) => edge.to !== ids('manager-approval')).map((edge) => `${edge.from}->${edge.to}`),
    unmatched: [{ id: 'x', kind: 'step', name: 'old-step', status: 'succeeded' }],
  }

  it('should add status classes and run details to cards', () => {
    const mermaid = renderMermaid(graph, { style: 'card', overlay })
    assert.match(mermaid, new RegExp(`class ${ids('validate-order')} dv-run-succeeded`))
    assert.match(mermaid, new RegExp(`class ${ids('manager-approval')} dv-run-notrun`))
    assert.match(mermaid, /succeeded · 3 attempts · 4\.2 s/)
    assert.match(mermaid, /failed · #lt;1 ms/)
    assert.match(mermaid, /title='Status: failed#10;Attempts: 1#10;Time: #lt;1 ms#10;Error: Can#39;t ship'/)
  })

  it('should dim the edges the run did not take', () => {
    const mermaid = renderMermaid(graph, { style: 'card', overlay })
    const links = mermaid.split('\n').filter((line) => /-->|-\.->/.test(line))
    const dimmed = links.flatMap((line, index) => line.includes(`--> ${ids('manager-approval')}`) || line.includes(`|&nbsp;&nbsp;yes&nbsp;&nbsp;| ${ids('manager-approval')}`) ? [index] : [])
    assert.ok(dimmed.length > 0)
    assert.match(mermaid, new RegExp(`linkStyle ${dimmed.join(',')} stroke-opacity:0\\.25`))
  })

  it('should put operations missing from the source in their own group', () => {
    const mermaid = renderMermaid(graph, { style: 'card', overlay })
    assert.match(mermaid, /subgraph sub_unmatched\["Not in source"\]/)
    assert.match(mermaid, /unmatched_0\["<div class='dv-card'.*old-step/)
  })

  it('should not change the output without an overlay, or in classic style', () => {
    assert.equal(renderMermaid(graph, { style: 'card', overlay: undefined }), renderMermaid(graph, { style: 'card' }))
    assert.equal(renderMermaid(graph, { overlay }), renderMermaid(graph))
  })
})

describe('formatDuration', () => {
  it('should pick a unit that keeps the number short', () => {
    assert.deepEqual([0.2, 850, 4200, 90_000, 1_500_000, 7_200_000].map(formatDuration), ['<1 ms', '850 ms', '4.2 s', '1.5 min', '25 min', '2.0 h'])
  })
})

describe('renderMermaid click callbacks with a run overlay', () => {
  it('should open details for nodes with run data and keep jumping to source for the rest', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const step = graph.nodes.find((node) => node.label === 'validate-order')
    const condition = graph.nodes.find((node) => node.kind === 'condition')
    assert.ok(step && condition)
    const overlay: RunOverlay = {
      executionArn: 'arn', executionStatus: 'RUNNING', takenEdges: [], unmatched: [{ id: 'x', kind: 'step', name: 'gone', status: 'failed' }],
      nodes: { [step.id]: { runIds: ['a'], status: 'running', attempts: 1 } },
    }
    const mermaid = renderMermaid(graph, { style: 'card', overlay })
    assert.match(mermaid, new RegExp(`click ${step.id} call onRunNodeClick\\("${step.id}"\\)`))
    assert.match(mermaid, new RegExp(`click ${condition.id} call onNodeClick\\(${condition.sourceLine}\\)`))
    assert.match(mermaid, /click unmatched_0 call onRunNodeClick\("unmatched_0"\)/)
  })
})

describe('renderMermaid AgentCore operations', () => {
  it('renders AgentCore cards and nests session jobs', () => {
    const graph = parseFile(resolve(import.meta.dirname, '../../test-fixtures/agentcore.ts'))

    const classic = renderMermaid(graph)
    for (const label of ['review', 'pipeline', 'build', 'test']) assert.ok(classic.includes(label), label)

    const card = renderMermaid(graph, { style: 'card' })
    assert.ok(card.includes("<span class='dv-kind'>AgentCore</span>"))
    assert.ok(card.includes("<span class='dv-kind'>AgentCore session</span>"))
    assert.ok(card.includes("<span class='dv-kind'>AgentCore job</span>"))
    assert.ok(!card.includes('subtype AgentcoreSession'))
    assert.ok(card.split('\n').some((l) => /^\s+class \S+ dv-agentcore$/.test(l)))
  })
})

describe('renderMermaid options for printed Mermaid and finished runs', () => {
  it('should leave out click callbacks with clicks: false', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    assert.match(renderMermaid(graph), /call onNodeClick/)
    assert.doesNotMatch(renderMermaid(graph, { clicks: false }), /click /)
    assert.doesNotMatch(renderMermaid(graph, { style: 'card', clicks: false }), /click /)
  })

  it('should dim a condition a finished run never reached, and only then', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))
    const condition = graph.nodes.find((node) => node.kind === 'condition')
    assert.ok(condition)
    const into = graph.edges.filter((edge) => edge.to === condition.id).map((edge) => `${edge.from}->${edge.to}`)
    assert.ok(into.length > 0)
    const overlay = (executionStatus: RunOverlay['executionStatus'], takenEdges: string[]): RunOverlay =>
      ({ executionArn: 'arn', executionStatus, takenEdges, unmatched: [], nodes: {} })
    const dimmed = new RegExp(`class ${condition.id} dv-run-notrun`)
    assert.match(renderMermaid(graph, { style: 'card', overlay: overlay('FAILED', []) }), dimmed)
    assert.doesNotMatch(renderMermaid(graph, { style: 'card', overlay: overlay('FAILED', into) }), dimmed)
    assert.doesNotMatch(renderMermaid(graph, { style: 'card', overlay: overlay('RUNNING', []) }), dimmed)
  })
})

describe('renderMermaid try blocks (DV-38)', () => {
  const node = (id: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, kind: 'step', label: id, ...extra })
  const nodes: WorkflowNode[] = [
    node('node_start', { kind: 'start', label: 'Start' }),
    node('try_1', { kind: 'try', label: 'try', bodyCount: 2, catches: [{ label: 'CallbackError', count: 1 }, { label: 'error', count: 0, exits: true }] }),
    node('a'),
    node('b'),
    node('c'),
    node('after'),
    node('node_end', { kind: 'end', label: 'End' }),
  ]
  const graph: WorkflowGraph = { name: 'try', nodes, edges: buildEdges(nodes) }
  const output = renderMermaid(graph, { clicks: false })
  const lines = output.split('\n').map((line) => line.trim())

  it('should draw the block in a group labelled try, with an on error node at its foot and no node for the try itself', () => {
    const open = lines.indexOf('subgraph sub_try_1["try"]')
    assert.ok(open >= 0)
    assert.deepEqual(lines.slice(open + 1, open + 6), ['a[a]', 'b[b]', 'try_1_error(on error)', 'b ~~~ try_1_error', 'end'])
    assert.ok(!lines.some((line) => line.startsWith('try_1[')))
  })

  it('should end the edge into the try at its box and draw the error edges from the on error node', () => {
    assert.ok(lines.includes('node_start --> sub_try_1'))
    assert.ok(lines.includes('try_1_error -->|&nbsp;&nbsp;CallbackError&nbsp;&nbsp;| c'))
    assert.ok(lines.includes('try_1_error -->|&nbsp;&nbsp;error&nbsp;&nbsp;| node_end'))
    assert.ok(lines.includes('b --> after'))
    assert.ok(lines.includes('c --> after'))
    assert.ok(!lines.some((line) => line.includes('try_1 --> a')))
  })

  it('should dim the error edges the run did not take, and the on error node when none was taken, counting the invisible link', () => {
    const overlay: RunOverlay = {
      executionArn: 'arn', executionStatus: 'SUCCEEDED', unmatched: [],
      nodes: { a: { runIds: ['a'], status: 'succeeded', attempts: 1 }, b: { runIds: ['b'], status: 'succeeded', attempts: 1 }, c: { runIds: [], status: 'notRun', attempts: 0 }, after: { runIds: ['after'], status: 'succeeded', attempts: 1 } },
      takenEdges: ['node_start->try_1', 'try_1->a', 'a->b', 'b->after', 'after->node_end'],
    }
    const card = renderMermaid(graph, { style: 'card', overlay, clicks: false }).split('\n').map((line) => line.trim())
    const links = card.filter((line) => line.includes('-->') || line.includes('-.->') || line.includes('~~~'))
    const dimmed = card.find((line) => line.startsWith('linkStyle'))?.replace(/^linkStyle (\S+).*/, '$1').split(',').map(Number) ?? []
    assert.deepEqual(dimmed.map((index) => links[index]).map((line) => line.split(' ')[0]).sort(), ['c', 'try_1_error', 'try_1_error'])
    assert.ok(card.includes('class try_1_error dv-run-notrun'))
  })
})
