/**
 * Render a WorkflowGraph as a Mermaid flowchart.
 */

import { buildEdges, edgeKey, formatBatchFailures, hasBranchLayout, type NodeKind, type OverlayNode, type RunOverlay, type WorkflowGraph, type WorkflowNode, type WorkflowEdge } from '../graph.js'
import { cardGroupForKind, cardIconForKind, cardKindLabel } from './card-theme.js'

export interface MermaidOptions {
  direction?: 'TD' | 'LR'
  /**
   * "classic" uses colored Mermaid shapes and renders anywhere Mermaid does.
   * "card" emits HTML labels and class names meant for a page that loads the
   * card theme CSS (see card-theme.ts). Defaults to "classic".
   */
  style?: 'classic' | 'card'
  /**
   * A deployed run to draw on the graph (card style only). Nodes get a status
   * class and run details, and nodes and edges the run did not reach are dimmed.
   */
  overlay?: RunOverlay
  /**
   * Write Mermaid click callbacks (onNodeClick, onRunNodeClick) for a page that
   * defines them, such as the extension's panel. Leave them out (false) for
   * Markdown, where they do nothing. Defaults to true.
   */
  clicks?: boolean
}

const RUN_STATUS_LABEL: Record<OverlayNode['status'], string> = {
  running: 'running',
  retrying: 'retrying',
  waiting: 'waiting',
  callback: 'waiting for callback',
  succeeded: 'succeeded',
  failed: 'failed',
  timedOut: 'timed out',
  stopped: 'stopped',
  cancelled: 'cancelled',
  notRun: 'not run',
}

/** Run kinds from @durable-viz/runtime, drawn with the closest static kind's icon. */
const RUN_KIND_AS_NODE_KIND: Record<string, NodeKind> = {
  step: 'step',
  wait: 'wait',
  callback: 'createCallback',
  waitForCallback: 'waitForCallback',
  waitForCondition: 'waitForCondition',
  invoke: 'invoke',
  parallel: 'parallel',
  branch: 'runInChildContext',
  map: 'map',
  iteration: 'runInChildContext',
  context: 'runInChildContext',
}

/** Format a duration for a card, for example 850 ms, 4.2 s, 3 min. */
export function formatDuration(ms: number): string {
  if (ms < 1) return '<1 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(ms < 600_000 ? 1 : 0)} min`
  return `${(ms / 3_600_000).toFixed(1)} h`
}

/** Run details for a card: status, how many times it ran, attempts and time. */
function runMeta(run: OverlayNode): string {
  const parts = [RUN_STATUS_LABEL[run.status]]
  if (run.runIds.length > 1) parts.push(`x${run.runIds.length}`)
  if (run.attempts > Math.max(run.runIds.length, 1)) parts.push(`${run.attempts} attempts`)
  if (run.durationMs !== undefined) parts.push(formatDuration(run.durationMs))
  if (run.batchFailures) parts.push(formatBatchFailures(run.batchFailures))
  return `<span class='dv-run'><span class='dv-run-dot'></span>${escQuoted(parts.join(' · '))}</span>`
}

/** Hover text for a card with run details: Status, runs, attempts, time and the last error. */
function runTooltip(run: OverlayNode): string {
  const lines = [`Status: ${RUN_STATUS_LABEL[run.status]}`]
  if (run.runIds.length > 1) lines.push(`Ran ${run.runIds.length} times`)
  if (run.attempts > 0) lines.push(`Attempts: ${run.attempts}`)
  if (run.durationMs !== undefined) lines.push(`Time: ${formatDuration(run.durationMs)}`)
  if (run.batchFailures) lines.push(formatBatchFailures(run.batchFailures))
  if (run.error) lines.push(`Error: ${run.error}`)
  // Mermaid entity codes keep quotes and line breaks out of the label syntax.
  return escQuoted(lines.join('\n')).replace(/'/g, '#39;').replace(/\n/g, '#10;')
}

/** CSS class for a run status, for example dv-run-timedout. */
function runClass(status: OverlayNode['status']): string {
  return `dv-run-${status.toLowerCase()}`
}

/** Escape text for use inside Mermaid node labels. */
function esc(text: string): string {
  return text.replace(/"/g, "'").replace(/[[\]{}()<>|]/g, ' ')
}

/**
 * Escape text for a quoted Mermaid label. Inside quotes, parentheses, brackets,
 * braces and pipes are safe, so code like `items.iter()` keeps them. Characters
 * that Mermaid would read as markup or an entity are written as entity codes.
 */
function escQuoted(text: string): string {
  return text
    .replace(/#/g, '#35;')
    .replace(/"/g, '#quot;')
    .replace(/</g, '#lt;')
    .replace(/>/g, '#gt;')
}

/** Break long labels at spaces so node width does not depend on the renderer's own wrapping. */
function wrapLabel(text: string, maxLineLength = 24): string {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(' ')) {
    if (current && (current + ' ' + word).length > maxLineLength) {
      lines.push(current)
      current = word
    } else {
      current = current ? `${current} ${word}` : word
    }
  }
  if (current) lines.push(current)
  return lines.join('<br>')
}

/** When a combinator finishes, in the words parallel's completion configs use. promise.all needs none, like a default parallel. */
const COMBINATOR_RULE: Partial<Record<WorkflowNode['kind'], string>> = {
  promiseAny: 'first successful',
  promiseRace: 'first to finish',
  promiseAllSettled: 'all completed',
}

function buildAnnotation(node: WorkflowNode): string {
  const parts: string[] = []
  if (node.nestingType === 'FLAT') parts.push('flat')
  if (node.completionConfig) parts.push(node.completionConfig)
  const combinatorRule = COMBINATOR_RULE[node.kind]
  if (combinatorRule && !node.completionConfig) parts.push(combinatorRule)
  if (node.stepSemantics) parts.push(node.stepSemantics)
  if (node.pauses) parts.push('can pause')
  if (node.tenantId) parts.push(`tenant ${node.tenantId}`)
  if (node.subType) parts.push(`subtype ${node.subType}`)
  if (node.maxConcurrency != null) parts.push(`concurrency ${node.maxConcurrency}`)
  if (parts.length === 0) return ''
  return '<br>' + parts.join('<br>')
}

function buildCardMeta(node: WorkflowNode): string {
  const parts = buildAnnotation(node).split('<br>').filter((part) =>
    part && !((node.kind === 'microvm' || node.kind === 'agentcore') && part.startsWith('subtype '))
  )
  return parts.length ? `<span class='dv-meta'>${parts.join(' · ')}</span>` : ''
}

/** Card-style node: terminals are circles, everything else is a rectangle with an icon and two text lines. */
function cardShape(node: WorkflowNode, run?: OverlayNode): string {
  if (node.kind === 'start' || node.kind === 'end') {
    return `(("<span class='dv-terminal-label'>${escQuoted(node.label)}</span>"))`
  }
  // The "on error" node at the foot of a try group is a small label, not a card.
  if (node.kind === 'try') return `(["<span class='dv-kind'>${escQuoted(node.label)}</span>"])`
  const icon = cardIconForKind(node.kind)
  const iconHtml = icon ? `<span class='dv-icon dv-i-${icon}'></span>` : ''
  // A started-together group's kind line says what it is, so its name line counts the operations.
  const name = node.startedTogether ? `${node.branches?.length ?? 0} operations` : escQuoted(node.label)
  const kindLabel = cardKindLabel(node)
  const runHtml = run ? runMeta(run) : ''
  const tooltip = run ? ` title='${runTooltip(run)}'` : ''
  return `["<div class='dv-card'${tooltip}>${iconHtml}<span class='dv-text'><span class='dv-kind'>${kindLabel}</span><span class='dv-name'>${name}</span>${buildCardMeta(node)}${runHtml}</span></div>"]`
}

function shapeForKind(node: WorkflowNode): string {
  const quoted = node.kind === 'loop' || node.kind === 'condition'
  const text = node.kind === 'loop'
    ? wrapLabel(escQuoted(node.label))
    : node.kind === 'condition'
      ? escQuoted(node.label)
      : esc(node.label)
  const label = (quoted ? `"${text}${buildAnnotation(node)}"` : text + buildAnnotation(node))
  switch (node.kind) {
    case 'start':
    case 'end':
      return `([${label}])`
    case 'step':
      return `[${label}]`
    case 'invoke':
      return `[/${label}\\]`
    case 'parallel':
    case 'map':
    case 'promiseAll':
    case 'promiseAny':
    case 'promiseRace':
    case 'promiseAllSettled':
      return `{{${label}}}`
    case 'wait':
    case 'waitForCallback':
    case 'createCallback':
    case 'waitForCondition':
      return `((${label}))`
    case 'runInChildContext':
    case 'withRetry':
    case 'microvm':
    case 'agentcore':
      return `[[${label}]]`
    case 'condition':
      return `{${label}}`
    case 'loop':
    case 'try':
      return `(${label})`
    default:
      return `[${label}]`
  }
}

/** Escape text for use in edge labels — no parens, brackets, or pipes. */
function escEdge(text: string): string {
  return text.replace(/[[\]{}()<>|]/g, ' ').replace(/\s+/g, ' ').trim()
}

function renderEdge(edge: WorkflowEdge): string {
  // Back-edges to a loop header are dashed so they read as "repeat"
  const arrow = edge.style === 'back' ? '-.->' : '-->'
  if (edge.label) {
    const label = `&nbsp;&nbsp;${escEdge(edge.label)}&nbsp;&nbsp;`
    return `  ${edge.from} ${arrow}|${label}| ${edge.to}`
  }
  return `  ${edge.from} ${arrow} ${edge.to}`
}

/** Leaf nodes inside a container body, used as exits to the next workflow node. */
function exitIds(node: WorkflowNode): string[] {
  if (!node.children?.length) return [node.id]
  const childEdges = buildEdges(node.children)
  const sources = new Set(childEdges.map((edge) => edge.from))
  const leaves = node.children.filter((child) => !sources.has(child.id))
  if (leaves.length === 0) return [node.id]
  return leaves.flatMap((leaf) => exitIds(leaf))
}

function styleForKind(node: WorkflowNode): string | undefined {
  switch (node.kind) {
    case 'start':
    case 'end':
      return `style ${node.id} fill:#5b8ab4,stroke:#4a7293,color:#e8edf2`
    case 'step':
      return `style ${node.id} fill:#4a8c72,stroke:#3d7360,color:#e0efe8`
    case 'invoke':
      return `style ${node.id} fill:#b8873a,stroke:#967032,color:#f5edd8`
    case 'parallel':
    case 'map':
    case 'promiseAll':
    case 'promiseAny':
    case 'promiseRace':
    case 'promiseAllSettled':
      return `style ${node.id} fill:#7b6b9e,stroke:#655883,color:#e8e3f0`
    case 'wait':
    case 'waitForCallback':
    case 'createCallback':
    case 'waitForCondition':
      return `style ${node.id} fill:#b05a5a,stroke:#8f4a4a,color:#f2e0e0`
    case 'runInChildContext':
    case 'withRetry':
      return `style ${node.id} fill:#4a849e,stroke:#3d6d83,color:#deedf3`
    case 'microvm':
      return `style ${node.id} fill:#9b573c,stroke:#7d4630,color:#f7e7df`
    case 'agentcore':
      return `style ${node.id} fill:#3f7d70,stroke:#32645a,color:#e0f0ec`
    case 'condition':
      return `style ${node.id} fill:#6b71a8,stroke:#575c8a,color:#e3e4f0`
    case 'loop':
      return `style ${node.id} fill:#7d8a3e,stroke:#657131,color:#eef0dc`
    default:
      return undefined
  }
}

export function renderMermaid(graph: WorkflowGraph, options?: MermaidOptions): string {
  const direction = options?.direction ?? 'TD'
  const card = options?.style === 'card'
  const overlay = card ? options?.overlay : undefined
  const shape = card
    ? (node: WorkflowNode) => cardShape(node, overlay?.nodes[node.id])
    : shapeForKind
  const lines: string[] = [`graph ${direction}`]

  // Mermaid numbers links in the order they are written. Untaken ones are dimmed by index.
  const takenEdges = new Set(overlay?.takenEdges ?? [])
  let linkIndex = 0
  const dimmedLinks: number[] = []
  const pushEdge = (indent: string, edge: WorkflowEdge, key: string) => {
    lines.push(`${indent}${renderEdge(edge)}`)
    if (overlay && !takenEdges.has(key)) dimmedLinks.push(linkIndex)
    linkIndex++
  }
  if (graph.otel) {
    const mode = graph.otel.environmentVariable
      ? `selected by ${graph.otel.environmentVariable}${graph.otel.modes?.length ? ` (${graph.otel.modes.join(' or ')})` : ''}`
      : graph.otel.mode === 'custom'
        ? `custom registration${graph.otel.registration ? ` (${graph.otel.registration})` : ''}`
        : `${graph.otel.mode} mode`
    lines.push(`  %% OTel plugin: ${mode}, Workflow span "${graph.otel.workflowSpanName}"`)
  }
  if (graph.telemetry) {
    const exporters = graph.telemetry.exporters.length ? graph.telemetry.exporters.join(', ') : 'default exporter'
    lines.push(`  %% Telemetry plugin: records to ${exporters}, no spans`)
  }

  // Collect all nodes for styling and click callbacks
  const allNodes: WorkflowNode[] = []
  const topLevelExits = new Map<string, string[]>()
  for (const node of graph.nodes) topLevelExits.set(node.id, exitIds(node))

  const subgraphStyle = (subId: string) => card ? '' :
    `  style ${subId} fill:transparent,stroke:#444,stroke-width:1px,stroke-dasharray:5 5,rx:8,ry:8`

  // Loop bodies are the flat nodes that follow a loop node. Track where each
  // open loop subgraph ends so nested loops close in the right order.
  const openLoops: { subId: string; endIndex: number; errorNode?: WorkflowNode }[] = []

  // A top-level try block is a group labelled "try" with no node of its own (DV-38). Edges into the
  // try go to its first operation, and its error edges leave from the group.
  const topLevelTries = new Set(graph.nodes.filter((node) => node.kind === 'try').map((node) => node.id))
  const tryEntry = new Map<string, string>()
  for (let i = graph.nodes.length - 1; i >= 0; i--) {
    const node = graph.nodes[i]
    const first = graph.nodes[i + 1]
    if (node.kind === 'try' && first) tryEntry.set(node.id, tryEntry.get(first.id) ?? first.id)
  }

  // A child context or retry block: The container node and its body in one group, with the
  // body's own edges. A body exits to the next node from its last operation.
  const emitContainer = (indent: string, node: WorkflowNode) => {
    const subId = `sub_${node.id}`
    lines.push(`${indent}subgraph ${subId}[" "]`)
    lines.push(`${indent}  ${node.id}${shape(node)}`)
    pushEdge(indent, { from: node.id, to: node.children![0].id, style: 'back' }, edgeKey({ from: node.id, to: node.children![0].id }))
    for (const child of node.children!) {
      allNodes.push(child)
      lines.push(`${indent}  ${child.id}${shape(child)}`)
    }
    const childExits = new Map<string, string[]>()
    for (const child of node.children!) childExits.set(child.id, exitIds(child))
    for (const edge of buildEdges(node.children!)) {
      for (const from of childExits.get(edge.from) ?? [edge.from]) {
        pushEdge(indent, { ...edge, from }, edgeKey(edge))
      }
    }
    lines.push(`${indent}end`)
    if (!card) lines.push(subgraphStyle(subId))
  }

  // A parallel, map or combinator: The hub node outside a group, and its branch nodes inside it. A
  // parallel inside a branch gets a group of its own, nested in this one.
  const emitBranches = (indent: string, node: WorkflowNode) => {
    lines.push(`${indent}${node.id}${shape(node)}`)
    const subId = `sub_${node.id}`
    lines.push(`${indent}subgraph ${subId}[" "]`)
    for (const branch of node.branches ?? []) {
      for (const bNode of branch.nodes) {
        allNodes.push(bNode)
        if (hasBranchLayout(bNode)) {
          emitBranches(`${indent}  `, bNode)
        } else if (bNode.children?.length) {
          // A child context in a branch, such as Go's durable.Go or Java's runInChildContextAsync
          // passed to a combinator: Its body goes in a nested group, and the branch exits from
          // its last operation, as a top-level child context does.
          emitContainer(`${indent}  `, bNode)
          topLevelExits.set(bNode.id, exitIds(bNode))
        } else {
          lines.push(`${indent}  ${bNode.id}${shape(bNode)}`)
        }
      }
    }
    lines.push(`${indent}end`)
    if (!card) lines.push(`${indent}${subgraphStyle(subId).trimStart()}`)
  }

  // Emit node definitions, using subgraphs for parallel/map branches and loop bodies
  graph.nodes.forEach((node, index) => {
    if (!tryEntry.has(node.id)) allNodes.push(node)

    const hasBranches = hasBranchLayout(node)
    const hasChildren = node.children?.length

    if (hasBranches) {
      emitBranches('  ', node)
    } else if (hasChildren) {
      emitContainer('  ', node)
    } else if (node.kind === 'try' && tryEntry.has(node.id)) {
      const subId = `sub_${node.id}`
      lines.push(`  subgraph ${subId}["try"]`)
      // The error edges leave from an "on error" node at the foot of the group. Mermaid attaches an
      // edge from a group to one of the nodes inside it, so an edge from the group itself can read as
      // coming from that node.
      const errorNode: WorkflowNode = { id: `${node.id}_error`, kind: 'try', label: 'on error', sourceLine: node.sourceLine }
      // A Python else clause runs after the block, outside the group (DV-49).
      openLoops.push({ subId, endIndex: Math.min(index + Math.max((node.bodyCount ?? 1) - (node.elseCount ?? 0), 1), graph.nodes.length - 1), errorNode })
    } else if (node.kind === 'loop') {
      // The loop header sits outside the subgraph, like a parallel hub
      lines.push(`  ${node.id}${shape(node)}`)
      const bodyEnd = Math.min(index + Math.max(node.bodyCount ?? 1, 1), graph.nodes.length - 1)
      const subId = `sub_${node.id}`
      lines.push(`  subgraph ${subId}[" "]`)
      openLoops.push({ subId, endIndex: bodyEnd })
    } else {
      lines.push(`  ${node.id}${shape(node)}`)
    }

    // Close every loop subgraph whose body ends at this node
    while (openLoops.length > 0 && openLoops[openLoops.length - 1].endIndex <= index) {
      const closed = openLoops.pop()!
      if (closed.errorNode) {
        allNodes.push(closed.errorNode)
        lines.push(`  ${closed.errorNode.id}${shape(closed.errorNode)}`)
        // An invisible link keeps the node below the block's last operation.
        lines.push(`  ${graph.nodes[closed.endIndex].id} ~~~ ${closed.errorNode.id}`)
        linkIndex++
      }
      lines.push('  end')
      if (!card) lines.push(subgraphStyle(closed.subId))
    }
  })

  lines.push('')

  // Edges. A container body exits to the next workflow node from its last
  // nested operation, not from the container node itself.
  for (const edge of graph.edges) {
    // An error thrown inside a try block goes to its "on error" node (DV-47).
    // An edge into a try ends at its box, so it doesn't cross the box's "try" title on the way to the
    // first operation. An error thrown inside goes to its "on error" node (DV-47).
    const to = edge.toError && topLevelTries.has(edge.to) ? `${edge.to}_error` : tryEntry.has(edge.to) ? `sub_${edge.to}` : edge.to
    if (topLevelTries.has(edge.from)) {
      // The way into the block is drawn by the edges into the try. An error edge leaves the group.
      if (edge.to === graph.nodes[graph.nodes.findIndex((node) => node.id === edge.from) + 1]?.id && !edge.label) continue
      pushEdge('', { ...edge, from: `${edge.from}_error`, to }, edgeKey(edge))
      continue
    }
    for (const from of topLevelExits.get(edge.from) ?? [edge.from]) {
      pushEdge('', { ...edge, from, to }, edgeKey(edge))
    }
  }

  // Run operations that match nothing in the source, in a group of their own.
  const unmatchedRuns = new Map<string, OverlayNode>()
  if (overlay && overlay.unmatched.length > 0) {
    lines.push(`  subgraph sub_unmatched["Not in source"]`)
    overlay.unmatched.forEach((run, index) => {
      const node: WorkflowNode = {
        id: `unmatched_${index}`,
        kind: RUN_KIND_AS_NODE_KIND[run.kind] ?? 'step',
        label: run.name ?? run.kind,
      }
      const runNode: OverlayNode = { runIds: [run.id], status: run.status, attempts: 0 }
      allNodes.push(node)
      unmatchedRuns.set(node.id, runNode)
      lines.push(`    ${node.id}${cardShape(node, runNode)}`)
    })
    lines.push('  end')
  }

  if (dimmedLinks.length > 0) {
    lines.push(`  linkStyle ${dimmedLinks.join(',')} stroke-opacity:0.25`)
  }

  lines.push('')

  // A finished run dims the conditions and loops it never reached, like the operations.
  // They have no run data, so a taken edge into one is the only sign the run got there.
  const finishedRun = overlay !== undefined && !['RUNNING', 'PAUSING', 'PAUSED'].includes(overlay.executionStatus)
  const enteredIds = new Set([...takenEdges].map((key) => key.split('->')[1]))

  // Styles
  for (const node of allNodes) {
    if (card) {
      lines.push(`  class ${node.id} dv-${cardGroupForKind(node.kind)}`)
      const run = overlay?.nodes[node.id] ?? unmatchedRuns.get(node.id)
      if (run) lines.push(`  class ${node.id} ${runClass(run.status)}`)
      else if (finishedRun && node.kind === 'try' && node.id.endsWith('_error')) {
        const tryId = node.id.slice(0, -'_error'.length)
        const errorTaken = graph.edges.some((edge) => ((edge.from === tryId && edge.label !== undefined) || (edge.to === tryId && edge.toError)) && takenEdges.has(edgeKey(edge)))
        if (!errorTaken) lines.push(`  class ${node.id} ${runClass('notRun')}`)
      } else if (finishedRun && (node.kind === 'condition' || node.kind === 'loop') && !enteredIds.has(node.id)) {
        lines.push(`  class ${node.id} ${runClass('notRun')}`)
      }
      continue
    }
    const style = styleForKind(node)
    if (style) lines.push(`  ${style}`)
  }

  // Click callbacks. With a run drawn, a node with run data opens its details
  // (onRunNodeClick with the node id). Other nodes jump to their source line.
  for (const node of options?.clicks === false ? [] : allNodes) {
    // Start and End open the details of the execution as a whole.
    if (overlay && (overlay.nodes[node.id] || unmatchedRuns.has(node.id) || node.kind === 'start' || node.kind === 'end')) {
      lines.push(`  click ${node.id} call onRunNodeClick("${node.id}")`)
    } else if (node.sourceLine != null) {
      lines.push(`  click ${node.id} call onNodeClick(${node.sourceLine})`)
    }
  }

  return lines.join('\n')
}
