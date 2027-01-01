/**
 * Read-only calls to the Lambda durable execution API.
 */

import {
  GetDurableExecutionCommand,
  GetDurableExecutionHistoryCommand,
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
  paginateListFunctions,
} from '@aws-sdk/client-lambda'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import { extractPayloads, type OperationPayloads } from '../details.js'
import { foldHistory } from '../fold.js'
import type { ExecutionSummary, HistoryEvent, RunTree } from '../types.js'
import { describeAwsError } from './errors.js'

export interface ClientOptions {
  profile?: string
  region: string
}

/** A Lambda client using the same credential chain as the AWS CLI (SSO, assume-role, environment). */
export function createLambdaClient({ profile, region }: ClientOptions): LambdaClient {
  return new LambdaClient({
    region,
    credentials: fromNodeProviderChain(profile ? { profile } : {}),
  })
}

/** Region and function name from a durable execution ARN. */
export function parseExecutionArn(executionArn: string): { region: string; accountId: string; functionName: string; qualifier?: string } | undefined {
  const match = executionArn.match(/^arn:aws[\w-]*:lambda:([\w-]+):(\d{12}):function:([^:/]+)(?::([^/]+))?\/durable-execution\//)
  if (!match) return undefined
  return { region: match[1], accountId: match[2], functionName: match[3], qualifier: match[4] }
}

export interface DurableFunctionSummary {
  name: string
  arn: string
  runtime?: string
  lastModified?: string
}

/** Functions in the region that have durable execution turned on. */
export async function listDurableFunctions(client: LambdaClient, profile?: string): Promise<DurableFunctionSummary[]> {
  const functions: DurableFunctionSummary[] = []
  try {
    for await (const page of paginateListFunctions({ client }, {})) {
      for (const fn of page.Functions ?? []) {
        if (!fn.DurableConfig || !fn.FunctionName || !fn.FunctionArn) continue
        functions.push({ name: fn.FunctionName, arn: fn.FunctionArn, runtime: fn.Runtime, lastModified: fn.LastModified })
      }
    }
  } catch (error) {
    throw describeAwsError(error, 'lambda:ListFunctions', profile)
  }
  return functions.sort((a, b) => a.name.localeCompare(b.name))
}

export interface ExecutionListItem {
  executionArn: string
  name?: string
  status?: string
  startedAt?: string
  endedAt?: string
}

/** The newest executions of a function, newest first. */
export async function listExecutions(
  client: LambdaClient,
  functionName: string,
  options: { limit?: number; statuses?: string[]; profile?: string } = {},
): Promise<ExecutionListItem[]> {
  const limit = options.limit ?? 50
  const executions: ExecutionListItem[] = []
  let marker: string | undefined
  try {
    do {
      const page = await client.send(new ListDurableExecutionsByFunctionCommand({
        FunctionName: functionName,
        Statuses: options.statuses as never,
        // No ReverseOrder: Lambda lists newest first by default, and ReverseOrder: true means
        // oldest first here. (GetDurableExecutionHistory uses the same name the other way round.)
        MaxItems: Math.min(limit, 1000),
        Marker: marker,
      }))
      for (const execution of page.DurableExecutions ?? []) {
        if (!execution.DurableExecutionArn) continue
        executions.push({
          executionArn: execution.DurableExecutionArn,
          name: execution.DurableExecutionName,
          status: execution.Status,
          startedAt: execution.StartTimestamp?.toISOString(),
          endedAt: execution.EndTimestamp?.toISOString(),
        })
      }
      marker = page.NextMarker
    } while (marker && executions.length < limit)
  } catch (error) {
    throw describeAwsError(error, 'lambda:ListDurableExecutionsByFunction', options.profile)
  }
  return executions
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
    .slice(0, limit)
}

async function readHistory(client: LambdaClient, executionArn: string, includeData: boolean): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = []
  let marker: string | undefined
  do {
    const page = await client.send(new GetDurableExecutionHistoryCommand({
      DurableExecutionArn: executionArn,
      IncludeExecutionData: includeData,
      MaxItems: 1000,
      Marker: marker,
    }))
    events.push(...((page.Events ?? []) as HistoryEvent[]))
    marker = page.NextMarker
  } while (marker)
  return events
}

/**
 * Input, result and error payloads of some operations of a run. Reads the
 * whole history with execution data, so call it on request, not for every run.
 * Pass the execution ARN as an operation id for the execution's own payloads.
 */
export async function loadPayloads(
  client: LambdaClient,
  executionArn: string,
  operationIds: string[],
  options: { profile?: string } = {},
): Promise<Record<string, OperationPayloads>> {
  const operations = operationIds.filter((id) => id !== executionArn)
  const payloads: Record<string, OperationPayloads> = {}
  if (operations.length > 0) {
    try {
      Object.assign(payloads, extractPayloads(await readHistory(client, executionArn, true), operations))
    } catch (error) {
      throw describeAwsError(error, 'lambda:GetDurableExecutionHistory', options.profile)
    }
  }
  // The execution ARN stands for the execution's own input, result and error.
  if (operations.length < operationIds.length) {
    try {
      const execution = await client.send(new GetDurableExecutionCommand({ DurableExecutionArn: executionArn, IncludeExecutionData: true }))
      payloads[executionArn] = {
        input: execution.InputPayload,
        result: execution.Result,
        errors: execution.Error
          ? [{ type: execution.Error.ErrorType, message: execution.Error.ErrorMessage, data: execution.Error.ErrorData, stackTrace: execution.Error.StackTrace }]
          : [],
        truncated: false,
      }
    } catch (error) {
      throw describeAwsError(error, 'lambda:GetDurableExecution', options.profile)
    }
  }
  return payloads
}

/** When and what was deployed as the version a run executed. */
export interface DeployedVersion {
  version: string
  lastModified?: string
  codeSha256?: string
}

export interface LoadedRun {
  tree: RunTree
  /** Missing when the version lookup is not allowed or the version was deleted. */
  deployed?: DeployedVersion
}

/**
 * Load and fold one execution. The history is first read without payloads.
 * When something failed, it is read again with execution data, only to pick
 * up the error messages.
 */
export async function loadRun(client: LambdaClient, executionArn: string, options: { profile?: string } = {}): Promise<LoadedRun> {
  let execution: ExecutionSummary
  let events: HistoryEvent[]
  try {
    // Without execution data: Input, result and error text are read only on request.
    execution = await client.send(new GetDurableExecutionCommand({ DurableExecutionArn: executionArn, IncludeExecutionData: false }))
  } catch (error) {
    throw describeAwsError(error, 'lambda:GetDurableExecution', options.profile)
  }
  try {
    events = await readHistory(client, executionArn, false)
    if (events.some((event) => /Failed|TimedOut$/.test(event.EventType ?? ''))) {
      events = await readHistory(client, executionArn, true)
    }
  } catch (error) {
    throw describeAwsError(error, 'lambda:GetDurableExecutionHistory', options.profile)
  }

  const tree = foldHistory(events, execution)
  return { tree, deployed: await loadDeployedVersion(client, executionArn, execution.Version) }
}

async function loadDeployedVersion(client: LambdaClient, executionArn: string, version: string | undefined): Promise<DeployedVersion | undefined> {
  const parsed = parseExecutionArn(executionArn)
  if (!parsed || !version) return undefined
  try {
    const config = await client.send(new GetFunctionConfigurationCommand({ FunctionName: parsed.functionName, Qualifier: version }))
    return { version, lastModified: config.LastModified, codeSha256: config.CodeSha256 }
  } catch {
    // Optional detail: Without lambda:GetFunctionConfiguration the overlay still works.
    return { version }
  }
}
