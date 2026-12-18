import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js'
export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.runInChildContext('expr-child', async (ctx) => ctx.step('inner-expr', async () => 1))
  await context.runInChildContext('block-child', async (ctx) => {
    return ctx.step('inner-block', async () => 1)
  })
  await context.runInChildContext('await-child', async (ctx) => await ctx.step('inner-await', async () => 1))
  return {}
})
