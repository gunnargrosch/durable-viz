import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-59: a durable call inside an if condition runs before the condition is decided.

async function conditionCalls(event: any, context: DurableContext) {
  if (await context.step('first-check', async () => event.a)) {
    await context.step('first-body', async () => 1)
  } else if (await context.step('second-check', async () => event.b)) {
    await context.step('second-body', async () => 2)
  } else {
    await context.step('else-body', async () => 3)
  }
  await context.step('finish', async () => 4)
}

async function conditionOnly(event: any, context: DurableContext) {
  if (await context.step('only-check', async () => event.a)) {
    console.log('no durable work in the body')
  }
}

export const handler = withDurableExecution(conditionCalls)
