/**
 * What to show when a node of an overlay is clicked: The run operations behind
 * it, with their attempts, and on request their input and result payloads.
 */

import type { NodeKind, OverlayNode, RunOverlay, WorkflowGraph, WorkflowNode } from '@durable-viz/core'
import { walkRun } from './fold.js'
import type { HistoryEvent, RunAttempt, RunKind, RunNode, RunStatus, RunTree } from './types.js'

/** One run operation behind a node. Loop iterations and map items each have their own. */
export interface RunOperationDetail {
  id: string
  name?: string
  kind: RunKind
  subType?: string
  status: RunStatus
  startedAt?: string
  endedAt?: string
  durationMs?: number
  attempts: RunAttempt[]
  error?: { type?: string; message?: string }
  target?: string
  tenantId?: string
  callbackId?: string
}

/** The execution as a whole, shown for the Start and End nodes. */
export interface ExecutionDetail {
  executionArn: string
  name?: string
  /** The last part of the execution ARN, which the console calls the invocation ID. */
  invocationId?: string
  status: string
  startedAt?: string
  endedAt?: string
  durationMs?: number
  version?: string
  invocations: number
  functionArn?: string
  traceHeader?: string
  kmsKeyArn?: string
  retentionPeriodInDays?: number
  executionTimeout?: number
  pause?: { requestedAt?: string; reason?: string; timeoutPaused?: boolean }
  error?: { type?: string; message?: string }
}

export interface NodeDetail {
  nodeId: string
  label: string
  kind: NodeKind | RunKind | 'execution'
  sourceLine?: number
  status: OverlayNode['status'] | string
  operations: RunOperationDetail[]
  /** Set for the Start and End nodes and the `__execution` entry. */
  execution?: ExecutionDetail
}

/** Key of the execution's own entry in overlayDetails, for a details button outside the diagram. */
export const EXECUTION_DETAIL_KEY = '__execution'

function executionDetail(tree: RunTree): ExecutionDetail {
  const durationMs = tree.startedAt && tree.endedAt ? Math.max(0, Date.parse(tree.endedAt) - Date.parse(tree.startedAt)) : undefined
  return {
    executionArn: tree.executionArn,
    name: tree.name,
    invocationId: tree.executionArn.match(/\/durable-execution\/[^/]+\/([^/]+)$/)?.[1],
    status: tree.status,
    startedAt: tree.startedAt,
    endedAt: tree.endedAt,
    durationMs,
    version: tree.version,
    invocations: tree.invocations,
    functionArn: tree.config.functionArn,
    traceHeader: tree.config.traceHeader,
    kmsKeyArn: tree.config.kmsKeyArn,
    retentionPeriodInDays: tree.config.retentionPeriodInDays,
    executionTimeout: tree.config.executionTimeout,
    pause: tree.config.pause,
    error: tree.error,
  }
}

function durationMs(run: RunNode): number | undefined {
  if (!run.startedAt || !run.endedAt) return undefined
  return Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
}

function operationDetail(run: RunNode): RunOperationDetail {
  return {
    id: run.id,
    name: run.name,
    kind: run.kind,
    subType: run.subType,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: durationMs(run),
    attempts: run.attempts,
    error: run.error,
    target: run.target,
    tenantId: run.tenantId,
    callbackId: run.callbackId ?? run.children.find((child) => child.kind === 'callback')?.callbackId,
  }
}

function allNodes(nodes: WorkflowNode[]): WorkflowNode[] {
  return nodes.flatMap((node) => [
    node,
    ...allNodes(node.children ?? []),
    ...(node.branches ?? []).flatMap((branch) => allNodes(branch.nodes)),
  ])
}

/**
 * Details for every node the overlay has run data for, keyed by node id. Run
 * operations that match nothing in the source are keyed as `unmatched_<index>`,
 * the ids the card renderer gives them.
 */
export function overlayDetails(graph: WorkflowGraph, overlay: RunOverlay, tree: RunTree): Record<string, NodeDetail> {
  const runs = new Map(walkRun(tree.root).map((run) => [run.id, run]))
  const details: Record<string, NodeDetail> = {}
  const execution = executionDetail(tree)
  const executionEntry = (nodeId: string, sourceLine?: number): NodeDetail => ({
    nodeId, label: tree.name ?? 'Execution', kind: 'execution', sourceLine, status: tree.status, operations: [], execution,
  })
  details[EXECUTION_DETAIL_KEY] = executionEntry(EXECUTION_DETAIL_KEY)
  for (const node of allNodes(graph.nodes)) {
    if (node.kind === 'start' || node.kind === 'end') {
      details[node.id] = executionEntry(node.id, node.sourceLine)
      continue
    }
    const run = overlay.nodes[node.id]
    if (!run) continue
    details[node.id] = {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      sourceLine: node.sourceLine,
      status: run.status,
      operations: run.runIds.map((id) => runs.get(id)).filter((op): op is RunNode => op !== undefined).map(operationDetail),
    }
  }
  overlay.unmatched.forEach((unmatched, index) => {
    const run = runs.get(unmatched.id)
    details[`unmatched_${index}`] = {
      nodeId: `unmatched_${index}`,
      label: unmatched.name ?? unmatched.kind,
      kind: unmatched.kind as RunKind,
      status: unmatched.status,
      operations: run ? [operationDetail(run)] : [],
    }
  })
  return details
}

export interface ErrorPayload {
  type?: string
  message?: string
  data?: string
  stackTrace?: string[]
}

/** Input, result and errors of one operation, from a history read with execution data. */
export interface OperationPayloads {
  input?: string
  result?: string
  errors: ErrorPayload[]
  /** True when a payload was too large for the history and was cut off. */
  truncated: boolean
}

interface PayloadField {
  Payload?: unknown
  Truncated?: boolean
}

/** Pull the input, result and error payloads of the given operations out of the history. */
export function extractPayloads(events: HistoryEvent[], operationIds: string[]): Record<string, OperationPayloads> {
  const wanted = new Set(operationIds)
  const payloads: Record<string, OperationPayloads> = {}
  for (const event of events) {
    if (!event.Id || !wanted.has(event.Id)) continue
    const entry = payloads[event.Id] ??= { errors: [], truncated: false }
    for (const [key, value] of Object.entries(event)) {
      if (!key.endsWith('Details') || typeof value !== 'object' || value === null) continue
      const { Input, Result, Error: error } = value as { Input?: PayloadField; Result?: PayloadField; Error?: PayloadField }
      if (typeof Input?.Payload === 'string') entry.input = Input.Payload
      if (typeof Result?.Payload === 'string') entry.result = Result.Payload
      if (error?.Payload && typeof error.Payload === 'object') {
        const { ErrorType, ErrorMessage, ErrorData, StackTrace } = error.Payload as {
          ErrorType?: string; ErrorMessage?: string; ErrorData?: string; StackTrace?: string[]
        }
        entry.errors.push({ type: ErrorType, message: ErrorMessage, data: ErrorData, stackTrace: StackTrace })
      }
      if (Input?.Truncated || Result?.Truncated || error?.Truncated) {
        // Without execution data every payload is marked truncated, so only count it when one is present.
        if (Input?.Payload !== undefined || Result?.Payload !== undefined || error?.Payload !== undefined) entry.truncated = true
      }
    }
  }
  return payloads
}
