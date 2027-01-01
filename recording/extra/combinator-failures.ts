/**
 * Recording-only handler: Combinators with a member that fails, which none of the
 * examples have. Not part of ../examples.
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (_event: unknown, context: DurableContext) => {
  // Every member settles; the payment fails.
  const inventory = context.invoke('check-inventory', 'InventoryFunction', { items: ['book'] })
  const payment = context.invoke('charge-payment', 'PaymentFunction', { fail: true })
  const settled = await context.promise.allSettled('settle-checks', [inventory, payment])

  // The first success wins; shipping fails, fraud succeeds.
  const fraud = context.invoke('screen-fraud', 'FraudFunction', {})
  const shipping = context.invoke('quote-shipping', 'ShippingFunction', { fail: true })
  await context.promise.any('first-answer', [fraud, shipping])

  // all fails when a member fails. The handler catches it and carries on.
  let allFailed = false
  try {
    await context.promise.all('reserve-both', [
      context.invoke('reserve-stock', 'InventoryFunction', {}),
      context.invoke('hold-payment', 'PaymentFunction', { fail: true }),
    ])
  } catch {
    allFailed = true
  }

  return await context.step('record-outcome', async () => ({ settled: settled.length, allFailed }))
})
