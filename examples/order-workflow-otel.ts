/**
 * Example durable function: the first steps of the order workflow, with the
 * OpenTelemetry plugin registered in invocation mode.
 *
 * Run: npx durable-viz examples/order-workflow-otel.ts --open
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
import { createOtelPluginFactory } from '@aws/durable-execution-sdk-js-otel'

interface OrderEvent {
  orderId: string
}

interface ApprovalResult {
  approved: boolean
  notes?: string
}

export const handler = withDurableExecution(
  async (event: OrderEvent, context: DurableContext): Promise<Record<string, unknown>> => {
    // Validate the order
    const order = await context.step('validate-order', async () => {
      return { ...event, validated: true }
    })

    // The manager approves every order
    const approval = await context.waitForCallback<ApprovalResult>(
      'manager-approval',
      async (callbackId) => {
        context.logger.info('Awaiting approval', { callbackId, orderId: event.orderId })
      },
    )

    // Fulfill the order
    const shipment = await context.step('fulfill-order', async () => {
      return { shipped: true, approved: approval.approved, trackingId: `TRK-${order.orderId}` }
    })

    return { status: 'completed', orderId: event.orderId, shipment }
  },
  {
    plugins: [
      createOtelPluginFactory({ mode: 'invocation', workflowSpanName: 'OrderWorkflow' }),
    ],
  },
)
