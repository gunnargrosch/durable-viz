/**
 * Runs each deployed example with its recording cases, answers the callbacks
 * the run waits on, and saves the execution history as a test fixture.
 *
 * Run: AWS_PROFILE=<profile> AWS_REGION=<region> node recording/record.ts [file-or-runtime...]
 *
 * Payloads are never saved: The history is read with IncludeExecutionData off.
 * The account id in ARNs is replaced with 123456789012.
 */

import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXAMPLES, functionName, type Example, type RecordingCase } from './examples.ts'

const recordingDir = dirname(fileURLToPath(import.meta.url))
const fixturesDir = resolve(recordingDir, '../packages/runtime/test-fixtures/histories')

// The AWS SDK is installed in recording/typescript, not at the repo root.
const requireFromRecording = createRequire(join(recordingDir, 'typescript', 'package.json'))
const lambda = requireFromRecording('@aws-sdk/client-lambda') as typeof import('@aws-sdk/client-lambda')

const client = new lambda.LambdaClient({})
const POLL_MS = 3000
const RUN_TIMEOUT_MS = 15 * 60 * 1000
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED'])

interface HistoryEvent {
  EventType?: string
  EventId?: number
  Id?: string
  CallbackStartedDetails?: { CallbackId?: string }
  [key: string]: unknown
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function startRun(fn: string, recordingCase: RecordingCase): Promise<string> {
  const executionName = `${recordingCase.name}-${Date.now()}`
  await client.send(new lambda.InvokeCommand({
    FunctionName: `${fn}:live`,
    InvocationType: 'Event',
    DurableExecutionName: executionName,
    Payload: new TextEncoder().encode(JSON.stringify(recordingCase.input)),
  }))
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(2000)
    const listed = await client.send(new lambda.ListDurableExecutionsByFunctionCommand({ FunctionName: fn }))
    const match = listed.DurableExecutions?.find((execution) => execution.DurableExecutionName === executionName)
    if (match?.DurableExecutionArn) return match.DurableExecutionArn
  }
  throw new Error(`Execution ${executionName} of ${fn} did not show up`)
}

async function readHistory(executionArn: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = []
  let marker: string | undefined
  do {
    const page = await client.send(new lambda.GetDurableExecutionHistoryCommand({
      DurableExecutionArn: executionArn,
      IncludeExecutionData: false,
      MaxItems: 1000,
      Marker: marker,
    }))
    events.push(...((page.Events ?? []) as HistoryEvent[]))
    marker = page.NextMarker
  } while (marker)
  return events
}

async function answerCallbacks(events: HistoryEvent[], answered: Set<string>, recordingCase: RecordingCase): Promise<void> {
  const mode = recordingCase.callbacks
  if (mode === 'none') return
  const closed = new Set(events
    .filter((event) => event.EventType?.startsWith('Callback') && event.EventType !== 'CallbackStarted')
    .map((event) => event.Id))
  for (const event of events) {
    const callbackId = event.CallbackStartedDetails?.CallbackId
    if (event.EventType !== 'CallbackStarted' || !callbackId || closed.has(event.Id) || answered.has(callbackId)) continue
    answered.add(callbackId)
    if (mode === 'fail') {
      await client.send(new lambda.SendDurableExecutionCallbackFailureCommand({
        CallbackId: callbackId,
        Error: { ErrorType: 'Rejected', ErrorMessage: 'Rejected by the recording script' },
      }))
    } else {
      const result = recordingCase.callbackResult ?? { approved: mode !== 'reject', notes: 'Answered by the recording script' }
      await client.send(new lambda.SendDurableExecutionCallbackSuccessCommand({
        CallbackId: callbackId,
        Result: new TextEncoder().encode(JSON.stringify(result)),
      }))
    }
  }
}

/**
 * Replaces the account id in ARNs, and callback ids (base64 text that embeds
 * the function ARN) with stable placeholders.
 */
function sanitize<T>(value: T, accountId: string): T {
  const callbackIds = new Map<string, string>()
  const text = JSON.stringify(value, (key, field: unknown) => {
    if (key === 'CallbackId' && typeof field === 'string') {
      if (!callbackIds.has(field)) callbackIds.set(field, `callback-${callbackIds.size + 1}`)
      return callbackIds.get(field)
    }
    return field
  })
  return JSON.parse(text.replaceAll(accountId, '123456789012')) as T
}

async function recordCase(example: Example, recordingCase: RecordingCase): Promise<void> {
  const fn = functionName(example)
  const label = `${example.file} ${recordingCase.name}`
  const executionArn = await startRun(fn, recordingCase)
  const accountId = executionArn.split(':')[4]
  const answered = new Set<string>()
  const deadline = Date.now() + RUN_TIMEOUT_MS

  let execution = await client.send(new lambda.GetDurableExecutionCommand({ DurableExecutionArn: executionArn }))
  while (!TERMINAL.has(execution.Status ?? '')) {
    if (Date.now() > deadline) {
      await client.send(new lambda.StopDurableExecutionCommand({ DurableExecutionArn: executionArn }))
      throw new Error(`${label}: Still running after ${RUN_TIMEOUT_MS / 60000} minutes, stopped it`)
    }
    await answerCallbacks(await readHistory(executionArn), answered, recordingCase)
    await sleep(POLL_MS)
    execution = await client.send(new lambda.GetDurableExecutionCommand({ DurableExecutionArn: executionArn }))
  }

  const events = await readHistory(executionArn)
  const fixture = sanitize({
    example: example.file,
    runtime: example.runtime,
    case: recordingCase.name,
    input: recordingCase.input,
    execution: {
      DurableExecutionArn: execution.DurableExecutionArn,
      DurableExecutionName: execution.DurableExecutionName,
      Status: execution.Status,
      Version: execution.Version,
      StartTimestamp: execution.StartTimestamp,
      EndTimestamp: execution.EndTimestamp,
      Error: execution.Error,
    },
    events,
  }, accountId)

  mkdirSync(fixturesDir, { recursive: true })
  const fixtureFile = join(fixturesDir, `${fn.replace(/^dviz-/, '')}.${recordingCase.name}.json`)
  writeFileSync(fixtureFile, `${JSON.stringify(fixture, null, 2)}\n`)
  console.log(`${label}: ${execution.Status}, ${events.length} events`)
}

const filters = process.argv.slice(2)
const selected = EXAMPLES.filter((example) =>
  filters.length === 0 || filters.includes(example.runtime) || filters.includes(example.file))

const failures: string[] = []
await Promise.all(selected.flatMap((example) => example.cases.map(async (recordingCase) => {
  try {
    await recordCase(example, recordingCase)
  } catch (error) {
    failures.push(`${example.file} ${recordingCase.name}: ${(error as Error).message}`)
  }
})))

if (failures.length > 0) {
  console.error(`\n${failures.length} case(s) failed:\n${failures.join('\n')}`)
  process.exitCode = 1
}
