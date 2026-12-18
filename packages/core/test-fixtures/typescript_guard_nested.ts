import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.step('load', async () => event)

  if (event.premium) {
    await context.step('premium', async () => 1)
    if (event.blocked) {
      return { status: 'blocked' }
    }
  }

  return context.step('finish', async () => 1)
})
