import { withDurableExecution, withRetry, NestingType, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: { items: string[] }, context: DurableContext) => {
  await context.parallel('prepare', [
    { name: 'a', func: async (ctx) => ctx.step('a-step', async () => 1) },
  ], { nesting: NestingType.FLAT, completionConfig: { minSuccessful: 1 } })

  await context.map('each', event.items, async (ctx, item) => ctx.step(`do-${item}`, async () => item), {
    completionConfig: { toleratedFailurePercentage: 25, toleratedFailureCount: 2 },
  })

  await withRetry(context, 'retry-it', async (ctx, attempt) => ctx.step(`try-${attempt}`, async () => attempt), {
    retryStrategy: () => ({ shouldRetry: false }),
    wrapWithRunInChildContext: false,
  })
})
