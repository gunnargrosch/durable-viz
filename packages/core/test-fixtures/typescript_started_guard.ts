import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-3: a guard between two starts, so the start after it may not run.
export const handler = withDurableExecution(async (event: { skip: boolean }, context: DurableContext) => {
  const audit = context.step('audit', async () => 0)
  if (event.skip) return 'skipped'
  const charge = context.step('charge', async () => 1)
  const reserve = context.step('reserve', async () => 2)
  await audit
  await charge
  await reserve
  return 'ok'
})
