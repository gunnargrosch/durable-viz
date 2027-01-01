import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: { orderId: string }, ctx: DurableContext) => {
  const reserve = ctx.step('reserve', async () => reserveStock(event.orderId))
  const charge = ctx.step('charge', async () => chargeCard(event.orderId))
  const pending = ctx.promise.all('reserve-and-charge', [reserve, charge])
  return pending
})
