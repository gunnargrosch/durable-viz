import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-53: an operation on the right of &&, || or ?? runs only sometimes.

async function andOperation(event: any, context: DurableContext) {
  event.notify && await context.step('notify', async () => 1)
  await context.step('after', async () => 2)
}

async function orOperation(event: any, context: DurableContext) {
  const cached = event.cached || await context.step('load', async () => 1)
  await context.step('use', async () => cached)
}

async function nullishOperation(event: any, context: DurableContext) {
  const value = event.value ?? await context.step('default', async () => 0)
  return value
}

async function operationOnBothSides(event: any, context: DurableContext) {
  const ready = (await context.step('check', async () => true)) && await context.step('confirm', async () => true)
  return ready
}

async function inIfCondition(event: any, context: DurableContext) {
  if (event.enabled && await context.step('probe', async () => true)) {
    await context.step('run', async () => 1)
  }
}

export const handler = withDurableExecution(andOperation)
