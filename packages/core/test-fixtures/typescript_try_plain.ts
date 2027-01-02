import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  await context.step('load', async () => event)
  // A try with no durable work in it and none in the catch draws nothing
  let parsed
  try {
    parsed = JSON.parse(event.body)
  } catch (error) {
    return { status: 'bad json' }
  }
  await context.step('save', async () => parsed)
})
