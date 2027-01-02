import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-48: a branch, a try block or a catch clause that ends with return, throw, continue or break
// after an if, a loop or a try with durable work ends there on every path.

async function thenEndsWithIf(event: any, context: DurableContext) {
  if (event.a) {
    if (event.b) {
      await context.step('b', async () => 1)
    }
    return 'done'
  }
  await context.step('tail', async () => 2)
}

async function thenEndsWithLoop(event: any, context: DurableContext) {
  if (event.a) {
    for (const item of event.items) {
      await context.step('item', async () => item)
    }
    return 'done'
  }
  await context.step('tail', async () => 2)
}

async function loopBranchEnds(event: any, context: DurableContext) {
  for (const entry of event.entries) {
    if (entry.nested) {
      for (const child of entry.children) {
        await context.step('child', async () => child)
      }
      continue
    }
    if (entry.guarded) {
      try {
        await context.step('guarded', async () => entry)
      } catch (error) {
        await context.step('guarded-failed', async () => entry)
      }
      break
    }
    await context.step('plain', async () => entry)
  }
  await context.step('after-loop', async () => 3)
}

async function tryEndsWithIf(event: any, context: DurableContext) {
  try {
    await context.step('first', async () => 1)
    if (event.more) {
      await context.step('more', async () => 2)
    }
    return 'ok'
  } catch (error) {
    for (const undo of event.undo) {
      await context.step('undo', async () => undo)
    }
    throw error
  }
}

export const handler = withDurableExecution(thenEndsWithIf)
