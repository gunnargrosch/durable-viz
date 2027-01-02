import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-55: switch statements with durable calls in the cases.

async function plainSwitch(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'card':
      await context.step('charge-card', async () => 1)
      break
    case 'invoice':
      await context.step('send-invoice', async () => 2)
      break
    default:
      await context.step('reject', async () => 3)
  }
  await context.step('finish', async () => 4)
}

async function sharedCases(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
    case 'b':
      await context.step('ab', async () => 1)
      break
    case 'c': {
      await context.step('c', async () => 2)
      break
    }
  }
  await context.step('finish', async () => 3)
}

async function breakInLoop(event: any, context: DurableContext) {
  for (const item of event.items) {
    switch (item.kind) {
      case 'skip':
        continue
      case 'first':
        await context.step('first', async () => item)
        break
      default:
        await context.step('other', async () => item)
    }
    await context.step('after-switch', async () => item)
  }
}

async function returnInCase(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'stop':
      return await context.step('stop', async () => 1)
    default:
      await context.step('go', async () => 2)
  }
  await context.step('finish', async () => 3)
}

// A case with no break runs on into the next one.
async function fallthrough(event: any, context: DurableContext) {
  switch (event.level) {
    case 'gold':
      await context.step('gold-perk', async () => 1)
    case 'silver':
      await context.step('silver-perk', async () => 2)
      break
    default:
      await context.step('basic', async () => 3)
  }
  await context.step('finish', async () => 4)
}

// Falls through a case with no durable work, and into the default.
async function fallIntoDefault(event: any, context: DurableContext) {
  switch (event.level) {
    case 'a':
      await context.step('a', async () => 1)
    case 'b':
      console.log('b')
    default:
      await context.step('rest', async () => 2)
  }
  await context.step('finish', async () => 3)
}

// `if (x) break` inside a case leaves the switch early: the rest of the case runs when x is false.
async function breakInCase(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      await context.step('first', async () => 1)
      if (event.skipRest) break
      await context.step('second', async () => 2)
      break
    default:
      await context.step('other', async () => 3)
  }
  await context.step('finish', async () => 4)
}

// A guard `break` before any work in the case.
async function guardBreakInCase(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      if (event.skip) break
      await context.step('work', async () => 1)
      break
    default:
      await context.step('other', async () => 2)
  }
  await context.step('finish', async () => 3)
}

// The rest of the case after the break guard returns.
async function returnAfterBreakGuard(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      if (event.skip) break
      return await context.step('work', async () => 1)
    default:
      await context.step('other', async () => 2)
  }
  await context.step('finish', async () => 3)
}

export const handler = withDurableExecution(plainSwitch)
