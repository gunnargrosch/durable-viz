/**
 * Example durable function: order processing with the config options of each operation.
 *
 * Run: npx durable-viz examples/order-workflow-config.ts --open
 */

import {
  withDurableExecution,
  withRetry,
  createRetryStrategy,
  NestingType,
  StepSemantics,
  type DurableContext,
} from '@aws/durable-execution-sdk-js'

interface OrderEvent {
  orderId: string
  items: string[]
  total: number
}

interface ApprovalResult {
  approved: boolean
  notes?: string
}

export const handler = withDurableExecution(async (
  event: OrderEvent,
  context: DurableContext
): Promise<Record<string, unknown>> => {

  // Validate the order once per attempt, even when the step is retried
  const order = await context.step('validate-order', async () => {
    return { ...event, validated: true }
  }, { semantics: StepSemantics.AtMostOncePerRetry, subType: 'OrderValidation' })

  // Reserve each item, four at a time, and tolerate two failures
  const reservations = await context.map('reserve-items', order.items,
    async (ctx, item) => {
      return await ctx.step('reserve-item', async () => {
        return { item, reserved: true }
      })
    },
    {
      nesting: NestingType.FLAT,
      completionConfig: { toleratedFailureCount: 2 },
      maxConcurrency: 4,
    },
  )

  // Start fulfillment in another durable function, as a tenant
  const fulfillment = await context.invoke('start-fulfillment', 'tenant-fulfillment',
    { orderId: order.orderId },
    { tenantId: 'tenant-abc-123' },
  )

  // Settle the ledger in a child context that writes no record of its own
  const settlement = await context.runInChildContext('settlement',
    async (child) => {
      return await child.step('close-ledger', async () => {
        return { closed: true }
      })
    },
    { virtualContext: true, subType: 'Settlement' },
  )

  // Poll until the shipment is ready
  const shipment = await context.waitForCondition('await-shipment',
    async (state) => ({ polls: state.polls + 1 }),
    {
      initialState: { polls: 0 },
      waitStrategy: (state) => state.polls >= 2
        ? { shouldContinue: false }
        : { shouldContinue: true, delay: { seconds: 1 } },
    },
  )

  // Ask a manager to approve, and wait for the answer
  const [approvalResult, callbackId] = await context.createCallback<ApprovalResult>('manager-approval')
  await context.step('notify-manager', async () => {
    context.logger.info('Awaiting approval', { callbackId, orderId: order.orderId })
  })
  const approval = await approvalResult

  // Charge the payment, and run the whole block again when it fails
  const payment = await withRetry(context, 'retry-payment',
    async (ctx) => {
      return await ctx.step('charge-payment', async () => {
        return { charged: true, total: order.total }
      })
    },
    { retryStrategy: createRetryStrategy({ maxAttempts: 3 }) },
  )

  // Pack the order and create its label at the same time
  const [packed, label] = await context.promise.all('await-prepare', [
    context.step('pack-order', async () => ({ packed: true })),
    context.invoke('create-label', 'ShippingFunction', { orderId: order.orderId }),
  ])

  await context.step('send-confirmation', async () => {
    return { sent: true }
  })

  return {
    status: approval.approved ? 'completed' : 'rejected',
    orderId: order.orderId,
    reserved: reservations.succeeded().length,
    fulfillment,
    settlement,
    payment,
    shipment,
    packed,
    label,
  }
})
