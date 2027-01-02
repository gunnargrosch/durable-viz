import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-62: loop bodies without braces, and loops written as forEach callbacks.

async function bracelessBodies(event: any, context: DurableContext) {
  for (const item of event.items) await context.step('each-item', async () => item)
  while (event.more) await context.step('while-step', async () => 1)
  for (const item of event.items) if (item.ready) await context.step('ready-item', async () => item)
}

async function forEachCallback(event: any, context: DurableContext) {
  event.items.forEach(async (item: any) => {
    if (item.skip) return
    await context.step('process', async () => item)
  })
  await context.step('after', async () => 1)
}

async function forEachExpression(event: any, context: DurableContext) {
  ;['a', 'b'].forEach((name) => context.step('literal', async () => name))
}

async function forEachWithoutWork(event: any, context: DurableContext) {
  event.items.forEach((item: any) => console.log(item))
  await context.step('only', async () => 1)
}

export const handler = withDurableExecution(bracelessBodies)
