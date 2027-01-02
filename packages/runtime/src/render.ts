/**
 * Views of a run without source: A workflow graph built from the run itself,
 * and a plain text tree for the terminal.
 */

import { buildEdges, formatBatchFailures, formatDuration } from '@durable-viz/core'
import type { ImageLabelItem, NodeKind, OverlayNode, RunOverlay, WorkflowGraph, WorkflowNode } from '@durable-viz/core'
import { walkRun } from './fold.js'
import { batchFailures } from './batch.js'
import type { DeployedVersion } from './aws/client.js'
import type { SourceDrift } from './drift.js'
import type { RunKind, RunNode, RunTree } from './types.js'

const NODE_KIND: Record<RunKind, NodeKind> = {
  execution: 'start',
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

function durationMs(run: RunNode): number | undefined {
  if (!run.startedAt || !run.endedAt) return undefined
  return Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
}

function overlayFor(run: RunNode): OverlayNode {
  const failures = batchFailures(run)
  return {
    runIds: [run.id],
    status: run.status,
    attempts: run.attempts.length,
    durationMs: durationMs(run),
    error: run.error?.message,
    ...(failures && { batchFailures: failures }),
  }
}

/**
 * A graph of what the run did, for drawing it without the handler source. Each
 * operation is a node. Parallel branches and map items become branches, and
 * child contexts hold their operations as children. The SDK's own internals of
 * a wait for callback are left out.
 */
export function runTreeToGraph(tree: RunTree): { graph: WorkflowGraph; overlay: RunOverlay } {
  const overlayNodes: Record<string, OverlayNode> = {}
  let counter = 0

  const toNode = (run: RunNode): WorkflowNode => {
    const node: WorkflowNode = {
      id: `run_${++counter}`,
      kind: NODE_KIND[run.kind],
      label: run.name ?? run.subType ?? run.kind,
    }
    if (run.target) node.target = run.target
    if (run.tenantId) node.tenantId = run.tenantId
    if (run.subType && !['Step', 'Wait', 'Callback', 'ChainedInvoke', 'Parallel', 'Map', 'WaitForCallback', 'RunInChildContext'].includes(run.subType)) {
      node.subType = run.subType
    }
    overlayNodes[node.id] = overlayFor(run)

    if (run.kind === 'parallel' || run.kind === 'map') {
      const wrapped = run.children.filter((child) => child.kind === 'branch' || child.kind === 'iteration')
      const direct = run.children.filter((child) => child.kind !== 'branch' && child.kind !== 'iteration')
      node.branches = [
        ...wrapped.map((child) => ({
          name: child.name ?? child.kind,
          dynamic: run.kind === 'map',
          nodes: child.children.length > 0 ? child.children.map(toNode) : [toNode({ ...child, kind: 'step' })],
        })),
        ...direct.map((child) => ({ name: child.name ?? child.kind, dynamic: run.kind === 'map', nodes: [toNode(child)] })),
      ]
    } else if ((run.kind === 'context' || run.kind === 'branch' || run.kind === 'iteration') && run.children.length > 0) {
      node.children = run.children.map(toNode)
    }
    return node
  }

  const start: WorkflowNode = { id: 'node_start', kind: 'start', label: 'Start' }
  const end: WorkflowNode = { id: 'node_end', kind: 'end', label: 'End' }
  const nodes = [start, ...tree.root.children.map(toNode)]
  const finished = tree.status !== 'RUNNING' && tree.status !== 'PAUSING' && tree.status !== 'PAUSED'
  if (finished) nodes.push(end)

  const graph: WorkflowGraph = { name: tree.name ?? 'execution', nodes, edges: buildEdges(nodes) }
  const allIds = (list: WorkflowNode[]): WorkflowNode[] =>
    list.flatMap((node) => [node, ...allIds(node.children ?? []), ...(node.branches ?? []).flatMap((branch) => allIds(branch.nodes))])
  const ids = new Set(allIds(nodes).map((node) => node.id))
  const takenEdges = [
    ...graph.edges,
    ...allIds(nodes).flatMap((node) => node.children?.length
      ? [{ from: node.id, to: node.children[0].id }, ...buildEdges(node.children)]
      : []),
  ].filter((edge) => ids.has(edge.from) && ids.has(edge.to)).map((edge) => `${edge.from}->${edge.to}`)

  return {
    graph,
    overlay: {
      executionArn: tree.executionArn,
      executionName: tree.name,
      executionStatus: tree.status,
      version: tree.version,
      nodes: overlayNodes,
      takenEdges,
      unmatched: [],
    },
  }
}

function formatMs(ms: number | undefined): string {
  return ms === undefined ? '' : formatDuration(ms)
}

const STATUS_WORD: Record<string, string> = {
  running: 'running',
  retrying: 'retrying',
  waiting: 'waiting',
  callback: 'waiting for callback',
  succeeded: 'succeeded',
  failed: 'FAILED',
  timedOut: 'TIMED OUT',
  stopped: 'stopped',
  cancelled: 'cancelled',
}

/** A plain text summary of a run, one line per operation. */
export function formatRunText(tree: RunTree, options: { overlay?: RunOverlay; graph?: WorkflowGraph } = {}): string {
  const total = tree.startedAt && tree.endedAt ? Date.parse(tree.endedAt) - Date.parse(tree.startedAt) : undefined
  const header = [
    `${tree.name ?? tree.executionArn}: ${tree.status}`,
    tree.version ? `version ${tree.version}` : undefined,
    `${tree.invocations} invocation${tree.invocations === 1 ? '' : 's'}`,
    total !== undefined ? formatMs(total) : undefined,
  ].filter(Boolean).join(', ')
  const lines = [header]
  if (tree.error?.message) lines.push(`  Error: ${tree.error.type ? `${tree.error.type}: ` : ''}${tree.error.message}`)
  lines.push('')

  const visit = (run: RunNode, depth: number) => {
    const name = run.name ?? '(unnamed)'
    const parts = [STATUS_WORD[run.status] ?? run.status]
    if (run.attempts.length > 1) parts.push(`${run.attempts.length} attempts`)
    const ms = durationMs(run)
    if (ms !== undefined) parts.push(formatMs(ms))
    const failures = batchFailures(run)
    if (failures) parts.push(formatBatchFailures(failures))
    const target = run.target ? ` -> ${run.target}` : ''
    lines.push(`${'  '.repeat(depth + 1)}${run.kind} ${name}${target}  [${parts.join(', ')}]`)
    if (run.error?.message) lines.push(`${'  '.repeat(depth + 2)}${run.error.message}`)
    if (run.kind === 'waitForCallback' || run.kind === 'waitForCondition') return
    for (const child of run.children) visit(child, depth + 1)
  }
  for (const child of tree.root.children) visit(child, 0)

  if (options.overlay && options.graph) {
    const labels = new Map<string, WorkflowNode>()
    const collect = (list: WorkflowNode[]) => {
      for (const node of list) {
        labels.set(node.id, node)
        collect(node.children ?? [])
        for (const branch of node.branches ?? []) collect(branch.nodes)
      }
    }
    collect(options.graph.nodes)
    const notRun = Object.entries(options.overlay.nodes)
      .filter(([, node]) => node.status === 'notRun')
      .map(([id]) => labels.get(id))
      .filter((node): node is WorkflowNode => node !== undefined)
    if (notRun.length > 0) {
      lines.push('', 'Not run:')
      for (const node of notRun) lines.push(`  ${node.kind} ${node.label}${node.sourceLine ? ` (line ${node.sourceLine})` : ''}`)
    }
    if (options.overlay.unmatched.length > 0) {
      lines.push('', 'Not in source (the handler may have changed since this run):')
      for (const run of options.overlay.unmatched) lines.push(`  ${run.kind} ${run.name ?? '(unnamed)'}`)
    }
  }
  return lines.join('\n')
}

/** How many operations ran, by status. */
export function countByStatus(tree: RunTree): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const run of walkRun(tree.root)) counts[run.status] = (counts[run.status] ?? 0) + 1
  return counts
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * A date as `2026-12-08 13:27:24` in UTC. Used as the text until the page
 * script formats `data-time` elements in the viewer's time zone and format.
 */
export function plainDateTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

/**
 * A time for the details panel script to format (see detailsPanelScript). The
 * prefix goes in front of the formatted date, inside the same element.
 */
export function timeHtml(iso: string, prefix = ''): string {
  return `<span data-time="${escapeHtml(iso)}" data-time-prefix="${escapeHtml(prefix)}">${escapeHtml(prefix + plainDateTime(iso))}</span>`
}

/**
 * The line under a page header that names the run: Its status, version,
 * invocations, error, and a note when the source may not match the run.
 * `actions` is extra HTML, such as buttons, placed at the end of the line, and
 * `titleHtml` replaces the execution name, for example with a picker.
 */
export function runBannerHtml(
  tree: RunTree,
  options: { deployed?: DeployedVersion; drift?: SourceDrift; unmatched?: number; actions?: string; titleHtml?: string } = {},
): string {
  const parts = [
    options.titleHtml ?? `<strong>${escapeHtml(tree.name ?? tree.executionArn)}</strong>`,
    `<span class="run-status run-${tree.status.toLowerCase()}">${tree.status.replace('_', ' ')}</span>`,
  ]
  if (tree.version) {
    const deployedAt = options.deployed?.lastModified ? timeHtml(options.deployed.lastModified, ', deployed ') : ''
    parts.push(`<span>version ${escapeHtml(tree.version)}${deployedAt}</span>`)
  }
  parts.push(`<span>${tree.invocations} invocation${tree.invocations === 1 ? '' : 's'}</span>`)
  if (options.actions) parts.push(`<span class="run-actions">${options.actions}</span>`)
  const notes: string[] = []
  if (tree.error?.message) notes.push(`<div class="run-error">${escapeHtml(tree.error.message)}</div>`)
  if (options.drift?.message) notes.push(`<div class="run-drift">${escapeHtml(options.drift.message)}</div>`)
  const unmatched = options.unmatched ?? 0
  if (unmatched > 0) notes.push(`<div class="run-drift">${escapeHtml(unmatchedNote(unmatched))}</div>`)
  return `<div class="run-banner">${parts.join('')}${notes.join('')}</div>`
}

function unmatchedNote(count: number): string {
  return `${count} operation${count === 1 ? '' : 's'} in this run ${count === 1 ? 'is' : 'are'} not in the source. ${count === 1 ? 'It is' : 'They are'} shown under "Not in source".`
}

/** The longest run error an image label shows. An image can't scroll, so a stack trace is cut. */
const LABEL_ERROR_LENGTH = 160

/**
 * The run banner as rows for the label of an exported image (imageLabel in @durable-viz/core):
 * the execution name, status, version and invocations, then the run's error and the notes that
 * the source may not match the run. Times are left out: the image has no viewer time zone.
 */
export function runImageLabelRows(
  tree: RunTree,
  options: { drift?: SourceDrift; unmatched?: number } = {},
): ImageLabelItem[][] {
  const summary: ImageLabelItem[] = [
    { text: tree.name ?? tree.executionArn, style: 'strong' },
    { text: tree.status.replace('_', ' '), style: 'status', status: tree.status },
  ]
  if (tree.version) summary.push({ text: `version ${tree.version}`, style: 'text' })
  summary.push({ text: `${tree.invocations} invocation${tree.invocations === 1 ? '' : 's'}`, style: 'text' })
  const rows: ImageLabelItem[][] = [summary]
  const error = tree.error?.message?.replace(/\s+/g, ' ').trim()
  if (error) rows.push([{ text: error.length > LABEL_ERROR_LENGTH ? `${error.slice(0, LABEL_ERROR_LENGTH - 3)}...` : error, style: 'error' }])
  if (options.drift?.message) rows.push([{ text: options.drift.message, style: 'warning' }])
  const unmatched = options.unmatched ?? 0
  if (unmatched > 0) rows.push([{ text: unmatchedNote(unmatched), style: 'warning' }])
  return rows
}

/** CSS for runBannerHtml. Uses --dv-fg, --dv-muted and --dv-border from the page. */
export function runBannerCss(): string {
  return `
.run-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; padding: 6px 16px; border-bottom: 1px solid var(--dv-border); font-size: 12px; color: var(--dv-muted); flex-shrink: 0; }
.run-banner strong { color: var(--dv-fg); font-weight: 600; }
.run-status { padding: 1px 8px; border-radius: 999px; font-size: 10px; font-weight: 600; color: #fff; background: #6e7681; }
.run-status.run-succeeded { background: #238636; }
.run-status.run-failed, .run-status.run-timed_out { background: #da3633; }
.run-status.run-running, .run-status.run-pausing, .run-status.run-paused { background: #1f6feb; }
.run-actions { margin-left: auto; display: flex; gap: 4px; }
.run-actions button { background: var(--dv-card); border: 1px solid var(--dv-border); color: var(--dv-fg); padding: 2px 8px; border-radius: 4px; cursor: pointer; font: inherit; font-size: 12px; }
.run-actions button:hover { border-color: var(--dv-muted); }
.run-error, .run-drift { flex-basis: 100%; }
.run-error { color: #f85149; }
.run-drift { color: #d29922; }
`
}
