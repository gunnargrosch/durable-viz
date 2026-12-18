import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.step('load', async () => event)

  if (event.skip) {
    return { status: 'skipped' }
  }

  return context.step('finish', async () => 1)
})
