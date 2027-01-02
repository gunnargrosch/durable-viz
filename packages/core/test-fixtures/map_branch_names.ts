import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

async function reserve(ctx: DurableContext, item: string) {
  return await ctx.step('reserve-named', async () => ({ item }))
}

export const handler = withDurableExecution(async (event: { items: string[] }, context: DurableContext) => {
  await context.map('inline', event.items, async (ctx, item) => {
    return await ctx.step('reserve-inline', async () => ({ item }))
  })
  await context.map('named', event.items, reserve)
  await context.map('thresholds', event.items, async (ctx, item) => {
    return await ctx.step('counted', async () => ({ item }))
  }, { completionConfig: { minSuccessful: 1, toleratedFailureCount: 2, toleratedFailurePercentage: 10 } })
  return {}
})
