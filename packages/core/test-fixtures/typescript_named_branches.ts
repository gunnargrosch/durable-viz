import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

async function inventoryBranch(branchCtx: DurableContext) {
  return branchCtx.step('reserve-inventory', async () => true)
}

const riskBranch = async (branchCtx: DurableContext) => {
  // Two steps in sequence inside one branch.
  const profile = await branchCtx.step('load-profile', async () => ({}))
  return branchCtx.step('score-risk', async () => profile)
}

function makeNotifier(channel: string) {
  const notify = async (itemCtx: DurableContext, recipient: string) => {
    return itemCtx.step(`notify-${recipient}`, async () => channel)
  }
  return notify
}

export const handler = withDurableExecution(async (event: { recipients: string[] }, context: DurableContext) => {
  const order = await context.step('load-order', async () => event)

  const checks = await context.parallel('run-checks', [
    { name: 'inventory', func: inventoryBranch },
    { name: 'risk', func: riskBranch },
    { name: 'tax', func: async (inlineCtx: DurableContext) => inlineCtx.step('compute-tax', async () => 0) },
    { name: 'unknown', func: missingBranch },
  ])

  const sent = await context.map(
    // recipients: string[] (one branch per entry) {see notes}
    'notify-all',
    order.recipients,
    makeNotifier('sms'),
  )

  return context.step('finish', async () => ({ checks, sent }))
})
