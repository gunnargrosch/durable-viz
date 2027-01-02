import { withDurableExecution } from '@aws/durable-execution-sdk-js'

// DV-40: a map whose item function has a guard but no durable operation.
export const handler = withDurableExecution(async (event: string[], context) => {
  await context.map('check', event, async (_ctx, item: string) => {
    if (item === 'fail') throw new Error('item failed')
    return item
  })
  return 'ok'
})
