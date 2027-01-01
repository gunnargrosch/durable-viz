/**
 * Recording-only handler: A guard right after a parallel block, so a failed
 * branch ends the run before the next condition. Not part of ../examples.
 * Recorded from the sample app of the durable-viz agents blog post.
 */

import {
  withDurableExecution,
  defaultSerdes,
  type DurableContext,
} from '@aws/durable-execution-sdk-js'

interface OrderEvent {
  orderId: string
  items: string[]
  total: number
  paymentMethod: string
}

interface ApprovalResult {
  approved: boolean
  notes?: string
}

export const handler = withDurableExecution(async (
  event: OrderEvent,
  context: DurableContext
): Promise<Record<string, unknown>> => {

  // Validate and enrich the order
  const order = await context.step('validate-order', async () => {
    return { ...event, validated: true, timestamp: new Date().toISOString() }
  })

  // Check inventory and reserve payment in parallel
  const results = await context.parallel('prepare-order', [
    {
      name: 'check-inventory',
      func: async (ctx) => {
        return await ctx.invoke('check-inventory', 'order-inventory', {
          items: order.items,
        })
      },
    },
    {
      name: 'reserve-payment',
      func: async (ctx) => {
        return await ctx.invoke('reserve-payment', 'order-payment', {
          total: order.total,
          paymentMethod: order.paymentMethod,
        })
      },
    },
  ])

  // Stop the order if either branch failed
  if (results.failureCount > 0) {
    throw results.failed()[0].error
  }

  // High-value orders need manager approval
  if (event.total > 5000) {
    const approval = await context.waitForCallback<ApprovalResult>(
      'manager-approval',
      async (callbackId) => {
        context.logger.info('Awaiting approval', { callbackId, orderId: event.orderId })
      },
      { timeout: { hours: 24 }, serdes: defaultSerdes }
    )

    if (!approval.approved) {
      return { status: 'rejected', orderId: event.orderId, notes: approval.notes }
    }
  }

  // Fulfill the order
  const shipment = await context.step('fulfill-order', async () => {
    return { shipped: true, trackingId: `TRK-${event.orderId}` }
  })

  // Confirm to the customer (logged only for now)
  await context.step('send-confirmation', async () => {
    context.logger.info('Order confirmation', {
      orderId: event.orderId,
      trackingId: shipment.trackingId,
      items: event.items,
      total: event.total,
    })
    return { sent: true }
  })

  return { status: 'completed', orderId: event.orderId, shipment }
})
