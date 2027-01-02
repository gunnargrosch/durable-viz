import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { describeChosenExecution, formatExecutionList, functionArnRegion, parseExecutionRequest } from './executions.js'
import { UsageError, isWSL } from './platform.js'
import { recordedRun, runCliAsync, startFakeLambda, writeFakeBrowser, type FakeRun } from './test-helpers.js'

const bin = resolve(__dirname, '../dist/bin.cjs')
const examplesDir = resolve(__dirname, '../../../examples')
const onWindows = process.platform === 'win32'
const plainLinux = process.platform === 'linux' && !isWSL()

describe('parseExecutionRequest', () => {
  it('asks for nothing without --function', () => {
    assert.deepEqual(parseExecutionRequest({}, 'handler.ts'), { kind: 'none' })
  })

  it('asks for the newest execution, with an optional status in any case', () => {
    assert.deepEqual(parseExecutionRequest({ function: 'orders' }, undefined), { kind: 'newest', functionName: 'orders' })
    assert.deepEqual(parseExecutionRequest({ function: 'orders', status: 'failed' }, 'h.ts'), { kind: 'newest', functionName: 'orders', status: 'FAILED' })
  })

  it('works with --open and --image, which draw the execution it finds', () => {
    assert.equal(parseExecutionRequest({ function: 'orders', open: true }, 'h.ts').kind, 'newest')
    assert.equal(parseExecutionRequest({ function: 'orders', image: 'run.png' }, 'h.ts').kind, 'newest')
  })

  it('asks for a list, with a default limit of 20', () => {
    assert.deepEqual(parseExecutionRequest({ function: 'orders', listExecutions: true }, undefined), { kind: 'list', functionName: 'orders', limit: 20 })
    assert.deepEqual(
      parseExecutionRequest({ function: 'orders', listExecutions: true, limit: '5', status: 'RUNNING' }, undefined),
      { kind: 'list', functionName: 'orders', limit: 5, status: 'RUNNING' },
    )
  })

  it('rejects options that need another option', () => {
    assert.throws(() => parseExecutionRequest({ status: 'FAILED' }, 'h.ts'), /--status only works with --function/)
    assert.throws(() => parseExecutionRequest({ limit: '5', function: 'orders' }, undefined), /--limit only works with --list-executions/)
    assert.throws(() => parseExecutionRequest({ listExecutions: true }, undefined), /--list-executions needs --function/)
  })

  it('rejects two ways of choosing an execution', () => {
    assert.throws(() => parseExecutionRequest({ function: 'orders', durableExecutionArn: 'arn' }, 'h.ts'), /--function or --durable-execution-arn, not both/)
    assert.throws(() => parseExecutionRequest({ function: 'orders', history: 'h.json' }, 'h.ts'), /--function or --history, not both/)
  })

  it('rejects a list combined with output that draws one execution', () => {
    assert.throws(() => parseExecutionRequest({ function: 'orders', listExecutions: true, open: true }, undefined), /cannot be used with --open or --image/)
    assert.throws(() => parseExecutionRequest({ function: 'orders', listExecutions: true, image: 'a.png' }, undefined), /cannot be used with --open or --image/)
    assert.throws(() => parseExecutionRequest({ function: 'orders', listExecutions: true }, 'h.ts'), /takes no handler file/)
  })

  it('accepts every status Lambda filters on', () => {
    for (const status of ['RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED', 'DELETING', 'PAUSING', 'PAUSED']) {
      assert.deepEqual(parseExecutionRequest({ function: 'orders', status: status.toLowerCase() }, undefined), { kind: 'newest', functionName: 'orders', status })
    }
  })

  it('rejects an unknown status and a limit outside 1 to 1000', () => {
    assert.throws(() => parseExecutionRequest({ function: 'orders', status: 'BROKEN' }, undefined), UsageError)
    assert.throws(() => parseExecutionRequest({ function: 'orders', status: 'BROKEN' }, undefined), /RUNNING, SUCCEEDED, FAILED/)
    for (const limit of ['0', '1001', '2.5', 'ten', '-1']) {
      assert.throws(() => parseExecutionRequest({ function: 'orders', listExecutions: true, limit }, undefined), /--limit must be a whole number/, limit)
    }
  })
})

describe('execution helpers', () => {
  it('reads the Region from a function ARN, with or without a qualifier', () => {
    assert.equal(functionArnRegion('arn:aws:lambda:eu-west-1:123456789012:function:orders'), 'eu-west-1')
    assert.equal(functionArnRegion('arn:aws:lambda:eu-west-1:123456789012:function:orders:prod'), 'eu-west-1')
    assert.equal(functionArnRegion('orders'), undefined)
  })

  it('lines the list up in columns and keeps the ARN whole', () => {
    const text = formatExecutionList([
      { executionArn: 'arn:1', name: 'first', status: 'SUCCEEDED', startedAt: '2026-12-08T16:46:17.211Z' },
      { executionArn: 'arn:2', name: 'a-longer-name', status: 'FAILED', startedAt: '2026-12-08T16:40:00.000Z' },
    ])
    const lines = text.split('\n')
    assert.equal(lines.length, 3)
    assert.match(lines[0], /^STARTED\s+STATUS\s+NAME\s+ARN$/)
    assert.equal(lines[0].indexOf('NAME'), lines[2].indexOf('a-longer-name'))
    assert.ok(lines[1].endsWith('arn:1') && lines[2].endsWith('arn:2'))
  })

  it('says which execution it picked', () => {
    assert.equal(
      describeChosenExecution('orders', { executionArn: 'arn', name: 'run-1', status: 'FAILED', startedAt: '2026-12-08T16:46:17.211Z' }),
      'Newest execution of orders: run-1 (FAILED, started 2026-12-08T16:46:17.211Z)',
    )
  })
})

describe('--function and --list-executions against a fake Lambda API', { skip: onWindows }, () => {
  // Two recorded runs of the order workflow, and for the config example a failed run that is older
  // than a successful one, so --status FAILED has to skip the newest.
  const standard = recordedRun('ts-order-workflow.standard.json', { StartTimestamp: '2026-12-08T16:46:17.211Z' })
  const approved = recordedRun('ts-order-workflow.approved.json', { StartTimestamp: '2026-12-08T16:50:00.000Z' })
  const configOk = recordedRun('ts-order-workflow-config-old.standard.json', { StartTimestamp: '2026-12-09T10:00:00.000Z' })
  const configFailed = recordedRun('ts-order-workflow-config-old.invoke-failed.json', { StartTimestamp: '2026-12-09T09:00:00.000Z' })
  const functions: Record<string, FakeRun[]> = {
    'dviz-ts-order-workflow': [standard, approved],
    'dviz-ts-order-workflow-config': [configOk, configFailed],
    'no-runs': [],
    // More runs than any limit below, started in an order that is not the order of the list.
    'many-runs': ['2026-12-10T08:00:00.000Z', '2026-12-10T12:00:00.000Z', '2026-12-10T09:00:00.000Z', '2026-12-10T11:00:00.000Z', '2026-12-10T10:00:00.000Z']
      .map((started, index) => recordedRun('ts-order-workflow.standard.json', {
        StartTimestamp: started,
        DurableExecutionName: `run-${index}`,
        DurableExecutionArn: `arn:aws:lambda:us-west-2:123456789012:function:many-runs:2/durable-execution/run-${index}/id-${index}`,
      })),
  }
  let lambda: Awaited<ReturnType<typeof startFakeLambda>>
  let work: string
  const fake = writeFakeBrowser()
  before(async () => {
    lambda = await startFakeLambda(functions)
    work = mkdtempSync(resolve(tmpdir(), 'dv-exec-'))
  })
  after(async () => {
    await lambda.close()
    rmSync(work, { recursive: true, force: true })
    rmSync(fake.dir, { recursive: true, force: true })
  })
  const run = (args: string[], env: Record<string, string | undefined> = {}) => {
    lambda.requests.length = 0
    return runCliAsync(bin, args, { AWS_REGION: 'us-west-2', AWS_ENDPOINT_URL_LAMBDA: lambda.url, ...env }, work)
  }
  const listCalls = () => lambda.requests.filter((request) => request.path.endsWith('/durable-executions'))
  // The executions loaded with GetDurableExecution, by ARN.
  const loaded = () => lambda.requests
    .filter((request) => request.path.startsWith('/2025-12-01/durable-executions/') && !request.path.endsWith('/history'))
    .map((request) => request.path.slice('/2025-12-01/durable-executions/'.length))

  it('draws the newest execution of a function, and says on stderr which one it picked', async () => {
    const result = await run(['--function', 'dviz-ts-order-workflow'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /^Newest execution of dviz-ts-order-workflow: approved-\d+ \(SUCCEEDED, started 2026-12-08T16:50:00\.000Z\)$/m)
    assert.match(result.stdout, /SUCCEEDED/)
    const [list] = listCalls()
    assert.equal(list.query.get('MaxItems'), '1')
    assert.notEqual(list.query.get('ReverseOrder'), 'true', 'ReverseOrder=true lists the oldest first')
    assert.equal(list.query.getAll('Statuses').length, 0)
    assert.deepEqual(loaded(), [approved.execution.DurableExecutionArn])
  })

  it('picks the newest execution with a status, skipping newer ones', async () => {
    const result = await run(['--function', 'dviz-ts-order-workflow-config', '--status', 'failed', '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(listCalls()[0].query.getAll('Statuses'), ['FAILED'])
    assert.deepEqual(loaded(), [configFailed.execution.DurableExecutionArn])
    const json = JSON.parse(result.stdout) as { run: { status: string } }
    assert.equal(json.run.status, 'FAILED')
  })

  it('draws it over the handler with --image, keeping stdout to the Wrote line', async () => {
    const handler = resolve(examplesDir, 'order-workflow.ts')
    const result = await run([handler, '--function', 'dviz-ts-order-workflow', '--image', 'run.png'], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), `Wrote PNG: ${resolve(work, 'run.png')}`)
    assert.match(result.stderr, /Newest execution of dviz-ts-order-workflow/)
    assert.ok(existsSync(resolve(work, 'run.png')))
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /id="run-details"/, 'the page carries the run')
    assert.ok(page.includes(String(approved.execution.DurableExecutionName)))
  })

  it('opens it with --open', { skip: !plainLinux }, async () => {
    const opener = resolve(work, 'bin')
    rmSync(opener, { recursive: true, force: true })
    mkdirSync(opener)
    writeFileSync(resolve(opener, 'xdg-open'), `#!/bin/sh\necho "$1" > ${resolve(work, 'opened.txt')}\n`)
    chmodSync(resolve(opener, 'xdg-open'), 0o755)
    const handler = resolve(examplesDir, 'order-workflow.ts')
    const result = await run([handler, '--function', 'dviz-ts-order-workflow', '--open'], { PATH: `${opener}:${process.env.PATH}` })
    assert.equal(result.code, 0, result.stderr)
    const saved = /^Saved: (.+)$/m.exec(result.stdout)?.[1]
    assert.ok(saved && existsSync(saved))
    assert.ok(readFileSync(saved, 'utf-8').includes(String(approved.execution.DurableExecutionName)))
    rmSync(saved)
  })

  it('picks the newest of many runs, not the oldest', async () => {
    const result = await run(['--function', 'many-runs'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /Newest execution of many-runs: run-1 \(SUCCEEDED, started 2026-12-10T12:00:00\.000Z\)/)
    assert.deepEqual(loaded(), ['arn:aws:lambda:us-west-2:123456789012:function:many-runs:2/durable-execution/run-1/id-1'])
  })

  it('lists the newest runs when there are more than the limit', async () => {
    const result = await run(['--function', 'many-runs', '--list-executions', '--limit', '3', '--json'])
    assert.equal(result.code, 0, result.stderr)
    const items = JSON.parse(result.stdout) as Array<{ name: string; startedAt: string }>
    assert.deepEqual(items.map((item) => item.name), ['run-1', 'run-3', 'run-4'])
  })

  it('lists the newest executions as a table', async () => {
    const result = await run(['--function', 'dviz-ts-order-workflow', '--list-executions'])
    assert.equal(result.code, 0, result.stderr)
    const lines = result.stdout.trim().split('\n')
    assert.match(lines[0], /^STARTED\s+STATUS\s+NAME\s+ARN$/)
    assert.equal(lines.length, 3)
    assert.ok(lines[1].includes(String(approved.execution.DurableExecutionName)), 'newest first')
    assert.ok(lines[2].endsWith(String(standard.execution.DurableExecutionArn)))
    assert.equal(listCalls()[0].query.get('MaxItems'), '20')
    assert.deepEqual(loaded(), [], 'a list loads no history')
  })

  it('lists as JSON, with a limit and a status', async () => {
    const result = await run(['--function', 'dviz-ts-order-workflow-config', '--list-executions', '--json', '--limit', '1', '--status', 'FAILED'])
    assert.equal(result.code, 0, result.stderr)
    const items = JSON.parse(result.stdout) as Array<{ executionArn: string; status: string }>
    assert.deepEqual(items.map((item) => [item.executionArn, item.status]), [[configFailed.execution.DurableExecutionArn, 'FAILED']])
    assert.equal(listCalls()[0].query.get('MaxItems'), '1')
  })

  it('treats an empty list as an answer, not an error', async () => {
    const text = await run(['--function', 'no-runs', '--list-executions'])
    assert.equal(text.code, 0)
    assert.equal(text.stdout, '')
    assert.match(text.stderr, /no-runs has no durable executions in us-west-2/)
    const json = await run(['--function', 'no-runs', '--list-executions', '--json'])
    assert.deepEqual(JSON.parse(json.stdout), [])
  })

  it('fails with 1 when the function has no execution to draw', async () => {
    const none = await run(['--function', 'no-runs'])
    assert.equal(none.code, 1)
    assert.match(none.stderr, /no-runs has no durable executions in us-west-2/)
    const noneWithStatus = await run(['--function', 'dviz-ts-order-workflow', '--status', 'RUNNING'])
    assert.equal(noneWithStatus.code, 1)
    assert.match(noneWithStatus.stderr, /has no durable executions with status RUNNING in us-west-2/)
  })

  it('fails with 2, the AWS exit code, for a function Lambda does not know', async () => {
    const result = await run(['--function', 'does-not-exist'])
    assert.equal(result.code, 2)
    // The AWS SDK can print a warning, such as NodeVersionSupportWarning, before the error, so match a line, not the start.
    assert.match(result.stderr, /^Error: Not found: Function does-not-exist/m)
  })

  it('takes the Region from a function ARN, and rejects a --region that disagrees', async () => {
    const arn = 'arn:aws:lambda:eu-north-1:123456789012:function:dviz-ts-order-workflow'
    const result = await run(['--function', arn, '--list-executions'], { AWS_REGION: undefined })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(listCalls()[0].region, 'eu-north-1')
    const mismatch = await run(['--function', arn, '--list-executions', '--region', 'us-east-1'])
    assert.equal(mismatch.code, 1)
    assert.match(mismatch.stderr, /--region us-east-1 does not match the function ARN, which is in eu-north-1/)
  })

  it('rejects the option combinations that make no sense, before calling AWS', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['--function', 'x', '--list-executions', '--open'], /cannot be used with --open or --image/],
      [['--function', 'x', '--list-executions', '--image', 'a.png'], /cannot be used with --open or --image/],
      [['--function', 'x', '--durable-execution-arn', 'arn:aws:lambda:us-west-2:123456789012:function:x/durable-execution/a/b'], /not both/],
      [['--status', 'FAILED', resolve(examplesDir, 'order-workflow.ts')], /--status only works with --function/],
      [['--function', 'x', '--limit', '5'], /--limit only works with --list-executions/],
    ]
    for (const [args, message] of cases) {
      const result = await run(args)
      assert.equal(result.code, 1, args.join(' '))
      assert.match(result.stderr, message)
      assert.equal(lambda.requests.length, 0, `${args.join(' ')} called AWS`)
    }
  })
})
