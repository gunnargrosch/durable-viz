import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
import { createRetryStrategy } from '@aws/durable-execution-sdk-js'

const named = createRetryStrategy({ maxAttempts: 2 })

export const handler = withDurableExecution(async (event: unknown, context: DurableContext) => {
  await context.step('inline', async () => 1, { retryStrategy: () => ({ shouldRetry: false }) })
  await context.step('inline-async', async () => 2, { retryStrategy: async (error, attempt) => ({ shouldRetry: attempt < 3 }) })
  await context.step('inline-function', async () => 3, { retryStrategy: function () { return { shouldRetry: false } } })
  await context.step('by-name', async () => 4, { retryStrategy: named })
  await context.step('none', async () => 5)
})
