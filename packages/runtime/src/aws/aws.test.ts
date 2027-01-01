import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockClient } from 'aws-sdk-client-mock'
import {
  GetDurableExecutionCommand,
  GetDurableExecutionHistoryCommand,
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
  ListFunctionsCommand,
} from '@aws-sdk/client-lambda'
import { listDurableFunctions, listExecutions, loadPayloads, loadRun, parseExecutionArn } from './client.js'
import { describeAwsError, DurableVizAwsError } from './errors.js'
import { listProfiles, RegionError, resolveRegion } from './profiles.js'

const ARN = 'arn:aws:lambda:us-west-2:123456789012:function:orders:3/durable-execution/run-1/abc'
const lambdaMock = mockClient(LambdaClient)
const client = new LambdaClient({ region: 'us-west-2', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })

beforeEach(() => lambdaMock.reset())

describe('parseExecutionArn', () => {
  it('should read region, account, function and qualifier', () => {
    assert.deepEqual(parseExecutionArn(ARN), { region: 'us-west-2', accountId: '123456789012', functionName: 'orders', qualifier: '3' })
  })

  it('should reject an ARN that is not a durable execution', () => {
    assert.equal(parseExecutionArn('arn:aws:lambda:us-west-2:123456789012:function:orders'), undefined)
  })
})

describe('listDurableFunctions', () => {
  it('should keep only functions with durable execution, across pages', async () => {
    lambdaMock.on(ListFunctionsCommand)
      .resolvesOnce({ Functions: [{ FunctionName: 'b', FunctionArn: 'arn:b', DurableConfig: {} }, { FunctionName: 'plain', FunctionArn: 'arn:p' }], NextMarker: 'm' })
      .resolvesOnce({ Functions: [{ FunctionName: 'a', FunctionArn: 'arn:a', DurableConfig: { ExecutionTimeout: 60 } }] })
    const functions = await listDurableFunctions(client)
    assert.deepEqual(functions.map((fn) => fn.name), ['a', 'b'])
  })

  it('should name the IAM action when access is denied', async () => {
    lambdaMock.on(ListFunctionsCommand).rejects(Object.assign(new Error('User is not authorized to perform: lambda:ListFunctions'), { name: 'AccessDeniedException' }))
    await assert.rejects(listDurableFunctions(client), (error: unknown) => {
      assert.ok(error instanceof DurableVizAwsError)
      assert.equal(error.kind, 'accessDenied')
      assert.equal(error.action, 'lambda:ListFunctions')
      return true
    })
  })
})

describe('listExecutions', () => {
  it('should page until the limit and sort newest first', async () => {
    lambdaMock.on(ListDurableExecutionsByFunctionCommand)
      .resolvesOnce({ DurableExecutions: [{ DurableExecutionArn: 'arn:1', DurableExecutionName: 'one', FunctionArn: 'arn:fn', Status: 'SUCCEEDED', StartTimestamp: new Date('2026-12-01T10:00:00Z') }], NextMarker: 'next' })
      .resolvesOnce({ DurableExecutions: [{ DurableExecutionArn: 'arn:2', DurableExecutionName: 'two', FunctionArn: 'arn:fn', Status: 'RUNNING', StartTimestamp: new Date('2026-12-02T10:00:00Z') }] })
    const executions = await listExecutions(client, 'orders', { limit: 10 })
    assert.deepEqual(executions.map((execution) => execution.executionArn), ['arn:2', 'arn:1'])
    assert.equal(lambdaMock.commandCalls(ListDurableExecutionsByFunctionCommand)[1].args[0].input.Marker, 'next')
  })

  it('should ask for the newest first, which is the default, and not set ReverseOrder', async () => {
    // For ListDurableExecutionsByFunction, ReverseOrder: true returns the oldest executions first.
    lambdaMock.on(ListDurableExecutionsByFunctionCommand).resolves({ DurableExecutions: [] })
    await listExecutions(client, 'orders', { limit: 1, statuses: ['FAILED'] })
    const input = lambdaMock.commandCalls(ListDurableExecutionsByFunctionCommand)[0].args[0].input
    assert.notEqual(input.ReverseOrder, true)
    assert.equal(input.MaxItems, 1)
    assert.deepEqual(input.Statuses, ['FAILED'])
  })
})

describe('loadRun', () => {
  it('should page the history without data and fold it with the deployed version', async () => {
    lambdaMock.on(GetDurableExecutionCommand).resolves({ DurableExecutionArn: ARN, Status: 'SUCCEEDED', Version: '3' } as never)
    lambdaMock.on(GetDurableExecutionHistoryCommand)
      .resolvesOnce({ Events: [{ EventId: 1, EventType: 'ExecutionStarted', Id: 'e' }, { EventId: 2, EventType: 'StepStarted', Id: 's', Name: 'charge' }], NextMarker: 'p2' })
      .resolvesOnce({ Events: [{ EventId: 3, EventType: 'StepSucceeded', Id: 's' }, { EventId: 4, EventType: 'ExecutionSucceeded', Id: 'e' }] })
    lambdaMock.on(GetFunctionConfigurationCommand).resolves({ LastModified: '2026-12-01T09:00:00.000+0000', CodeSha256: 'abc' })

    const { tree, deployed } = await loadRun(client, ARN)
    assert.equal(tree.root.children[0].status, 'succeeded')
    assert.deepEqual(deployed, { version: '3', lastModified: '2026-12-01T09:00:00.000+0000', codeSha256: 'abc' })
    const historyCalls = lambdaMock.commandCalls(GetDurableExecutionHistoryCommand)
    assert.equal(historyCalls.length, 2)
    assert.ok(historyCalls.every((call) => call.args[0].input.IncludeExecutionData === false))
    assert.deepEqual(lambdaMock.commandCalls(GetFunctionConfigurationCommand)[0].args[0].input, { FunctionName: 'orders', Qualifier: '3' })
  })

  it('should read the history again with data when something failed, for the error messages', async () => {
    lambdaMock.on(GetDurableExecutionCommand).resolves({ DurableExecutionArn: ARN, Status: 'FAILED', Version: '3' } as never)
    lambdaMock.on(GetDurableExecutionHistoryCommand, { IncludeExecutionData: false })
      .resolves({ Events: [{ EventId: 1, EventType: 'StepFailed', Id: 's', StepFailedDetails: { Error: { Truncated: true }, RetryDetails: { CurrentAttempt: 1 } } }] })
    lambdaMock.on(GetDurableExecutionHistoryCommand, { IncludeExecutionData: true })
      .resolves({ Events: [{ EventId: 1, EventType: 'StepFailed', Id: 's', StepFailedDetails: { Error: { Payload: { ErrorType: 'Boom', ErrorMessage: 'It broke' } }, RetryDetails: { CurrentAttempt: 1 } } }] })
    lambdaMock.on(GetFunctionConfigurationCommand).rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))

    const { tree, deployed } = await loadRun(client, ARN)
    assert.deepEqual(tree.root.children[0].error, { type: 'Boom', message: 'It broke' })
    assert.deepEqual(deployed, { version: '3' }, 'should still load when the version lookup is denied')
  })
})

describe('loadPayloads', () => {
  it('should read the execution payloads from GetDurableExecution and skip the history', async () => {
    lambdaMock.on(GetDurableExecutionCommand, { IncludeExecutionData: true })
      .resolves({ DurableExecutionArn: ARN, InputPayload: '{"a":1}', Result: '"done"', Status: 'SUCCEEDED' } as never)
    const payloads = await loadPayloads(client, ARN, [ARN])
    assert.deepEqual(payloads[ARN], { input: '{"a":1}', result: '"done"', errors: [], truncated: false })
    assert.equal(lambdaMock.commandCalls(GetDurableExecutionHistoryCommand).length, 0)
  })

  it('should load runs without execution data', async () => {
    lambdaMock.on(GetDurableExecutionCommand).resolves({ DurableExecutionArn: ARN, Status: 'SUCCEEDED' } as never)
    lambdaMock.on(GetDurableExecutionHistoryCommand).resolves({ Events: [] })
    lambdaMock.on(GetFunctionConfigurationCommand).resolves({})
    await loadRun(client, ARN)
    assert.equal(lambdaMock.commandCalls(GetDurableExecutionCommand)[0].args[0].input.IncludeExecutionData, false)
  })
})

describe('describeAwsError', () => {
  it('should tell the user to log in when the SSO token expired', () => {
    const error = describeAwsError(Object.assign(new Error('The SSO session associated with this profile has expired'), { name: 'CredentialsProviderError' }), 'lambda:GetDurableExecution', 'work')
    assert.equal(error.kind, 'credentials')
    assert.match(error.message, /aws sso login --profile work/)
  })

  it('should keep other errors with the action that failed', () => {
    const error = describeAwsError(new Error('Rate exceeded'), 'lambda:ListFunctions')
    assert.equal(error.kind, 'other')
    assert.match(error.message, /^lambda:ListFunctions failed: Rate exceeded/)
  })
})

describe('resolveRegion', () => {
  const saved = { ...process.env }
  let configDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'durable-viz-aws-'))
    writeFileSync(join(configDir, 'config'), '[default]\nregion = eu-north-1\n[profile work]\nregion = ap-southeast-2\nsso_session = corp\n[sso-session corp]\nsso_region = us-east-1\n[services local]\nlambda =\n  endpoint_url = http://localhost:4566\n')
    writeFileSync(join(configDir, 'credentials'), '')
    process.env.AWS_CONFIG_FILE = join(configDir, 'config')
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(configDir, 'credentials')
    delete process.env.AWS_REGION
    delete process.env.AWS_DEFAULT_REGION
    delete process.env.AWS_PROFILE
  })

  afterEach(() => {
    process.env = { ...saved }
    rmSync(configDir, { recursive: true, force: true })
  })

  it('should list profiles but not sso-session or services blocks', async () => {
    assert.deepEqual(await listProfiles(), [{ name: 'default', region: 'eu-north-1' }, { name: 'work', region: 'ap-southeast-2' }])
  })

  it('should use the ARN region when nothing else is set', async () => {
    assert.equal(await resolveRegion({ executionArn: ARN }), 'us-west-2')
  })

  it('should refuse a region that does not match the ARN', async () => {
    await assert.rejects(resolveRegion({ region: 'eu-west-1', executionArn: ARN }), RegionError)
  })

  it('should prefer AWS_REGION over the profile region', async () => {
    process.env.AWS_REGION = 'ca-central-1'
    assert.equal(await resolveRegion({ profile: 'work' }), 'ca-central-1')
  })

  it('should fall back to the profile region, then the default profile', async () => {
    assert.equal(await resolveRegion({ profile: 'work' }), 'ap-southeast-2')
    assert.equal(await resolveRegion({}), 'eu-north-1')
  })
})
