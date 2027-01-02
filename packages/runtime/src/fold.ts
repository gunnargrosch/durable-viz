/**
 * Folds the flat event stream from GetDurableExecutionHistory into a tree of
 * operations, one node per operation id.
 *
 * Each event names its operation (`Id`) and the operation's parent context
 * (`ParentId`). Events arrive in EventId order, so one pass collects every
 * operation's state and a second pass links children to parents.
 */

import type {
  ExecutionStatus,
  ExecutionSummary,
  HistoryEvent,
  RunAttempt,
  RunKind,
  RunNode,
  RunStatus,
  RunTree,
} from './types.js'

/** Context SubTypes the SDKs write for their own containers. Anything else is a custom label. */
const CONTEXT_KINDS: Record<string, RunKind> = {
  Parallel: 'parallel',
  ParallelBranch: 'branch',
  Map: 'map',
  MapIteration: 'iteration',
  WaitForCallback: 'waitForCallback',
  WaitForCondition: 'waitForCondition',
  RunInChildContext: 'context',
  // Java writes its own sub type for withRetry blocks.
  WithRetry: 'context',
}

const EVENT_PREFIXES: Array<[prefix: string, kind: RunKind]> = [
  ['ChainedInvoke', 'invoke'],
  ['Callback', 'callback'],
  ['Context', 'context'],
  ['Step', 'step'],
  ['Wait', 'wait'],
]

const EXECUTION_STATUS: Record<string, ExecutionStatus> = {
  ExecutionStarted: 'RUNNING',
  ExecutionSucceeded: 'SUCCEEDED',
  ExecutionFailed: 'FAILED',
  ExecutionTimedOut: 'TIMED_OUT',
  ExecutionStopped: 'STOPPED',
  ExecutionPaused: 'PAUSED',
  ExecutionResumed: 'RUNNING',
}

/** Statuses where the run can still make progress. */
export function isExecutionActive(status: ExecutionStatus): boolean {
  return status === 'RUNNING' || status === 'PAUSING' || status === 'PAUSED'
}

const FINAL_STATUS: Record<string, RunStatus> = {
  Succeeded: 'succeeded',
  Failed: 'failed',
  TimedOut: 'timedOut',
  Stopped: 'stopped',
  Cancelled: 'cancelled',
}

function isoTime(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function splitEventType(eventType: string): { kind: RunKind; phase: string } | undefined {
  for (const [prefix, kind] of EVENT_PREFIXES) {
    if (eventType.startsWith(prefix)) return { kind, phase: eventType.slice(prefix.length) }
  }
  return undefined
}

function startedStatus(kind: RunKind): RunStatus {
  if (kind === 'wait') return 'waiting'
  if (kind === 'callback') return 'callback'
  return 'running'
}

/** Error type and message from an event's details, present only when execution data was read. */
function eventError(event: HistoryEvent): RunNode['error'] {
  for (const [key, value] of Object.entries(event)) {
    if (!key.endsWith('Details') || typeof value !== 'object' || value === null) continue
    const payload = (value as { Error?: { Payload?: { ErrorType?: string; ErrorMessage?: string } } }).Error?.Payload
    if (payload) return { type: payload.ErrorType, message: payload.ErrorMessage }
  }
  return undefined
}

function applyStepEvent(node: RunNode, phase: string, event: HistoryEvent, time: string | undefined): void {
  if (phase === 'Started') {
    node.attempts.push({ attempt: node.attempts.length + 1, status: 'running', startedAt: time })
    node.status = 'running'
    return
  }
  const retry = phase === 'Failed'
    ? event.StepFailedDetails?.RetryDetails
    : event.StepSucceededDetails?.RetryDetails
  let attempt: RunAttempt | undefined = node.attempts.at(-1)
  if (!attempt || attempt.status !== 'running') {
    // A replayed or AtMostOnce step can finish without a Started event of its own.
    attempt = { attempt: node.attempts.length + 1, status: 'running' }
    node.attempts.push(attempt)
  }
  if (retry?.CurrentAttempt !== undefined) attempt.attempt = retry.CurrentAttempt
  attempt.endedAt = time
  if (phase === 'Succeeded') {
    attempt.status = 'succeeded'
    node.status = 'succeeded'
    return
  }
  attempt.status = 'failed'
  const error = eventError(event)
  if (error) attempt.error = error
  if (retry?.NextAttemptDelaySeconds !== undefined) {
    attempt.nextAttemptDelaySeconds = retry.NextAttemptDelaySeconds
    node.status = 'retrying'
  } else {
    node.status = FINAL_STATUS[phase] ?? 'failed'
  }
}

function applyEvent(node: RunNode, kind: RunKind, phase: string, event: HistoryEvent): void {
  const time = isoTime(event.EventTimestamp)
  if (event.Name && !node.name) node.name = event.Name
  if (event.SubType && !node.subType) node.subType = event.SubType
  if (phase === 'Started' && !node.startedAt) node.startedAt = time

  const error = eventError(event)
  if (error) node.error = error

  if (kind === 'step') {
    applyStepEvent(node, phase, event, time)
  } else if (phase === 'Started') {
    node.status = startedStatus(node.kind)
  } else {
    node.status = FINAL_STATUS[phase] ?? node.status
  }

  if (phase !== 'Started' && node.status !== 'retrying') node.endedAt = time
  if (event.CallbackStartedDetails?.CallbackId) node.callbackId = event.CallbackStartedDetails.CallbackId
  if (event.ChainedInvokeStartedDetails) {
    node.target = event.ChainedInvokeStartedDetails.FunctionName
    node.tenantId = event.ChainedInvokeStartedDetails.TenantId
  }
}

function contextKind(subType: string | undefined): RunKind {
  return subType !== undefined ? CONTEXT_KINDS[subType] ?? 'context' : 'context'
}

/**
 * A wait-for-callback whose config sets a custom SubType loses the
 * "WaitForCallback" label. It still holds the callback it waits on, so it's
 * recognized by that child.
 */
function refineContextKinds(node: RunNode): void {
  for (const child of node.children) refineContextKinds(child)
  if (node.kind === 'context' && node.children.some((child) => child.kind === 'callback')) {
    node.kind = 'waitForCallback'
  }
  // A wait for callback is a context, so it starts as running. While its callback waits for an
  // answer and nothing else under it runs (the submitter step has finished), it's waiting too.
  if (node.kind === 'waitForCallback' && node.status === 'running') {
    const waiting = node.children.some((child) => child.kind === 'callback' && child.status === 'callback')
    const busy = node.children.some((child) => child.status === 'running' || child.status === 'retrying')
    if (waiting && !busy) node.status = 'callback'
  }
}

function sortChildren(node: RunNode): void {
  node.children.sort((a, b) => a.firstEventId - b.firstEventId)
  for (const child of node.children) sortChildren(child)
}

/** Fold history events (any order) and the execution summary into a run tree. */
export function foldHistory(events: HistoryEvent[], execution: ExecutionSummary = {}): RunTree {
  const ordered = [...events].sort((a, b) => (a.EventId ?? 0) - (b.EventId ?? 0))
  const executionArn = execution.DurableExecutionArn ?? ''
  const root: RunNode = {
    id: executionArn,
    name: execution.DurableExecutionName,
    kind: 'execution',
    status: 'running',
    attempts: [],
    firstEventId: 0,
    children: [],
  }

  const nodes = new Map<string, RunNode>()
  let executionStatus: ExecutionStatus = 'RUNNING'
  let invocations = 0
  let rootId: string | undefined

  for (const event of ordered) {
    const eventType = event.EventType ?? ''
    if (eventType === 'InvocationCompleted') {
      invocations++
      continue
    }
    if (eventType in EXECUTION_STATUS) {
      executionStatus = EXECUTION_STATUS[eventType]
      rootId ??= event.Id
      if (eventType === 'ExecutionStarted') root.startedAt = isoTime(event.EventTimestamp)
      else if (eventType !== 'ExecutionPaused' && eventType !== 'ExecutionResumed') root.endedAt = isoTime(event.EventTimestamp)
      root.name ??= event.Name
      // GetDurableExecution without execution data leaves out the error, so it comes from here.
      const executionError = eventError(event)
      if (executionError) root.error = executionError
      continue
    }

    const split = splitEventType(eventType)
    if (!split || !event.Id) continue

    let node = nodes.get(event.Id)
    if (!node) {
      const kind = split.kind === 'context' ? contextKind(event.SubType) : split.kind
      node = {
        id: event.Id,
        parentId: event.ParentId,
        kind,
        status: startedStatus(kind),
        attempts: [],
        firstEventId: event.EventId ?? 0,
        children: [],
      }
      nodes.set(event.Id, node)
    }
    applyEvent(node, split.kind, split.phase, event)
  }

  for (const node of nodes.values()) {
    const parent = node.parentId !== undefined && node.parentId !== rootId ? nodes.get(node.parentId) : undefined
    ;(parent ?? root).children.push(node)
  }
  sortChildren(root)
  refineContextKinds(root)

  const status = (execution.Status as ExecutionStatus | undefined) ?? executionStatus
  root.status = executionRunStatus(status)
  // An operation still open when the execution ended never finished: the run failed, timed out or
  // was stopped while it ran, such as a child context started together with a step that failed first.
  if (!isExecutionActive(status)) {
    for (const node of walkRun(root)) {
      if (['running', 'retrying', 'waiting', 'callback'].includes(node.status)) node.status = status === 'STOPPED' ? 'stopped' : 'cancelled'
    }
  }
  return {
    executionArn,
    name: root.name,
    status,
    version: execution.Version,
    startedAt: isoTime(execution.StartTimestamp) ?? root.startedAt,
    endedAt: isoTime(execution.EndTimestamp) ?? root.endedAt,
    error: execution.Error ? { type: execution.Error.ErrorType, message: execution.Error.ErrorMessage } : root.error,
    invocations,
    config: {
      functionArn: execution.FunctionArn,
      traceHeader: execution.TraceHeader?.XAmznTraceId,
      kmsKeyArn: execution.DurableConfig?.KMSKeyArn,
      retentionPeriodInDays: execution.DurableConfig?.RetentionPeriodInDays,
      executionTimeout: execution.DurableConfig?.ExecutionTimeout,
      pause: execution.PauseDetails
        ? {
          requestedAt: isoTime(execution.PauseDetails.PauseRequestTimestamp),
          reason: execution.PauseDetails.Reason,
          timeoutPaused: execution.PauseDetails.ExecutionTimeoutPaused,
        }
        : undefined,
    },
    root,
  }
}

function executionRunStatus(status: ExecutionStatus): RunStatus {
  switch (status) {
    case 'SUCCEEDED': return 'succeeded'
    case 'FAILED': return 'failed'
    case 'TIMED_OUT': return 'timedOut'
    case 'STOPPED': return 'stopped'
    case 'PAUSING':
    case 'PAUSED': return 'waiting'
    default: return 'running'
  }
}

/** Every node in the tree below the root, depth first. */
export function walkRun(node: RunNode): RunNode[] {
  return node.children.flatMap((child) => [child, ...walkRun(child)])
}
