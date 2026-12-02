import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.step('load', async () => event)

  if (event.vip) {
    await context.step('vip', async () => 1)
  } else {
    await context.step('reject', async () => 1)
    return { status: 'rejected' }
  }

  if (event.urgent) {
    await context.step('rush', async () => 1)
  } else {
    return { status: 'skipped' }
  }

  return context.step('finish', async () => 1)
})
