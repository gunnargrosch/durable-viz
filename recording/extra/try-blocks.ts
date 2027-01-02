/**
 * Recording-only handler: try/catch around durable steps, which none of the examples
 * have. The input's `mode` picks the path. Not part of ../examples.
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

interface TryEvent {
  /** "fail-second": the second step in the block fails. "rethrow": the notification fails. Anything else: no failure. */
  mode?: string
}

export const handler = withDurableExecution(async (event: TryEvent, context: DurableContext) => {
  // The second step fails, and the catch compensates. The step doesn't retry.
  try {
    await context.step('reserve-stock', async () => ({ reserved: true }))
    await context.step('charge-card', async () => {
      if (event.mode === 'fail-second') throw new Error('Card declined')
      return { charged: true }
    }, { retryStrategy: () => ({ shouldRetry: false }) })
  } catch (error) {
    await context.step('release-stock', async () => ({ released: true }))
  }

  await context.step('record-order', async () => ({ recorded: true }))

  // The catch has no durable work and rethrows, so a failure here ends the run.
  try {
    await context.step('notify-customer', async () => {
      if (event.mode === 'rethrow') throw new Error('Mail service down')
      return { notified: true }
    }, { retryStrategy: () => ({ shouldRetry: false }) })
  } catch (error) {
    context.logger.error('Notification failed')
    throw error
  }

  return await context.step('finish', async () => ({ done: true }))
})
