import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildEdges, controlBetween, markRangeEnd, keepFirstUse, loopLabel, normalizeStepSemantics, type NodeKind, type WorkflowEdge, type WorkflowGraph, type WorkflowNode } from './graph.js'
import { renderMermaid } from './renderers/mermaid.js'

function makeNode(id: string, kind: NodeKind = 'step', extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, kind, label: id, ...extra }
}

function loopNode(id: string, bodyCount: number): WorkflowNode {
  return makeNode(id, 'loop', { bodyCount, loopHeader: 'item of items' })
}

/** Render edges as "from>to[:label][~back]" strings for compact assertions. */
function describeEdges(edges: WorkflowEdge[]): string[] {
  return edges.map((edge) => `${edge.from}>${edge.to}${edge.label ? `:${edge.label}` : ''}${edge.style === 'back' ? '~back' : ''}`)
}

const start = makeNode('start', 'start')
const end = makeNode('end', 'end')

describe('loopLabel', () => {
  it('should prefix the header with loop:', () => {
    assert.equal(loopLabel('const order of orders'), 'loop: const order of orders')
  })

  it('should append the iteration count when known', () => {
    assert.equal(loopLabel('i < 3', 3), 'loop: i < 3 x3')
  })

  it('should fall back to a bare label for an empty header', () => {
    assert.equal(loopLabel('  '), 'loop')
  })
})

describe('buildEdges with loops', () => {
  it('should add a back-edge from the last body node and a done edge to the next node', () => {
    const nodes = [start, loopNode('loop', 2), makeNode('a'), makeNode('b'), makeNode('after'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), [
      'start>loop',
      'loop>a',
      'loop>after:done',
      'a>b',
      'b>loop:next~back',
      'after>end',
    ])
  })

  it('should exit to End when the loop is the last thing in the workflow', () => {
    const nodes = [start, loopNode('loop', 1), makeNode('a'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), [
      'start>loop',
      'loop>a',
      'loop>end:done',
      'a>loop:next~back',
    ])
  })

  it('should keep yes/no edges for a condition in the middle of a loop body', () => {
    const cond = makeNode('cond', 'condition', { thenCount: 1 })
    const nodes = [start, loopNode('loop', 3), cond, makeNode('t'), makeNode('tail'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), [
      'start>loop',
      'loop>cond',
      'loop>end:done',
      'cond>t:yes',
      'cond>tail:no',
      't>tail',
      'tail>loop:next~back',
    ])
  })

  it('should send both the no edge and the then-branch to the loop header when the condition ends the body', () => {
    const cond = makeNode('cond', 'condition', { thenCount: 1 })
    const nodes = [start, loopNode('loop', 3), makeNode('a'), cond, makeNode('t'), makeNode('after'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), [
      'start>loop',
      'loop>a',
      'loop>after:done',
      'a>cond',
      'cond>t:yes',
      'cond>loop:no~back',
      't>loop:next~back',
      'after>end',
    ])
  })

  it('should connect a returning then-branch to End instead of the loop header', () => {
    const cond = makeNode('cond', 'condition', { thenCount: 1, thenReturns: true })
    const nodes = [start, loopNode('loop', 3), makeNode('a'), cond, makeNode('t'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('t>end'))
    assert.ok(!edges.includes('t>loop:next~back'))
    assert.ok(edges.includes('cond>loop:no~back'))
  })

  it('should send the done edge of an inner loop to the outer loop header when both end together', () => {
    const nodes = [start, loopNode('outer', 3), makeNode('a'), loopNode('inner', 1), makeNode('b'), makeNode('after'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), [
      'start>outer',
      'outer>a',
      'outer>after:done',
      'a>inner',
      'inner>b',
      'inner>outer:done~back',
      'b>inner:next~back',
      'after>end',
    ])
  })

  it('should exit an inner loop to the next body node of the outer loop when it does not end the outer body', () => {
    const nodes = [start, loopNode('outer', 3), loopNode('inner', 1), makeNode('b'), makeNode('c'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('inner>c:done'))
    assert.ok(edges.includes('b>inner:next~back'))
    assert.ok(edges.includes('c>outer:next~back'))
  })

  it('should fan a trailing parallel node in to the loop header', () => {
    const parallel = makeNode('par', 'parallel', {
      branches: [{ name: 'x', dynamic: false, nodes: [makeNode('x1')] }],
    })
    const nodes = [start, loopNode('loop', 1), parallel, makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('par>x1:x'))
    assert.ok(edges.includes('x1>loop:next~back'))
    assert.ok(edges.includes('loop>after:done'))
  })

  it('should leave graphs without loops unchanged', () => {
    const nodes = [start, makeNode('a'), makeNode('b'), end]
    assert.deepEqual(describeEdges(buildEdges(nodes)), ['start>a', 'a>b', 'b>end'])
  })
})

describe('normalizeStepSemantics', () => {
  it('maps old and new names to one name and leaves the default undefined', () => {
    for (const raw of ['AtMostOncePerRetry', 'AtMostOnce', 'AT_MOST_ONCE', 'AT_MOST_ONCE_PER_RETRY', 'StepSemantics.AtMostOnce']) {
      assert.equal(normalizeStepSemantics(raw), 'AtMostOncePerRetry', raw)
    }
    for (const raw of ['AtLeastOnceAsync', 'AT_LEAST_ONCE_ASYNC']) {
      assert.equal(normalizeStepSemantics(raw), 'AtLeastOnceAsync', raw)
    }
    for (const raw of ['AtLeastOnce', 'AT_LEAST_ONCE_PER_RETRY', 'something', undefined]) {
      assert.equal(normalizeStepSemantics(raw), undefined, String(raw))
    }
  })
})

describe('keepFirstUse', () => {
  it('keeps an operation in the first combinator that waits on it', () => {
    const charge: WorkflowNode = { id: 'step_1', kind: 'step', label: 'charge' }
    const notify: WorkflowNode = { id: 'step_2', kind: 'step', label: 'notify' }
    const branches = () => [
      { name: 'charge', dynamic: false, nodes: [charge] },
      { name: 'notify', dynamic: false, nodes: [notify] },
    ]
    const nodes: WorkflowNode[] = [
      { id: 'node_start', kind: 'start', label: 'Start' },
      { id: 'all_3', kind: 'promiseAll', label: 'await-all', branches: branches() },
      { id: 'race_4', kind: 'promiseRace', label: 'await-race', branches: branches() },
      { id: 'node_end', kind: 'end', label: 'End' },
    ]
    keepFirstUse(nodes)
    assert.equal(nodes[1].branches?.length, 2)
    assert.equal(nodes[2].branches, undefined)
    const edges = buildEdges(nodes).map((edge) => `${edge.from}->${edge.to}`)
    assert.ok(edges.includes('all_3->step_1') && edges.includes('step_2->race_4'), edges.join(' '))
    assert.ok(edges.includes('race_4->node_end'))
  })
})

describe('buildEdges loop jumps', () => {
  const key = (edges: WorkflowEdge[]) => edges.map((edge) => `${edge.from}->${edge.to}${edge.label ? `[${edge.label}]` : ''}`)
  // for (item of items) { step a; if (skip) continue|break; step b }, then step after
  const loopWith = (guard: WorkflowNode): WorkflowNode[] => [
    { id: 'node_start', kind: 'start', label: 'Start' },
    { id: 'loop_1', kind: 'loop', label: 'loop', bodyCount: 3 },
    { id: 'step_a', kind: 'step', label: 'a' },
    guard,
    { id: 'step_b', kind: 'step', label: 'b' },
    { id: 'step_after', kind: 'step', label: 'after' },
    { id: 'node_end', kind: 'end', label: 'End' },
  ]

  it('sends a continue guard back to the loop header', () => {
    const edges = key(buildEdges(loopWith({ id: 'cond_g', kind: 'condition', label: 'skip', thenExits: true, loopJump: 'continue' })))
    assert.ok(edges.includes('cond_g->loop_1[yes]'), edges.join(' '))
    assert.ok(edges.includes('cond_g->step_b[no]'))
    assert.ok(!edges.some((edge) => edge.startsWith('cond_g->node_end')))
  })

  it('sends a break guard past the loop', () => {
    const edges = key(buildEdges(loopWith({ id: 'cond_g', kind: 'condition', label: 'stop', thenExits: true, loopJump: 'break' })))
    assert.ok(edges.includes('cond_g->step_after[yes]'), edges.join(' '))
    assert.ok(edges.includes('loop_1->step_after[done]'))
  })

  it('sends the last node of a branch that breaks past the loop', () => {
    const nodes: WorkflowNode[] = [
      { id: 'node_start', kind: 'start', label: 'Start' },
      { id: 'loop_1', kind: 'loop', label: 'loop', bodyCount: 3 },
      { id: 'cond_c', kind: 'condition', label: 'found', thenCount: 1, thenReturns: true },
      { id: 'step_found', kind: 'step', label: 'record', loopJump: 'break' },
      { id: 'step_b', kind: 'step', label: 'b' },
      { id: 'step_after', kind: 'step', label: 'after' },
      { id: 'node_end', kind: 'end', label: 'End' },
    ]
    const edges = key(buildEdges(nodes))
    assert.ok(edges.includes('step_found->step_after[break]'), edges.join(' '))
  })

  it('sends the last node of a loop inside a returning branch back to the loop (DV-29)', () => {
    const nodes: WorkflowNode[] = [
      { id: 'node_start', kind: 'start', label: 'Start' },
      { id: 'cond_e', kind: 'condition', label: 'failed', thenCount: 2, thenReturns: true },
      { id: 'loop_1', kind: 'loop', label: 'comp of compensations', bodyCount: 1 },
      { id: 'step_comp', kind: 'step', label: 'compensate' },
      { id: 'step_ok', kind: 'step', label: 'confirm' },
      { id: 'node_end', kind: 'end', label: 'End' },
    ]
    const edges = key(buildEdges(nodes))
    assert.ok(edges.includes('step_comp->loop_1[next]'), edges.join(' '))
    assert.ok(edges.includes('loop_1->node_end[done]'))
    assert.ok(!edges.includes('step_comp->node_end'))
  })

  it('draws a continue inside a child context', () => {
    const graph: WorkflowGraph = {
      name: 'nested',
      nodes: [
        { id: 'node_start', kind: 'start', label: 'Start' },
        {
          id: 'child_1', kind: 'runInChildContext', label: 'batch', children: [
            { id: 'loop_2', kind: 'loop', label: 'loop', bodyCount: 2 },
            { id: 'cond_g', kind: 'condition', label: 'skip', thenExits: true, loopJump: 'continue' },
            { id: 'step_b', kind: 'step', label: 'b' },
          ],
        },
        { id: 'node_end', kind: 'end', label: 'End' },
      ],
      edges: [],
    }
    graph.edges = buildEdges(graph.nodes)
    const mermaid = renderMermaid(graph, { clicks: false })
    assert.match(mermaid, /cond_g -\.->\|&nbsp;&nbsp;yes&nbsp;&nbsp;\| loop_2/)
    assert.match(mermaid, /step_b -\.->\|&nbsp;&nbsp;next&nbsp;&nbsp;\| loop_2/)
    assert.doesNotMatch(mermaid, /cond_g -->[^\n]*node_end/)
  })
})

describe('buildEdges with try blocks (DV-38)', () => {
  const tryNode = (id: string, bodyCount: number, catches: WorkflowNode['catches']) => makeNode(id, 'try', { label: 'try', bodyCount, catches })
  const sorted = (nodes: WorkflowNode[]) => describeEdges(buildEdges(nodes)).sort()

  it('should send the try block past the catch and every catch clause in by an error edge from the try', () => {
    const nodes = [start, tryNode('try', 2, [{ label: 'error', count: 1 }]), makeNode('a'), makeNode('b'), makeNode('c'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>b', 'after>end', 'b>after', 'c>after', 'start>try', 'try>a', 'try>c:error'].sort())
  })

  it('should end the run from a catch that rethrows after its work', () => {
    const nodes = [start, tryNode('try', 1, [{ label: 'error', count: 1 }]), makeNode('a'), makeNode('c', 'step', { exits: true }), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>after', 'after>end', 'c>end', 'start>try', 'try>a', 'try>c:error'].sort())
  })

  it('should send a catch with no durable work to End when it rethrows, or past the try when it handles the error', () => {
    const rethrows = [start, tryNode('try', 1, [{ label: 'error', count: 0, exits: true }]), makeNode('a'), makeNode('after'), end]
    assert.deepEqual(sorted(rethrows), ['a>after', 'after>end', 'start>try', 'try>a', 'try>end:error'].sort())
    const handles = [start, tryNode('try', 1, [{ label: 'error', count: 0 }]), makeNode('a'), makeNode('after'), end]
    assert.deepEqual(sorted(handles), ['a>after', 'after>end', 'start>try', 'try>a', 'try>after:error'].sort())
  })

  it('should draw one error edge per catch clause, each carrying on past the later ones', () => {
    const nodes = [start, tryNode('try', 1, [{ label: 'CallbackError', count: 1 }, { label: 'error', count: 2 }]), makeNode('a'), makeNode('c1'), makeNode('c2'), makeNode('c3'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>after', 'after>end', 'c1>after', 'c2>c3', 'c3>after', 'start>try', 'try>a', 'try>c1:CallbackError', 'try>c2:error'].sort())
  })

  it('should go back to the loop from a try at the end of a loop body', () => {
    const nodes = [start, loopNode('loop', 3), tryNode('try', 1, [{ label: 'error', count: 1 }]), makeNode('a'), makeNode('c'), end]
    assert.deepEqual(sorted(nodes), ['a>loop:next~back', 'c>loop:next~back', 'loop>end:done', 'loop>try', 'start>loop', 'try>a', 'try>c:error'].sort())
  })

  it('should send a catch with no durable work that continues back to the loop', () => {
    const nodes = [start, loopNode('loop', 3), tryNode('try', 1, [{ label: 'error', count: 0, loopJump: 'continue' }]), makeNode('a'), makeNode('b'), end]
    assert.deepEqual(sorted(nodes), ['a>b', 'b>loop:next~back', 'loop>end:done', 'loop>try', 'start>loop', 'try>a', 'try>loop:error~back'].sort())
  })

  it('should end the run from both paths of a try that ends a then-branch that returns', () => {
    const nodes = [start, makeNode('cond', 'condition', { thenCount: 3, thenReturns: true }), tryNode('try', 1, [{ label: 'error', count: 1 }]), makeNode('a'), makeNode('c'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>end', 'after>end', 'c>end', 'cond>after:no', 'cond>try:yes', 'start>cond', 'try>a', 'try>c:error'].sort())
  })

  it('should go round a loop at the end of a try block before skipping the catch', () => {
    const nodes = [start, tryNode('try', 2, [{ label: 'error', count: 1 }]), loopNode('loop', 1), makeNode('a'), makeNode('c'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>loop:next~back', 'after>end', 'c>after', 'loop>a', 'loop>after:done', 'start>try', 'try>c:error', 'try>loop'].sort())
  })

  it('should carry a nested try past the outer catch', () => {
    const nodes = [start, tryNode('outer', 3, [{ label: 'error', count: 1 }]), tryNode('inner', 1, [{ label: 'TimeoutError', count: 1 }]), makeNode('a'), makeNode('ic'), makeNode('oc'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>after', 'after>end', 'ic>after', 'inner>a', 'inner>ic:TimeoutError', 'oc>after', 'outer>inner', 'outer>oc:error', 'start>outer'].sort())
  })
})

describe('controlBetween (DV-3)', () => {
  it('finds a condition, loop or try between two operations, in either order', () => {
    const a = makeNode('a'), b = makeNode('b'), c = makeNode('c')
    const guard = makeNode('guard', 'condition', { thenExits: true })
    assert.equal(controlBetween([a, guard, b, c], a, b), true)
    assert.equal(controlBetween([a, guard, b, c], c, a), true)
    assert.equal(controlBetween([a, guard, b, c], b, c), false)
    assert.equal(controlBetween([a, makeNode('loop', 'loop', { bodyCount: 1 }), b], a, b), true)
    assert.equal(controlBetween([a, b], a, c), false)
  })
})

describe('branch ends and thrown errors (DV-47, DV-48, DV-49)', () => {
  const sorted = (nodes: WorkflowNode[]) => describeEdges(buildEdges(nodes)).sort()
  const tryNode = (id: string, bodyCount: number, catches: WorkflowNode['catches'], extra: Partial<WorkflowNode> = {}) => makeNode(id, 'try', { label: 'try', bodyCount, catches, ...extra })

  it('should send a guard that throws inside a try block to the try, not to End', () => {
    const nodes = [start, tryNode('try', 2, [{ label: 'error', count: 1 }]), makeNode('guard', 'condition', { thenExits: true, throws: true }), makeNode('a'), makeNode('c'), makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>after', 'after>end', 'c>after', 'guard>a:no', 'guard>try:yes', 'start>try', 'try>c:error', 'try>guard'].sort())
    assert.equal(buildEdges(nodes).find((edge) => edge.from === 'guard' && edge.label === 'yes')?.toError, true)
  })

  it('should still send a guard that throws outside any try to End, and one that returns inside a try to End', () => {
    assert.ok(sorted([start, makeNode('guard', 'condition', { thenExits: true, throws: true }), makeNode('a'), end]).includes('guard>end:yes'))
    const returns = [start, tryNode('try', 2, [{ label: 'error', count: 0 }]), makeNode('guard', 'condition', { thenExits: true }), makeNode('a'), end]
    assert.ok(sorted(returns).includes('guard>end:yes'))
  })

  it('should send a rethrow from an inner catch to the outer try', () => {
    const nodes = [start, tryNode('outer', 2, [{ label: 'error', count: 1 }]), tryNode('inner', 1, [{ label: 'error', count: 0, exits: true, throws: true }]), makeNode('a'), makeNode('oc'), end]
    assert.ok(sorted(nodes).includes('inner>outer:error'))
  })

  it('should mark every way out of a branch that ends with an if with durable work, then returns', () => {
    const branch = [makeNode('cond', 'condition', { thenCount: 1 }), makeNode('a')]
    markRangeEnd(branch, 'exit')
    assert.equal(branch[1].exits, true)
    assert.equal(branch[0].elseReturns, true)
    const nodes = [start, tryNode('try', 1, [{ label: 'error', count: 2 }]), makeNode('x'), ...branch, makeNode('after'), end]
    assert.deepEqual(sorted(nodes), ['a>end', 'after>end', 'cond>a:yes', 'cond>end:no', 'start>try', 'try>cond:error', 'try>x', 'x>after'].sort())
  })

  it('should end the run when a loop at the end of a branch is done, or jump for continue', () => {
    const branch = [makeNode('loop', 'loop', { bodyCount: 1 }), makeNode('a')]
    markRangeEnd(branch, 'exit')
    assert.equal(branch[0].doneExits, true)
    assert.ok(sorted([start, ...branch, makeNode('after'), end]).includes('loop>end:done'))
    const inner = [makeNode('cond', 'condition', { thenCount: 1 }), makeNode('b')]
    markRangeEnd(inner, 'continue')
    const nodes = [start, loopNode('outer', 3), makeNode('x'), ...inner, end]
    assert.ok(sorted(nodes).includes('cond>outer:no~back'))
    assert.ok(sorted(nodes).includes('b>outer:next~back'))
  })

  it('should draw a Python else clause after the try group, with errors only from the block', () => {
    const nodes = [start, tryNode('try', 2, [{ label: 'error', count: 1 }], { elseCount: 1 }), makeNode('guard', 'condition', { thenExits: true, throws: true }), makeNode('else'), makeNode('c'), end]
    const out = renderMermaid({ name: 'x', nodes, edges: buildEdges(nodes) }, { clicks: false }).split('\n').map((line) => line.trim())
    const open = out.indexOf('subgraph sub_try["try"]')
    assert.deepEqual(out.slice(open + 1, open + 5), ['guard{"guard"}', 'try_error(on error)', 'guard ~~~ try_error', 'end'])
  })
})

describe('labeled jumps, a throwing else and rejoins past a returning clause (DV-52, DV-47, DV-48)', () => {
  const sorted = (nodes: WorkflowNode[]) => describeEdges(buildEdges(nodes)).sort()

  it('should send a labeled continue to the outer loop', () => {
    const guard = makeNode('guard', 'condition', { thenExits: true, loopJump: 'continue', jumpDepth: 1 })
    const nodes = [start, loopNode('outer', 4), makeNode('a'), loopNode('inner', 2), guard, makeNode('b'), end]
    assert.ok(sorted(nodes).includes('guard>outer:yes~back'))
  })

  it('should send a labeled break past the outer loop', () => {
    const guard = makeNode('guard', 'condition', { thenExits: true, loopJump: 'break', jumpDepth: 1 })
    const nodes = [start, loopNode('outer', 3), loopNode('inner', 2), guard, makeNode('b'), makeNode('after'), end]
    assert.ok(sorted(nodes).includes('guard>after:yes'))
  })

  it('should send an else with only a throw inside a try to the catch', () => {
    const cond = makeNode('cond', 'condition', { thenCount: 1, elseReturns: true, elseThrows: true })
    const nodes = [start, makeNode('try', 'try', { label: 'try', bodyCount: 2, catches: [{ label: 'error', count: 1 }] }), cond, makeNode('a'), makeNode('c'), makeNode('after'), end]
    assert.ok(sorted(nodes).includes('cond>try:no'))
  })

  it('should rejoin the first clause after the chain when a later clause returns', () => {
    const a = makeNode('a', 'condition', { thenCount: 1, thenSkip: 2 })
    const b = makeNode('b', 'condition', { thenCount: 1, thenReturns: true })
    const nodes = [start, a, makeNode('x'), b, makeNode('y'), makeNode('tail'), end]
    const edges = sorted(nodes)
    assert.ok(edges.includes('x>tail'))
    assert.ok(edges.includes('y>end'))
  })
})

describe('finally on every path (DV-60)', () => {
  it('should send a return in a catch through the finally, then to End', () => {
    const nodes = [start, makeNode('try', 'try', { label: 'try', bodyCount: 1, catches: [{ label: 'error', count: 1 }], finallyCount: 1 }), makeNode('a'), makeNode('c', 'step', { exits: true }), makeNode('fin'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.deepEqual(edges, ['a>fin', 'after>end', 'c>fin', 'fin>after', 'fin>end', 'start>try', 'try>a', 'try>c:error'].sort())
  })
})

describe('finally after an empty catch that returns (DV-60)', () => {
  it('should send the catch through the finally', () => {
    const nodes = [start, makeNode('try', 'try', { label: 'try', bodyCount: 1, catches: [{ label: 'error', count: 0, exits: true }], finallyCount: 1 }), makeNode('a'), makeNode('fin'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.ok(edges.includes('try>fin:error'))
    assert.ok(edges.includes('fin>end'))
    assert.ok(edges.includes('fin>after'))
  })
})

describe('a throw in a try with only a finally (DV-60)', () => {
  it('should go through the finally to End', () => {
    const guard = makeNode('guard', 'condition', { thenExits: true, throws: true })
    const nodes = [start, makeNode('try', 'try', { label: 'try', bodyCount: 2, catches: [], finallyCount: 1 }), guard, makeNode('a'), makeNode('fin'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.ok(edges.includes('guard>fin:yes'))
    assert.ok(edges.includes('fin>end'))
  })
})

describe('a finally that only returns and throws reach (DV-60)', () => {
  it('should not go on to what follows the try', () => {
    const nodes = [start, makeNode('try', 'try', { label: 'try', bodyCount: 1, catches: [{ label: 'error', count: 1 }], finallyCount: 1 }), makeNode('a', 'step', { exits: true }), makeNode('c', 'step', { exits: true }), makeNode('fin'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.ok(edges.includes('fin>end'))
    assert.ok(!edges.includes('fin>after'))
  })
})

describe('a parallel that ends its branch (DV-52)', () => {
  it('should send its branches to the loop its continue names, or to End when it exits', () => {
    const par = (extra: Partial<WorkflowNode>) => makeNode('par', 'parallel', { branches: [{ name: 'b', dynamic: false, nodes: [makeNode('b')] }], exits: true, ...extra })
    assert.ok(describeEdges(buildEdges([start, loopNode('loop', 2), makeNode('a'), par({ loopJump: 'continue' }), makeNode('after'), end])).includes('b>loop:next~back'))
    assert.ok(describeEdges(buildEdges([start, par({}), makeNode('after'), end])).includes('b>end'))
  })
})

describe('a continue or break out of a try with a finally (DV-60)', () => {
  it('should go through the finally, then to the loop', () => {
    const tryNode = makeNode('try', 'try', { label: 'try', bodyCount: 2, catches: [{ label: 'error', count: 1 }], finallyCount: 1 })
    const guard = makeNode('guard', 'condition', { thenExits: true, loopJump: 'continue' })
    const nodes = [start, loopNode('loop', 6), tryNode, guard, makeNode('a'), makeNode('c'), makeNode('fin'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.ok(edges.includes('guard>fin:yes'))
    assert.ok(edges.includes('fin>loop:next~back'))
    assert.ok(edges.includes('fin>after'))
  })
})

describe('a break out of a loop that ends a branch (DV-52)', () => {
  it('should go where the loop goes when it is done, past the later clauses', () => {
    const chain = makeNode('case1', 'condition', { thenCount: 3, thenSkip: 1 })
    const guard = makeNode('stop', 'condition', { thenExits: true, loopJump: 'break' })
    const nodes = [start, chain, loopNode('loop', 2), guard, makeNode('a'), makeNode('other'), makeNode('tail'), end]
    const edges = describeEdges(buildEdges(nodes)).sort()
    assert.ok(edges.includes('loop>tail:done'))
    assert.ok(edges.includes('stop>tail:yes'))
    assert.ok(!edges.includes('stop>other:yes'))
  })
})

describe('a clause before a loop in a later clause (DV-52)', () => {
  it('should skip the loop, not go back into it', () => {
    const nodes = [start, makeNode('c1', 'condition', { thenCount: 1, thenSkip: 3 }), makeNode('x'), makeNode('c2', 'condition', { thenCount: 2 }), loopNode('loop', 1), makeNode('a'), makeNode('tail'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('x>tail'))
    assert.ok(!edges.some((edge) => edge.startsWith('x>loop')))
  })
})

describe('a loop whose body ends with a branch that returns (DV-48)', () => {
  it('should still go on after the loop when it is done', () => {
    const nodes = [start, loopNode('loop', 2), makeNode('c', 'condition', { thenCount: 1, thenReturns: true }), makeNode('a'), makeNode('after'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('loop>after:done'))
    assert.ok(edges.includes('a>end'))
  })
})

describe('a break out of a switch drawn as a condition chain (DV-55)', () => {
  it('should go past the whole switch, skipping the rest of the case', () => {
    const sw = makeNode('case1', 'condition', { thenCount: 4, thenSkip: 1, breakable: true })
    const inner = makeNode('a', 'condition', { thenCount: 2 })
    const guard = makeNode('x', 'condition', { thenExits: true, loopJump: 'break', breaksSwitch: true })
    const nodes = [start, sw, inner, guard, makeNode('work'), makeNode('more'), makeNode('other'), makeNode('tail'), end]
    const edges = describeEdges(buildEdges(nodes))
    assert.ok(edges.includes('x>tail:yes'))
    assert.ok(edges.includes('x>work:no'))
  })
})

describe('a break out of a labeled block of several units (DV-52)', () => {
  it('should go past the whole block, or one region further out with jumpDepth', () => {
    const guard = makeNode('x', 'condition', { thenExits: true, loopJump: 'break', breaksSwitch: true })
    const head = loopNode('loop', 2)
    Object.assign(head, { breakable: true, breakSpan: 3 })
    const nodes = [start, head, guard, makeNode('a'), makeNode('more'), makeNode('tail'), end]
    assert.ok(describeEdges(buildEdges(nodes)).includes('x>tail:yes'))
    const outer = makeNode('sw', 'condition', { thenCount: 2, thenSkip: 1, breakable: true })
    const inner = makeNode('inner', 'condition', { thenCount: 1, breakable: true })
    const deep = makeNode('b', 'step', { exits: true, loopJump: 'break', breaksSwitch: true, jumpDepth: 1 })
    assert.ok(describeEdges(buildEdges([start, outer, inner, deep, makeNode('other'), makeNode('tail'), end])).includes('b>tail:break'))
  })
})

describe('breakable regions that start at the guard, or two at one node (DV-52)', () => {
  it('should let a region start at the guard that leaves it', () => {
    const guard = makeNode('x', 'condition', { thenExits: true, loopJump: 'break', breaksSwitch: true, breakable: true, breakSpan: 2 })
    assert.ok(describeEdges(buildEdges([start, guard, makeNode('a'), makeNode('b'), makeNode('tail'), end])).includes('x>tail:yes'))
  })

  it('should leave the outer of two regions that start at one node', () => {
    const sw = makeNode('sw', 'condition', { thenCount: 2, breakable: true, outerBreakSpans: [3] })
    const deep = makeNode('b', 'step', { exits: true, loopJump: 'break', breaksSwitch: true, jumpDepth: 1 })
    assert.ok(describeEdges(buildEdges([start, sw, makeNode('a'), deep, makeNode('more'), makeNode('tail'), end])).includes('b>tail:break'))
  })
})

describe('a guard at the end of a loop inside a branch that returns', () => {
  it('should send "no" back to the loop', () => {
    const cond = makeNode('c', 'condition', { thenCount: 2, thenReturns: true })
    const guard = makeNode('g', 'condition', { thenExits: true })
    const loop = makeNode('loop', 'loop', { bodyCount: 1, doneExits: true })
    const edges = describeEdges(buildEdges([start, cond, loop, guard, makeNode('other'), end]))
    assert.ok(edges.includes('g>loop:no~back'))
    assert.ok(edges.includes('loop>end:done'))
  })
})
