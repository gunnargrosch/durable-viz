import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-47: an else that only throws, inside a try block, goes to the catch. DV-48: a rejoin past a returning clause.

async function elseThrowsInTry(event: any, context: DurableContext) {
  try {
    if (event.ok) {
      await context.step('work', async () => 1)
    } else {
      throw new Error('not ok')
    }
    await context.step('more', async () => 2)
  } catch (error) {
    await context.step('recover', async () => 3)
  }
  await context.step('after', async () => 4)
}

async function elseThrowsOutsideTry(event: any, context: DurableContext) {
  if (event.ok) {
    await context.step('work', async () => 1)
  } else {
    throw new Error('not ok')
  }
  await context.step('after', async () => 4)
}

async function chainRejoin(event: any, context: DurableContext) {
  if (event.a) {
    await context.step('x', async () => 1)
  } else if (event.b) {
    return await context.step('y', async () => 2)
  }
  await context.step('tail', async () => 3)
}

async function switchRejoin(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      await context.step('x', async () => 1)
      break
    case 'b':
      return await context.step('y', async () => 2)
  }
  await context.step('tail', async () => 3)
}

export const handler = withDurableExecution(chainRejoin)
