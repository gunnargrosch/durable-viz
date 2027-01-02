/**
 * The worker inside the MicroVM image that the MicroVM examples (microvm.ts and microvm.py)
 * send their jobs to. Lambda starts it when the image is built and snapshots it, then delivers
 * each job in the `run` hook or as a request to the worker's routes.
 *
 * One worker serves both examples:
 *   /write and a default job without `wrote` -> writes /tmp/session/<key>.txt and returns { key, wrote: true }
 *   /read and a default job with `wrote`      -> reads that file back
 * The Python example sends its session jobs to /write and /read. The TypeScript example sends
 * them to the default handler. The first job of a session writes a file and the second reads it,
 * so the session shows that its jobs share one MicroVM.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startMicrovmWorker } from '@aws/durable-execution-sdk-js-compute-worker/microvm'

const SESSION_DIR = '/tmp/session'

type Job = Record<string, unknown>

async function write(input: Job, microvmId: string): Promise<Job> {
  const key = String(input.key)
  await mkdir(SESSION_DIR, { recursive: true })
  await writeFile(join(SESSION_DIR, `${key}.txt`), `written for ${key}`)
  return { key, wrote: true, microvmId }
}

async function read(input: Job, microvmId: string): Promise<Job> {
  const key = String(input.key)
  const content = await readFile(join(SESSION_DIR, `${key}.txt`), 'utf-8')
  return { key, content, microvmId }
}

await startMicrovmWorker<Job, Job>({
  handler: (input, context) => ('wrote' in input ? read(input, context.microvmId) : write(input, context.microvmId)),
  routes: {
    '/write': (input, context) => write(input, context.microvmId),
    '/read': (input, context) => read(input, context.microvmId),
  },
})
