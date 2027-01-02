import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

interface NotifyEvent {
  orderId: string
  trackingId: string
}

export const handler = withDurableExecution(async (
  event: NotifyEvent,
  context: DurableContext
): Promise<Record<string, unknown>> => {

  // Look up who to notify
  const customer = await context.step('load-order', async () => {
    return { orderId: event.orderId, trackingId: event.trackingId, email: 'customer@example.com', phone: '+15555550100' }
  })

  // Email, text and CRM update at the same time. Wait for all three, even if one fails.
  const channels = ['email', 'sms', 'crm']
  const results = await context.parallel('notify-customer', [
    {
      name: 'send-email',
      func: async (ctx) => ctx.invoke('send-email', 'notify-email', { to: customer.email, trackingId: customer.trackingId }),
    },
    {
      name: 'send-sms',
      func: async (ctx) => ctx.invoke('send-sms', 'notify-sms', { to: customer.phone, trackingId: customer.trackingId }),
    },
    {
      name: 'update-crm',
      func: async (ctx) => ctx.invoke('update-crm', 'notify-crm', { orderId: customer.orderId, event: 'shipped' }),
    },
  ], { completionConfig: { toleratedFailurePercentage: 100 } })

  // A notification that reached nobody is a failure, even though each channel was tried
  if (results.successCount === 0) {
    throw new Error(`No channel reached the customer for order ${event.orderId}`)
  }

  // Record which channels went through
  return await context.step('record-delivery', async () => {
    return {
      orderId: event.orderId,
      delivered: results.succeeded().map((item) => channels[item.index]),
      failed: results.failed().map((item) => channels[item.index]),
    }
  })
})
