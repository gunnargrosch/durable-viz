/**
 * Types for deployed durable executions: the raw history events and the tree
 * they fold into.
 */

import type { ExecutionStatus, RunStatus } from '@durable-viz/core'

export type { ExecutionStatus, RunStatus }

/** One event from GetDurableExecutionHistory. Only the fields the fold reads are typed. */
export interface HistoryEvent {
  EventType?: string
  EventId?: number
  Id?: string
  ParentId?: string
  Name?: string
  SubType?: string
  /** A Date from the SDK, or an ISO string from a saved fixture. */
  EventTimestamp?: Date | string
  StepFailedDetails?: { Error?: EventError; RetryDetails?: RetryDetails }
  StepSucceededDetails?: { RetryDetails?: RetryDetails }
  ChainedInvokeStartedDetails?: { FunctionName?: string; TenantId?: string }
  CallbackStartedDetails?: { CallbackId?: string }
  WaitStartedDetails?: { Duration?: number; ScheduledEndTimestamp?: Date | string }
  [details: string]: unknown
}

export interface RetryDetails {
  CurrentAttempt?: number
  NextAttemptDelaySeconds?: number
}

/** Error data in an event. Without IncludeExecutionData only `Truncated` is set. */
export interface EventError {
  Payload?: { ErrorType?: string; ErrorMessage?: string; ErrorData?: string; StackTrace?: string[] }
  Truncated?: boolean
}

/**
 * What a run node is. `branch` and `iteration` are the child contexts the SDK
 * creates for each parallel branch and map item when nesting is NESTED.
 */
export type RunKind =
  | 'execution'
  | 'step'
  | 'wait'
  | 'callback'
  | 'waitForCallback'
  | 'waitForCondition'
  | 'invoke'
  | 'parallel'
  | 'branch'
  | 'map'
  | 'iteration'
  | 'context'

export interface RunAttempt {
  attempt: number
  status: 'running' | 'succeeded' | 'failed'
  startedAt?: string
  endedAt?: string
  nextAttemptDelaySeconds?: number
  /** Why the attempt failed, when the history was read with execution data. */
  error?: { type?: string; message?: string }
}

export interface RunNode {
  /** Operation id from the history. The root uses the execution ARN. */
  id: string
  parentId?: string
  name?: string
  kind: RunKind
  /** SubType from the history, for example "Parallel", "Step" or a custom label. */
  subType?: string
  status: RunStatus
  startedAt?: string
  endedAt?: string
  /** Step attempts. Empty for other kinds. */
  attempts: RunAttempt[]
  callbackId?: string
  /** Invoke target function name. */
  target?: string
  tenantId?: string
  /** Error type and message, when the history was read with execution data. */
  error?: { type?: string; message?: string }
  /** EventId of the first event for this operation, used for ordering. */
  firstEventId: number
  children: RunNode[]
}

export interface RunTree {
  executionArn: string
  name?: string
  status: ExecutionStatus
  /** Function version the execution ran on. */
  version?: string
  startedAt?: string
  endedAt?: string
  error?: { type?: string; message?: string }
  /** Number of Lambda invocations (InvocationCompleted events), including replays. */
  invocations: number
  /** Execution settings and tracing from GetDurableExecution. */
  config: ExecutionConfig
  root: RunNode
}

export interface ExecutionConfig {
  functionArn?: string
  /** The X-Ray trace header the execution started with. */
  traceHeader?: string
  kmsKeyArn?: string
  retentionPeriodInDays?: number
  /** Execution timeout in seconds. */
  executionTimeout?: number
  pause?: { requestedAt?: string; reason?: string; timeoutPaused?: boolean }
}

/** The fields of GetDurableExecution that the tree uses. */
export interface ExecutionSummary {
  DurableExecutionArn?: string
  DurableExecutionName?: string
  FunctionArn?: string
  Status?: string
  Version?: string
  StartTimestamp?: Date | string
  EndTimestamp?: Date | string
  /** Only present when read with IncludeExecutionData. */
  Error?: { ErrorType?: string; ErrorMessage?: string; ErrorData?: string; StackTrace?: string[] }
  TraceHeader?: { XAmznTraceId?: string }
  DurableConfig?: { KMSKeyArn?: string; RetentionPeriodInDays?: number; ExecutionTimeout?: number }
  PauseDetails?: { PauseRequestTimestamp?: Date | string; Reason?: string; ExecutionTimeoutPaused?: boolean }
}
