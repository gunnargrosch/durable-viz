import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: { vip: boolean; total: number }, context: DurableContext) => {
  const order = await context.step('load', async () => event)

  try {
    await context.step('charge', async () => 1)
  } catch (error) {
    await context.step('refund', async () => 1)
    return { status: 'failed' }
  }

  if (order.vip) {
    await context.step('vip-perk', async () => 1)
  } else if (order.total > 100) {
    await context.step('discount', async () => 1)
    try {
      await context.step('notify', async () => 1)
    } catch (error) {
      await context.step('log-failure', async () => 1)
    }
  } else {
    await context.step('standard', async () => 1)
  }

  if (order.total < 0) {
    // Only the else branch has durable calls.
  } else {
    await context.step('audit', async () => 1)
  }

  return context.step('finish', async () => 1)
})
