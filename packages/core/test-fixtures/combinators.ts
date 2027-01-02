import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

interface OrderEvent {
  orderId: string
  itemIds: string[]
  warehouses: string[]
}

export const handler = withDurableExecution(async (event: OrderEvent, context: DurableContext) => {
  // Members started in variables, passed by name, with a named combinator
  const inventory = context.step('check-inventory', async () => checkInventory(event.orderId))
  const fraud = context.step('fraud-screening', async () => screenOrder(event.orderId))
  await context.step('audit-log', async () => writeAudit(event.orderId))
  const [stock, risk] = await context.promise.all('validate-order', [inventory, fraud])

  // Inline members, no name: default label
  const notices = await context.promise.allSettled([
    context.invoke('send-email', 'notify-email-fn', { orderId: event.orderId }),
    context.invoke('send-sms', 'notify-sms-fn', { orderId: event.orderId }),
  ])

  // First successful
  const quote = await context.promise.any('cheapest-carrier', [
    context.step('quote-dhl', async () => quoteCarrier('dhl')),
    context.step('quote-ups', async () => quoteCarrier('ups')),
  ])

  // First to finish
  const winner = await context.promise.race('payment-or-timeout', [
    context.waitForCallback('payment-confirmation', async (callbackId) => requestPayment(callbackId)),
    context.wait('payment-deadline', { minutes: 30 }),
  ])

  // Plain Promise.all over durable promises records nothing itself
  const first = context.wait('wait-1-second', { seconds: 1 })
  const second = context.wait('wait-2-seconds', { seconds: 2 })
  await Promise.all([first, second])

  // Plain Promise.race with inline members
  await Promise.race([
    context.wait('short-delay', { seconds: 5 }),
    context.step('poll-status', async () => pollStatus(event.orderId)),
  ])

  // Plain Promise.allSettled and Promise.any
  const reserve = context.step('reserve-stock', async () => reserveStock(event.orderId))
  const hold = context.step('hold-payment', async () => holdPayment(event.orderId))
  await Promise.allSettled([reserve, hold])
  await Promise.any([
    context.invoke('primary-warehouse', 'warehouse-a-fn', event),
    context.invoke('backup-warehouse', 'warehouse-b-fn', event),
  ])

  // Dynamic list built with map, passed inline
  const packed = await context.promise.all(
    'pack-items',
    event.itemIds.map((itemId) => context.step(`pack-${itemId}`, async () => packItem(itemId))),
  )

  // Dynamic list built with map, passed through a variable
  const shipments = event.warehouses.map((warehouse) =>
    context.invoke(`ship-from-${warehouse}`, 'shipping-fn', { warehouse }),
  )
  await context.promise.all('dispatch', shipments)

  // A list filled by a loop: one dynamic branch of the combinator
  const tasks = []
  for (const itemId of event.itemIds) {
    tasks.push(context.invoke(`label-${itemId}`, 'label-fn', { itemId }))
  }
  await context.promise.all('print-labels', tasks)

  // Plain Promise.all over ordinary promises is left alone
  await Promise.all([fetchRates(), fetchTaxes()])

  return { stock, risk, notices, quote, winner, packed }
})
