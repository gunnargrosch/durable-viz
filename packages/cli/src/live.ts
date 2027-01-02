import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type * as Runtime from '@durable-viz/runtime'
import { UsageError } from './platform.js'

/** What the open page changes when a run moves on: the same fields the VS Code panel gets in `runUpdated`. */
export interface LiveUpdate {
  banner: string
  mermaid: string
  classicMermaid: string
  graphJson: string
  details: unknown
  /** The label of an exported image, see imageLabel in @durable-viz/core. */
  imageLabel?: unknown
}

/** One read of the run: The whole page (for a reload or a first load) and the parts an open page swaps in. */
export interface LiveFrame {
  /** Changes when the drawing changes, see `runSignature`. */
  signature: string
  /** Whether the execution is still RUNNING, PAUSING or PAUSED. */
  active: boolean
  status: string
  page: string
  update: LiveUpdate
}

/** A short, fixed-length name for a run signature, safe to put in a URL. */
export function hashSignature(signature: string): string {
  return createHash('sha256').update(signature).digest('hex')
}

/** The option rules of `--live`. It follows a deployed run on the `--open` page, and nothing else. */
export function checkLiveOptions(options: { live?: boolean; open?: boolean; history?: string; json?: boolean; image?: string; durableExecutionArn?: string; function?: string }): void {
  if (!options.live) return
  if (options.history) throw new UsageError('--live follows a deployed run and cannot be used with --history, which is a saved file.')
  if (!options.open) throw new UsageError('--live needs --open: It keeps the page in your browser up to date.')
  if (options.json) throw new UsageError('--live cannot be used with --json. It updates the --open page.')
  if (options.image) throw new UsageError('--live cannot be used with --image. It updates the --open page.')
  if (!options.durableExecutionArn && !options.function) throw new UsageError('--live follows a deployed run. Pass --durable-execution-arn or --function.')
}

export interface LiveServerOptions {
  /** The run as it is when following starts. */
  first: LiveFrame
  /** Reads the run again. */
  refresh: () => Promise<LiveFrame>
  /** A read failed. The page gets the message and tries again. */
  onError?: (error: unknown) => void
  /** The page has been sent a run that is no longer going. */
  onFinished?: (frame: LiveFrame) => void
}

export interface LiveServer {
  /** `http://127.0.0.1:<port>/`. */
  url: string
  port: number
  /** Stops listening and drops open connections. */
  close: () => Promise<void>
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

/**
 * Serve the page of a run on 127.0.0.1 and a free port. Only `GET /` (the page) and `GET /update` (the newest
 * drawing) exist. `/update` reads the run again on every call, so the page decides how often, and the
 * response names the delay it should use next.
 */
export async function startLiveServer(options: LiveServerOptions): Promise<LiveServer> {
  // Loaded here, not at the top: The AWS SDK in the runtime package is only needed when a run is followed.
  const { LIVE_MAX_DELAY_MS, LIVE_MIN_DELAY_MS, nextLiveDelay } = await import('@durable-viz/runtime') as typeof Runtime
  let latest = options.first
  let pending: Promise<LiveFrame> | undefined
  let finishedAnnounced = false

  // Two tabs asking at once share one read.
  const read = (): Promise<LiveFrame> => {
    pending ??= options.refresh().then((frame) => { latest = frame; return frame }).finally(() => { pending = undefined })
    return pending
  }
  const send = (res: ServerResponse, status: number, body: unknown, after?: () => void) => {
    res.writeHead(status, JSON_HEADERS)
    res.end(JSON.stringify(body), after)
  }
  const plain = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(message)
  }

  let port = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // A page on another site can reach 127.0.0.1 through a DNS name it controls. Only our own address is served.
    const host = req.headers.host
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return plain(res, 403, 'Forbidden')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      return plain(res, 405, 'Method not allowed')
    }
    // The target is split by hand. `new URL('//update', base)` would read "update" as a host.
    const target = req.url ?? ''
    const cut = target.indexOf('?')
    const pathname = cut === -1 ? target : target.slice(0, cut)
    const query = new URLSearchParams(cut === -1 ? '' : target.slice(cut + 1))

    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      return res.end(req.method === 'HEAD' ? undefined : latest.page)
    }
    if (pathname !== '/update') return plain(res, 404, 'Not found')

    const since = query.get('since') ?? ''
    const asked = Number(query.get('delay'))
    const delay = Number.isFinite(asked) ? Math.min(Math.max(asked, LIVE_MIN_DELAY_MS), LIVE_MAX_DELAY_MS) : LIVE_MIN_DELAY_MS
    read().then((frame) => {
      // A finished run is always sent in full, so the page ends on the final state whatever it had before.
      const changed = !frame.active || frame.signature !== since
      const body = {
        changed,
        active: frame.active,
        status: frame.status,
        signature: frame.signature,
        nextDelayMs: nextLiveDelay(delay, changed),
        ...(changed ? { update: frame.update } : {}),
      }
      const done = !frame.active && !finishedAnnounced
      if (done) finishedAnnounced = true
      // The run ends the CLI only after the page has been sent it.
      send(res, 200, body, done ? () => options.onFinished?.(frame) : undefined)
    }, (error: unknown) => {
      options.onError?.(error)
      send(res, 502, { error: error instanceof Error ? error.message : String(error), nextDelayMs: LIVE_MAX_DELAY_MS })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
