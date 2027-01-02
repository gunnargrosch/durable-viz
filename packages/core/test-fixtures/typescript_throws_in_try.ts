import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-47, DV-48: an error thrown inside a try block goes to its catch. Each function is a handler;
// the last line picks the one under test.

async function guardThrow(event: any, context: DurableContext) {
  try {
    if (!event.id) throw new Error('no id')
    await context.step('load', async () => event.id)
  } catch (error) {
    await context.step('recover', async () => 0)
  }
  await context.step('finish', async () => 1)
}

async function branchThrow(event: any, context: DurableContext) {
  try {
    await context.step('charge', async () => 1)
    if (event.declined) {
      await context.step('log-decline', async () => 2)
      throw new Error('declined')
    }
    await context.step('ship', async () => 3)
  } catch (error) {
    await context.step('refund', async () => 4)
  }
}

async function rethrowToOuter(event: any, context: DurableContext) {
  try {
    try {
      await context.step('inner', async () => 1)
    } catch (error) {
      throw error
    }
    await context.step('after-inner', async () => 2)
  } catch (error) {
    await context.step('outer-recover', async () => 3)
  }
}

async function throwOutsideTry(event: any, context: DurableContext) {
  if (!event.id) throw new Error('no id')
  await context.step('load', async () => event.id)
}

export const handler = withDurableExecution(guardThrow)
