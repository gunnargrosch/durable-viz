import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-54: else { continue } and else { break } go back to the loop or out of it.

async function elseContinue(event: any, context: DurableContext) {
  for (const item of event.items) {
    if (item.ok) {
      await context.step('ok', async () => item)
    } else {
      continue
    }
    await context.step('after', async () => item)
  }
}

async function elseBreak(event: any, context: DurableContext) {
  for (const item of event.items) {
    if (item.ok) {
      await context.step('process', async () => item)
    } else {
      break
    }
  }
  await context.step('done', async () => 1)
}

async function elseIfContinue(event: any, context: DurableContext) {
  for (const item of event.items) {
    if (item.first) {
      await context.step('first', async () => item)
    } else if (item.skip) {
      continue
    } else {
      await context.step('other', async () => item)
    }
    await context.step('after', async () => item)
  }
}

export const handler = withDurableExecution(elseContinue)
