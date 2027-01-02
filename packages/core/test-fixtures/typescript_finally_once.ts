import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-60: a try with no durable work and a durable catch, with a finally. The finally is drawn once
// even when the paths leave differently.

async function catchReturnsTryCarriesOn(event: any, context: DurableContext) {
  try {
    JSON.parse(event.body)
  } catch (error) {
    await context.step('report', async () => 1)
    return 'bad body'
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function tryReturnsCatchCarriesOn(event: any, context: DurableContext) {
  try {
    JSON.parse(event.body)
    return 'ok'
  } catch (error) {
    await context.step('report', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function bothReturn(event: any, context: DurableContext) {
  try {
    JSON.parse(event.body)
    return 'ok'
  } catch (error) {
    await context.step('report', async () => 1)
    return 'bad body'
  } finally {
    await context.step('cleanup', async () => 2)
  }
}

async function neitherEnds(event: any, context: DurableContext) {
  try {
    JSON.parse(event.body)
  } catch (error) {
    await context.step('report', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
  }
  await context.step('after', async () => 3)
}

// A finally that ends with return or throw overrides the path.

async function finallyReturns(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
  } catch (error) {
    await context.step('handle', async () => 2)
  } finally {
    await context.step('cleanup', async () => 3)
    return 'done'
  }
}

async function finallyThrows(event: any, context: DurableContext) {
  try {
    await context.step('work', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
    throw new Error('always')
  }
}

async function finallyReturnsNoCatch(event: any, context: DurableContext) {
  try {
    if (event.stop) return 'early'
    await context.step('work', async () => 1)
  } finally {
    await context.step('cleanup', async () => 2)
    return 'done'
  }
}

export const handler = withDurableExecution(catchReturnsTryCarriesOn)
