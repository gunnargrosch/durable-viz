import { UsageError } from './platform.js'

/** The statuses ListDurableExecutionsByFunction can filter on, in the order its documentation lists them. */
export const EXECUTION_STATUSES = ['RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED', 'DELETING', 'PAUSING', 'PAUSED'] as const
export type ExecutionStatusFilter = (typeof EXECUTION_STATUSES)[number]

export const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 1000

/** The command-line values that pick or list executions. */
export interface ExecutionCliOptions {
  function?: string
  status?: string
  listExecutions?: boolean
  limit?: string
  durableExecutionArn?: string
  history?: string
  open?: boolean
  image?: string
}

/** What the command line asks for: one execution to draw, a list to print, or neither. */
export type ExecutionRequest =
  | { kind: 'none' }
  | { kind: 'newest'; functionName: string; status?: ExecutionStatusFilter }
  | { kind: 'list'; functionName: string; status?: ExecutionStatusFilter; limit: number }

/**
 * Check `--function`, `--status`, `--list-executions` and `--limit` against each other and the
 * other run options. An option that would be ignored is an error, so a script learns that its
 * command did something other than what it asked for.
 */
export function parseExecutionRequest(raw: ExecutionCliOptions, file: string | undefined): ExecutionRequest {
  if (raw.status !== undefined && !raw.function) throw new UsageError('--status only works with --function.')
  if (raw.limit !== undefined && !raw.listExecutions) throw new UsageError('--limit only works with --list-executions.')
  if (raw.listExecutions && !raw.function) throw new UsageError('--list-executions needs --function <name>.')
  if (!raw.function) return { kind: 'none' }

  if (raw.durableExecutionArn) throw new UsageError('Pass --function or --durable-execution-arn, not both.')
  if (raw.history) throw new UsageError('Pass --function or --history, not both.')

  let status: ExecutionStatusFilter | undefined
  if (raw.status !== undefined) {
    const upper = raw.status.toUpperCase()
    if (!(EXECUTION_STATUSES as readonly string[]).includes(upper)) {
      throw new UsageError(`--status must be one of ${EXECUTION_STATUSES.join(', ')}, not ${raw.status}.`)
    }
    status = upper as ExecutionStatusFilter
  }

  if (!raw.listExecutions) return { kind: 'newest', functionName: raw.function, ...(status ? { status } : {}) }

  if (raw.open || raw.image) throw new UsageError('--list-executions prints a list, so it cannot be used with --open or --image. Draw one execution with --function alone, or with --durable-execution-arn.')
  if (file) throw new UsageError('--list-executions takes no handler file.')
  let limit = DEFAULT_LIST_LIMIT
  if (raw.limit !== undefined) {
    limit = Number(raw.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new UsageError(`--limit must be a whole number from 1 to ${MAX_LIST_LIMIT}, not ${raw.limit}.`)
    }
  }
  return { kind: 'list', functionName: raw.function, limit, ...(status ? { status } : {}) }
}

/** The Region in a function ARN (`arn:aws:lambda:us-west-2:123456789012:function:orders`), if it is one. */
export function functionArnRegion(functionName: string): string | undefined {
  return /^arn:aws[\w-]*:lambda:([\w-]+):\d{12}:function:/.exec(functionName)?.[1]
}

/** One execution from a listing. */
export interface ListedExecution {
  executionArn: string
  name?: string
  status?: string
  startedAt?: string
  endedAt?: string
}

/** Executions as an aligned table, newest first, with times in UTC so they sort and compare the same everywhere. */
export function formatExecutionList(executions: ListedExecution[]): string {
  const rows = executions.map((execution) => [execution.startedAt ?? '-', execution.status ?? '-', execution.name ?? '-', execution.executionArn])
  const header = ['STARTED', 'STATUS', 'NAME', 'ARN']
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)))
  const line = (cells: string[]) => cells.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ')
  return [line(header), ...rows.map(line)].join('\n')
}

/** What was found, or why nothing was, in words for stderr. */
export function describeNoExecutions(functionName: string, region: string, status?: string): string {
  return `${functionName} has no durable executions${status ? ` with status ${status}` : ''} in ${region}.`
}

/** The line that says which execution `--function` picked, for stderr. */
export function describeChosenExecution(functionName: string, execution: ListedExecution): string {
  const details = [execution.status, execution.startedAt && `started ${execution.startedAt}`].filter(Boolean).join(', ')
  return `Newest execution of ${functionName}: ${execution.name ?? execution.executionArn}${details ? ` (${details})` : ''}`
}
