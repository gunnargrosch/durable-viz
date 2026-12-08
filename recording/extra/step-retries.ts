/**
 * Recording-only handler: Steps that retry and fail, which none of the
 * examples do. Not part of ../examples.
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

interface RetryEvent {
  failAtEnd?: boolean
}

export const handler = withDurableExecution(async (event: RetryEvent, context: DurableContext) => {
  const startedAt = await context.step('record-start', async () => Date.now())

  // Fails until three seconds have passed, so it takes two or three attempts.
  await context.step('flaky-call', async () => {
    if (Date.now() - startedAt < 3000) throw new Error('Downstream not ready')
    return { ok: true }
  }, {
    retryStrategy: (_error, attempt) => ({ shouldRetry: attempt < 5, delay: { seconds: 2 } }),
  })

  if (event.failAtEnd) {
    await context.step('broken-call', async () => {
      throw new Error('This call always fails')
    }, {
      retryStrategy: (_error, attempt) => ({ shouldRetry: attempt < 2, delay: { seconds: 1 } }),
    })
  }

  return { ok: true }
})
