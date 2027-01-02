import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-60: a catch (or try block) that returns still runs the finally block first.

async function catchReturns(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
  } catch (error) {
    return 'failed'
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function catchWorkThenReturns(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
  } catch (error) {
    await context.step('compensate', async () => 2)
    return 'failed'
  } finally {
    await context.step('cleanup', async () => 3)
  }
  await context.step('after', async () => 4)
}

async function tryReturns(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
    return 'ok'
  } catch (error) {
    await context.step('handle', async () => 2)
  } finally {
    await context.step('cleanup', async () => 3)
  }
}

async function finallyOnly(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
    return 'ok'
  } finally {
    await context.step('cleanup', async () => 2)
  }
}

async function finallyOnlyGuard(event: any, context: DurableContext) {
  try {
    if (!event.id) throw new Error('no id')
    await context.step('work', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function finallyOnlyEarlyReturn(event: any, context: DurableContext) {
  try {
    if (event.done) return 'done'
    await context.step('work', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function bothReturn(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
    return 'ok'
  } catch (error) {
    await context.step('handle', async () => 2)
    return 'failed'
  } finally {
    await context.step('cleanup', async () => 3)
  }
}

export const handler = withDurableExecution(catchReturns)
