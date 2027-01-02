import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { checkLiveOptions, hashSignature, startLiveServer, type LiveFrame, type LiveServer } from './live.js'
import { UsageError } from './platform.js'
import { recordedRun, startFakeLambda, type FakeRun } from './test-helpers.js'

const bin = resolve(__dirname, '../dist/bin.cjs')
const handler = resolve(__dirname, '../../../examples/order-workflow.ts')
const onWindows = process.platform === 'win32'

function frame(signature: string, active = true, status = active ? 'RUNNING' : 'SUCCEEDED'): LiveFrame {
  return {
    signature: hashSignature(signature),
    active,
    status,
    page: `<html><body>page ${signature} ${status}</body></html>`,
    update: { banner: `<div class="run-banner">${signature}</div>`, mermaid: 'graph TD', classicMermaid: 'graph TD', graphJson: '{}', details: {} },
  }
}

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** A request with a Host header of our choosing, which fetch does not allow. */
function call(server: LiveServer, path: string, options: { method?: string; host?: string } = {}): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.port, path, method: options.method ?? 'GET', headers: { host: options.host ?? `127.0.0.1:${server.port}` } }, (res) => {
      let body = ''
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', fail)
    req.end()
  })
}

const update = async (server: LiveServer, since: string, delay: number) => {
  const reply = await call(server, `/update?since=${since}&delay=${delay}`)
  return { reply, body: JSON.parse(reply.body) as { changed: boolean; active: boolean; status: string; signature: string; nextDelayMs: number; update?: { banner: string }; error?: string } }
}

describe('checkLiveOptions', () => {
  it('accepts --open --live with a deployed run', () => {
    assert.doesNotThrow(() => checkLiveOptions({ live: true, open: true, durableExecutionArn: 'arn' }))
    assert.doesNotThrow(() => checkLiveOptions({ live: true, open: true, function: 'orders' }))
    assert.doesNotThrow(() => checkLiveOptions({ open: true }), 'without --live there is nothing to check')
  })

  it('rejects --live without --open', () => {
    assert.throws(() => checkLiveOptions({ live: true, durableExecutionArn: 'arn' }), (error: Error) => error instanceof UsageError && /--live needs --open/.test(error.message))
  })

  it('rejects --live with --history, saying why', () => {
    assert.throws(() => checkLiveOptions({ live: true, open: true, history: 'h.json' }), /cannot be used with --history, which is a saved file/)
  })

  it('rejects --live without a deployed run, and with --json or --image', () => {
    assert.throws(() => checkLiveOptions({ live: true, open: true }), /Pass --durable-execution-arn or --function/)
    assert.throws(() => checkLiveOptions({ live: true, open: true, function: 'f', json: true }), /--json/)
    assert.throws(() => checkLiveOptions({ live: true, open: true, function: 'f', image: 'a.png' }), /--image/)
  })
})

describe('the live server', () => {
  let server: LiveServer | undefined
  let refreshes = 0
  let frames: LiveFrame[] = []
  let finished: LiveFrame[] = []
  let errors: unknown[] = []
  let failNext: Error | undefined
  let refreshDelayMs = 0

  const start = async (first: LiveFrame, next: LiveFrame[] = []) => {
    refreshes = 0
    frames = [...next]
    finished = []
    errors = []
    failNext = undefined
    refreshDelayMs = 0
    server = await startLiveServer({
      first,
      refresh: async () => {
        refreshes++
        if (refreshDelayMs) await new Promise((done) => setTimeout(done, refreshDelayMs))
        if (failNext) throw failNext
        return frames.length > 1 ? (frames.shift() as LiveFrame) : frames[0]
      },
      onError: (error) => errors.push(error),
      onFinished: (done) => finished.push(done),
    })
    return server
  }
  after(async () => { await server?.close() })
  const restart = async (first: LiveFrame, next: LiveFrame[] = []) => {
    await server?.close()
    return start(first, next)
  }

  it('listens on 127.0.0.1 only, on a free port', async () => {
    const live = await restart(frame('a'))
    assert.match(live.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.notEqual(live.port, 0)
    // Look at the socket, not at the URL we print.
    const { createConnection } = await import('node:net')
    const address = await new Promise<string>((done, fail) => {
      const socket = createConnection({ host: '127.0.0.1', port: live.port }, () => { done(socket.remoteAddress ?? ''); socket.destroy() })
      socket.on('error', fail)
    })
    assert.equal(address, '127.0.0.1')
    // Not bound to the IPv6 loopback, and so not to every address.
    await assert.rejects(new Promise<void>((done, fail) => {
      const socket = createConnection({ host: '::1', port: live.port }, () => { socket.destroy(); done() })
      socket.on('error', fail)
    }))
  })

  it('serves the page at / without reading the run again', async () => {
    const live = await restart(frame('first'))
    const reply = await call(live, '/')
    assert.equal(reply.status, 200)
    assert.match(String(reply.headers['content-type']), /^text\/html/)
    assert.equal(reply.headers['cache-control'], 'no-store')
    assert.equal(reply.body, frame('first').page)
    assert.equal(refreshes, 0)
  })

  it('serves the newest page to a reload', async () => {
    const live = await restart(frame('first'), [frame('second')])
    await update(live, hashSignature('first'), 5000)
    assert.match((await call(live, '/')).body, /page second/)
  })

  it('sends nothing but the delay when the run has not changed, and backs off 5, 10, 20, 30 seconds', async () => {
    const live = await restart(frame('same'), [frame('same')])
    let delay = 5_000
    const delays: number[] = []
    for (let index = 0; index < 6; index++) {
      const { body } = await update(live, hashSignature('same'), delay)
      assert.equal(body.changed, false)
      assert.equal(body.update, undefined)
      assert.equal(body.active, true)
      delay = body.nextDelayMs
      delays.push(delay)
    }
    assert.deepEqual(delays, [10_000, 20_000, 30_000, 30_000, 30_000, 30_000])
    assert.equal(refreshes, 6, 'every call reads the run')
  })

  it('sends the new drawing and goes back to 5 seconds when the run changed', async () => {
    const live = await restart(frame('one'), [frame('two')])
    const { body } = await update(live, hashSignature('one'), 30_000)
    assert.equal(body.changed, true)
    assert.equal(body.nextDelayMs, 5_000)
    assert.equal(body.signature, hashSignature('two'))
    assert.equal(body.update?.banner, '<div class="run-banner">two</div>')
  })

  it('clamps a delay from the page, and ignores one that is not a number', async () => {
    const live = await restart(frame('x'), [frame('x')])
    assert.equal((await update(live, hashSignature('x'), 1)).body.nextDelayMs, 10_000)
    assert.equal((await update(live, hashSignature('x'), 99_999_999)).body.nextDelayMs, 30_000)
    const reply = await call(live, `/update?since=${hashSignature('x')}&delay=soon`)
    assert.equal(JSON.parse(reply.body).nextDelayMs, 10_000)
  })

  it('sends the whole drawing when the page has no signature, or one it made up', async () => {
    const live = await restart(frame('x'), [frame('x')])
    assert.equal(JSON.parse((await call(live, '/update')).body).changed, true)
    assert.equal(JSON.parse((await call(live, '/update?since=../../etc')).body).changed, true)
  })

  it('stops at a finished run: sends the final drawing, says so once, and calls onFinished after the reply', async () => {
    const live = await restart(frame('running'), [frame('done', false, 'SUCCEEDED')])
    const { body } = await update(live, hashSignature('running'), 5_000)
    assert.equal(body.active, false)
    assert.equal(body.status, 'SUCCEEDED')
    assert.equal(body.changed, true)
    assert.equal(body.update?.banner, '<div class="run-banner">done</div>')
    await new Promise((done) => setTimeout(done, 20))
    assert.equal(finished.length, 1)
    assert.equal(finished[0].status, 'SUCCEEDED')
    // A second tab that asks later gets the final state too, and the CLI is not told again.
    const again = await update(live, hashSignature('done'), 5_000)
    assert.equal(again.body.changed, true, 'a finished run is always sent in full')
    assert.equal(again.body.active, false)
    await new Promise((done) => setTimeout(done, 20))
    assert.equal(finished.length, 1)
  })

  it('does not call onFinished while the run goes', async () => {
    const live = await restart(frame('a'), [frame('b')])
    await update(live, hashSignature('a'), 5_000)
    await new Promise((done) => setTimeout(done, 20))
    assert.deepEqual(finished, [])
  })

  it('answers a failed read with 502 and the message, and keeps serving', async () => {
    const live = await restart(frame('a'), [frame('a')])
    failNext = new Error('The SSO session has expired.')
    const failed = await update(live, hashSignature('a'), 5_000)
    assert.equal(failed.reply.status, 502)
    assert.equal(failed.body.error, 'The SSO session has expired.')
    assert.equal(failed.body.nextDelayMs, 30_000)
    assert.equal(errors.length, 1)
    failNext = undefined
    assert.equal((await update(live, hashSignature('a'), 5_000)).reply.status, 200)
  })

  it('shares one read between requests that arrive together', async () => {
    const live = await restart(frame('a'), [frame('a')])
    refreshDelayMs = 100
    await Promise.all([update(live, hashSignature('a'), 5_000), update(live, hashSignature('a'), 5_000), update(live, hashSignature('a'), 5_000)])
    assert.equal(refreshes, 1)
  })

  it('serves only the page and the update endpoint', async () => {
    const live = await restart(frame('a'), [frame('a')])
    for (const path of ['/index.html', '/update/', '/update/x', '/updates', '/../etc/passwd', '/%2e%2e/etc/passwd', '/favicon.ico', '//update', '/.git/config']) {
      const reply = await call(live, path)
      assert.equal(reply.status, 404, path)
    }
    assert.equal(refreshes, 0, 'a refused path reads nothing')
  })

  it('accepts GET and HEAD only', async () => {
    const live = await restart(frame('a'), [frame('a')])
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const reply = await call(live, '/update', { method })
      assert.equal(reply.status, 405, method)
      assert.equal(reply.headers.allow, 'GET, HEAD')
    }
    const head = await call(live, '/', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.body, '')
    assert.equal(refreshes, 0)
  })

  it('refuses a request whose Host is not this server (DNS rebinding)', async () => {
    const live = await restart(frame('a'), [frame('a')])
    for (const host of ['evil.example.com', `evil.example.com:${live.port}`, '127.0.0.1', `127.0.0.1:${live.port + 1}`]) {
      assert.equal((await call(live, '/', { host })).status, 403, host)
      assert.equal((await call(live, '/update', { host })).status, 403, host)
    }
    assert.equal((await call(live, '/', { host: `localhost:${live.port}` })).status, 200)
    assert.equal(refreshes, 0)
  })

  it('sends no cross-origin headers, so another site cannot read it', async () => {
    const live = await restart(frame('a'), [frame('a')])
    const reply = await call(live, '/update')
    assert.equal(reply.headers['access-control-allow-origin'], undefined)
  })
})

/** The CLI against a fake Lambda API. A run that moves on is the same object with its history extended. */
describe('durable-viz --open --live against a fake Lambda API', { skip: onWindows }, () => {
  const full = recordedRun('ts-order-workflow.approved.json', { StartTimestamp: '2026-12-08T16:50:00.000Z' })
  const arn = String(full.execution.DurableExecutionArn)
  // The run as it was while it waited on the manager: everything up to the callback starting.
  const midEvents = full.events.slice(0, 18)
  const midExecution = { ...full.execution, Status: 'RUNNING' }
  delete (midExecution as Record<string, unknown>).EndTimestamp
  const running: FakeRun = { execution: midExecution, events: midEvents }
  let lambda: Awaited<ReturnType<typeof startFakeLambda>>
  let work: string
  // An empty PATH, so no launcher is found: The CLI warns and goes on, and no browser opens during the tests.
  const env = () => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AWS_'))),
    PATH: work,
    AWS_REGION: 'us-west-2',
    AWS_ENDPOINT_URL_LAMBDA: lambda.url,
    AWS_ACCESS_KEY_ID: 'AKIAFAKEFORTESTS',
    AWS_SECRET_ACCESS_KEY: 'fake-secret-for-tests',
    AWS_CONFIG_FILE: '/nonexistent/durable-viz-test-config',
    AWS_SHARED_CREDENTIALS_FILE: '/nonexistent/durable-viz-test-credentials',
    AWS_EC2_METADATA_DISABLED: 'true',
  })
  before(async () => {
    lambda = await startFakeLambda({ 'dviz-ts-order-workflow': [running] })
    work = mkdtempSync(resolve(tmpdir(), 'dv-live-'))
  })
  after(async () => {
    await lambda.close()
    rmSync(work, { recursive: true, force: true })
  })

  /** Start the CLI and wait for the address it prints. */
  const follow = (args: string[]) => new Promise<{ child: ChildProcess; url: string; output: () => { stdout: string; stderr: string }; exit: Promise<number | null> }>((done, fail) => {
    const child = spawn(process.execPath, [bin, ...args], { env: env(), cwd: work })
    let stdout = ''
    let stderr = ''
    const exit = new Promise<number | null>((resolveExit) => child.on('close', resolveExit))
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const url = /at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(stdout)?.[1]
      if (url) done({ child, url, output: () => ({ stdout, stderr }), exit })
    })
    child.on('close', () => fail(new Error(`The CLI ended before it printed an address.\n${stdout}\n${stderr}`)))
  })
  const getJson = async (url: string) => (await fetch(url)).json() as Promise<{ changed: boolean; active: boolean; status: string; signature: string; nextDelayMs: number; update?: { banner: string; mermaid: string } }>

  it('follows a run, sends the update when it moves, and exits 0 when it finishes', async () => {
    lambda.requests.length = 0
    running.execution = midExecution
    running.events = midEvents
    const { url, output, exit } = await follow([handler, '--durable-execution-arn', arn, '--open', '--live'])
    const address = new URL(url)
    assert.equal(address.hostname, '127.0.0.1')

    const page = await (await fetch(url)).text()
    assert.match(page, /run-live-badge/, 'the banner says Live')
    assert.match(page, /\/update\?since=/, 'the page polls the update endpoint')
    assert.match(page, /RUNNING/)

    const signature = /let liveSince = "([0-9a-f]{64})"/.exec(page)?.[1]
    assert.ok(signature, 'the page carries the signature of what it shows')
    const same = await getJson(`${url}update?since=${signature}&delay=5000`)
    assert.equal(same.changed, false)
    assert.equal(same.active, true)
    assert.equal(same.nextDelayMs, 10_000)

    // The run moves on, and then finishes.
    running.execution = full.execution
    running.events = full.events
    const done = await getJson(`${url}update?since=${signature}&delay=10000`)
    assert.equal(done.changed, true)
    assert.equal(done.active, false)
    assert.equal(done.status, 'SUCCEEDED')
    assert.match(String(done.update?.banner), /SUCCEEDED/)
    assert.match(String(done.update?.banner), /Finished, no longer updating/)
    assert.doesNotMatch(String(done.update?.banner), /run-live-badge/)

    assert.equal(await exit, 0)
    assert.match(output().stdout, /The run finished: SUCCEEDED\./)
    // Read-only: Only GETs, and only the reads the CLI makes for a deployed run.
    assert.ok(lambda.requests.length > 0)
    for (const request of lambda.requests) {
      assert.equal(request.method, 'GET', request.path)
      assert.match(request.path, /^\/(2025-12-01\/durable-executions\/|2015-03-31\/functions\/[^/]+\/configuration)/, request.path)
    }
  })

  it('follows the newest run of --function', async () => {
    running.execution = midExecution
    running.events = midEvents
    const { url, output, exit, child } = await follow([handler, '--function', 'dviz-ts-order-workflow', '--open', '--live'])
    assert.match(output().stderr, /Newest execution of dviz-ts-order-workflow/)
    assert.match(await (await fetch(url)).text(), /run-live-badge/)
    child.kill('SIGINT')
    assert.equal(await exit, 0)
    assert.match(output().stdout, /Stopped following\./)
  })

  it('exits 0 on Ctrl-C, and stops listening', async () => {
    running.execution = midExecution
    running.events = midEvents
    const { child, url, exit } = await follow(['--durable-execution-arn', arn, '--open', '--live'])
    child.kill('SIGINT')
    assert.equal(await exit, 0)
    await assert.rejects(fetch(url))
  })

  it('draws a run that has already finished once, says so, and exits 0', async () => {
    const finishedRun: FakeRun = recordedRun('ts-order-workflow.standard.json', { StartTimestamp: '2026-12-09T10:00:00.000Z' })
    const other = await startFakeLambda({ 'dviz-ts-order-workflow': [finishedRun] })
    try {
      const child = spawn(process.execPath, [bin, handler, '--durable-execution-arn', String(finishedRun.execution.DurableExecutionArn), '--open', '--live'], { env: { ...env(), AWS_ENDPOINT_URL_LAMBDA: other.url }, cwd: work })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const code = await new Promise((done) => child.on('close', done))
      assert.equal(code, 0, stderr)
      assert.match(stderr, /The run is SUCCEEDED, so there is nothing to follow\. Drawn once\./)
      assert.doesNotMatch(stdout, /127\.0\.0\.1/, 'no server is started')
      const saved = /^Saved: (.+)$/m.exec(stdout)?.[1]
      assert.ok(saved && existsSync(saved), stdout)
      const page = readFileSync(saved, 'utf-8')
      assert.match(page, /Finished, no longer updating/)
      assert.doesNotMatch(page, /livePoll/)
      rmSync(saved)
    } finally {
      await other.close()
    }
  })

  it('rejects the option combinations before it reads anything', async () => {
    lambda.requests.length = 0
    const cases: Array<[string[], RegExp]> = [
      [['--durable-execution-arn', arn, '--live'], /--live needs --open/],
      [['--function', 'dviz-ts-order-workflow', '--live'], /--live needs --open/],
      [[handler, '--open', '--live'], /Pass --durable-execution-arn or --function/],
      [[handler, '--history', 'h.json', '--open', '--live'], /cannot be used with --history, which is a saved file/],
      [['--durable-execution-arn', arn, '--open', '--live', '--json'], /--live cannot be used with --json/],
      [['--durable-execution-arn', arn, '--open', '--live', '--image', 'a.png'], /--live cannot be used with --image/],
    ]
    for (const [args, message] of cases) {
      const child = spawn(process.execPath, [bin, ...args], { env: env(), cwd: work })
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.stdout.on('data', (chunk) => { stdout += chunk })
      const code = await new Promise((done) => child.on('close', done))
      assert.equal(code, 1, args.join(' '))
      assert.match(stderr, message, args.join(' '))
      assert.equal(stdout, '')
    }
    assert.deepEqual(lambda.requests, [])
  })
})
