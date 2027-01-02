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

// DV-55: a `break` at any depth in a case leaves the switch: in an if, an else, a nested block, with more of the case after it.
async function breakNested(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      await context.step('first', async () => 1)
      if (event.mode === 1) {
        await context.step('mode-one', async () => 2)
        if (event.stop) break
        await context.step('mode-one-more', async () => 3)
      } else {
        {
          await context.step('else-work', async () => 4)
          if (event.halt) break
        }
        await context.step('else-more', async () => 5)
      }
      await context.step('rest-of-a', async () => 6)
      break
    default:
      await context.step('other', async () => 7)
  }
  await context.step('finish', async () => 8)
}

// A break in an else branch with work, and a switch that is the first thing in a loop body.
async function breakInElse(event: any, context: DurableContext) {
  for (const item of event.items) {
    switch (item.kind) {
      case 'a':
        if (item.ready) {
          await context.step('go', async () => item)
        } else {
          await context.step('wait', async () => item)
          break
        }
        await context.step('after-ready', async () => item)
        break
      default:
        await context.step('other', async () => item)
    }
    await context.step('record', async () => item)
  }
}

// A break inside a loop inside the case leaves the loop; a break in a case's first branch leaves the switch.
async function breakLoopInCase(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      for (const item of event.items) {
        await context.step('each', async () => item)
        if (item.done) break
      }
      await context.step('after-loop', async () => 1)
      break
    default:
      await context.step('other', async () => 2)
  }
  await context.step('finish', async () => 3)
}

// The first case returns: the later cases still belong to the switch's unit.
async function breakAfterReturnCase(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'stop':
      return await context.step('stop', async () => 1)
    case 'a':
      await context.step('a', async () => 2)
      if (event.skip) break
      await context.step('a-more', async () => 3)
      break
    default:
      await context.step('other', async () => 4)
  }
  await context.step('finish', async () => 5)
}

export const handler = withDurableExecution(plainSwitch)
