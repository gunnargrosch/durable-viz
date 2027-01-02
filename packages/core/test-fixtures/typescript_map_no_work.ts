import { withDurableExecution } from '@aws/durable-execution-sdk-js'

// DV-40: a map whose item function has no durable operation.
const score = async (_ctx: unknown, item: string) => item.length

export const handler = withDurableExecution(async (event: string[], context) => {
  await context.map('score-inline', event, async (_ctx, item: string) => item.length)
  await context.map('score-ref', event, score)
  return 'ok'
})
