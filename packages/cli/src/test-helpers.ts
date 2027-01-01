import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

/**
 * A stand-in for Chrome: a shell script that records its arguments, copies the page it was
 * given, and prints a DOM. FAKE_MODE picks what the DOM holds: ok (default), error, missing, missing-once (nothing on the first call), crash or sandbox. Each call adds a line to callsFile.
 */
export function writeFakeBrowser(): { dir: string; path: string; argsFile: string; pageCopy: string; callsFile: string } {
  const dir = mkdtempSync(resolve(tmpdir(), 'dv-fake-browser-'))
  const path = resolve(dir, 'fake-browser')
  const argsFile = resolve(dir, 'args.txt')
  const callsFile = resolve(dir, 'calls.txt')
  const pageCopy = resolve(dir, 'page-copy.html')
  const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0xff]).toString('base64')
  writeFileSync(path, `#!/bin/sh
printf '%s\\n' "$@" > '${argsFile}'
echo call >> '${callsFile}'
calls=$(wc -l < '${callsFile}')
for a; do last="$a"; done
cp "\${last#file://}" '${pageCopy}'
case "\${FAKE_MODE:-ok}" in
  ok) echo '<html><body><pre id="durable-viz-export">${payload}</pre></body></html>' ;;
  error) echo '<html><body><pre id="durable-viz-export" data-error="The diagram did not render."></pre></body></html>' ;;
  missing) echo '<html><body></body></html>' ;;
  missing-once) if [ "$calls" -eq 1 ]; then echo '<html><body></body></html>'; else echo '<html><body><pre id="durable-viz-export">${payload}</pre></body></html>'; fi ;;
  crash) echo 'Fatal: no display' >&2; exit 1 ;;
  sandbox) echo '[1:1:0101/000000.000000:ERROR:zygote_host_impl_linux.cc(90)] Running as root without --no-sandbox is not supported.' >&2; echo 'second line' >&2; exit 1 ;;
esac
`)
  chmodSync(path, 0o755)
  return { dir, path, argsFile, pageCopy, callsFile }
}

/** The bytes the fake browser returns in ok mode. */
export const FAKE_IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0xff])

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

/** One recorded run: what GetDurableExecution returns, and its history events. */
export interface FakeRun {
  execution: Record<string, unknown>
  events: unknown[]
}

/** A request the fake Lambda received: method, path, query and the Region it was signed for. */
export interface FakeRequest {
  method: string
  path: string
  query: URLSearchParams
  region?: string
}

/** Load a run the runtime package recorded from a real deployment. */
export function recordedRun(fixture: string, overrides: Record<string, unknown> = {}): FakeRun {
  const path = resolve(__dirname, '../../runtime/test-fixtures/histories', fixture)
  const saved = JSON.parse(readFileSync(path, 'utf-8')) as { execution: Record<string, unknown>; events: unknown[] }
  const execution = { ...saved.execution, ...overrides }
  // A new start time moves the end time by the same amount, so the run keeps its length.
  const shift = typeof overrides.StartTimestamp === 'string' && typeof saved.execution.StartTimestamp === 'string'
    ? Date.parse(overrides.StartTimestamp) - Date.parse(saved.execution.StartTimestamp)
    : 0
  if (shift && typeof saved.execution.EndTimestamp === 'string' && !('EndTimestamp' in overrides)) {
    execution.EndTimestamp = new Date(Date.parse(saved.execution.EndTimestamp) + shift).toISOString()
  }
  return { execution, events: saved.events }
}

/** Lambda's REST JSON protocol sends timestamps as epoch seconds. The recorded runs hold ISO strings. */
function toWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toWire)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [
      key,
      /Timestamp$/.test(key) && typeof inner === 'string' ? Date.parse(inner) / 1000 : toWire(inner),
    ]))
  }
  return value
}

/**
 * A stand-in for the Lambda API on localhost, for the calls the CLI makes about deployed runs.
 * Point the CLI at it with AWS_ENDPOINT_URL_LAMBDA. `functions` maps a function name to its
 * runs, in any order. Unknown functions and executions get ResourceNotFoundException.
 */
export async function startFakeLambda(functions: Record<string, FakeRun[]>): Promise<{ url: string; requests: FakeRequest[]; close: () => Promise<void> }> {
  const requests: FakeRequest[] = []
  const runs = Object.values(functions).flat()
  const send = (res: import('node:http').ServerResponse, status: number, body: unknown, errorType?: string) => {
    res.writeHead(status, { 'content-type': 'application/json', ...(errorType ? { 'x-amzn-errortype': errorType } : {}) })
    res.end(JSON.stringify(toWire(body)))
  }
  const notFound = (res: import('node:http').ServerResponse, what: string) => send(res, 404, { Message: `${what} not found.`, Type: 'User' }, 'ResourceNotFoundException')
  const server: Server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = decodeURIComponent(url.pathname)
    const region = /Credential=[^/]+\/\d+\/([^/]+)\/lambda\//.exec(req.headers.authorization ?? '')?.[1]
    requests.push({ method: req.method ?? 'GET', path, query: url.searchParams, region })

    const list = /^\/2025-12-01\/functions\/([^/]+)\/durable-executions$/.exec(path)
    if (list) {
      const name = list[1].split(':function:').pop()?.split(':')[0] ?? list[1]
      const own = functions[name]
      if (!own) return notFound(res, `Function ${list[1]}`)
      const statuses = url.searchParams.getAll('Statuses')
      // Like Lambda: newest first by default, oldest first with ReverseOrder=true.
      const oldestFirst = url.searchParams.get('ReverseOrder') === 'true'
      const ordered = [...own]
        .filter((run) => statuses.length === 0 || statuses.includes(String(run.execution.Status)))
        .sort((a, b) => String(b.execution.StartTimestamp).localeCompare(String(a.execution.StartTimestamp)) * (oldestFirst ? -1 : 1))
      const page = ordered.slice(0, Number(url.searchParams.get('MaxItems') ?? 100))
      return send(res, 200, {
        DurableExecutions: page.map((run) => ({
          DurableExecutionArn: run.execution.DurableExecutionArn,
          DurableExecutionName: run.execution.DurableExecutionName,
          FunctionArn: String(run.execution.DurableExecutionArn).split('/durable-execution/')[0],
          Status: run.execution.Status,
          StartTimestamp: run.execution.StartTimestamp,
          EndTimestamp: run.execution.EndTimestamp,
        })),
      })
    }
    const history = /^\/2025-12-01\/durable-executions\/(.+)\/history$/.exec(path)
    const execution = /^\/2025-12-01\/durable-executions\/(.+)$/.exec(path)
    const run = runs.find((candidate) => candidate.execution.DurableExecutionArn === (history ?? execution)?.[1])
    if (history) return run ? send(res, 200, { Events: run.events }) : notFound(res, 'Execution')
    if (execution) return run ? send(res, 200, run.execution) : notFound(res, 'Execution')
    return notFound(res, path)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address() as import('node:net').AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  }
}

/**
 * Run the built CLI without blocking, so a fake server in this process can answer it. AWS
 * settings from the real environment are removed: the CLI sees fake keys and no profile.
 */
export function runCliAsync(bin: string, args: string[], env: Record<string, string | undefined>, cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const base: Record<string, string | undefined> = { ...process.env }
  for (const key of Object.keys(base)) if (key.startsWith('AWS_')) delete base[key]
  return new Promise((done) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: {
        ...base,
        AWS_ACCESS_KEY_ID: 'AKIAFAKEFORTESTS',
        AWS_SECRET_ACCESS_KEY: 'fake-secret-for-tests',
        AWS_CONFIG_FILE: '/nonexistent/durable-viz-test-config',
        AWS_SHARED_CREDENTIALS_FILE: '/nonexistent/durable-viz-test-credentials',
        AWS_EC2_METADATA_DISABLED: 'true',
        DURABLE_VIZ_BROWSER: '',
        ...env,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => done({ code, stdout, stderr }))
  })
}
