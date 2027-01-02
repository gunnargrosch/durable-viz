import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-52: a label on a switch or a plain block. `break label` leaves that statement.

async function labeledSwitch(event: any, context: DurableContext) {
  sw: switch (event.kind) {
    case 'a':
      await context.step('prepare-a', async () => 1)
      if (event.skip) break sw
      await context.step('finish-a', async () => 2)
      break
    case 'b':
      await context.step('run-b', async () => 3)
      break sw
    default:
      await context.step('run-default', async () => 4)
  }
  await context.step('after', async () => 5)
}

async function labeledBlock(event: any, context: DurableContext) {
  await context.step('first', async () => 1)
  blk: {
    if (event.skip) break blk
    await context.step('inside', async () => 2)
    await context.step('inside-too', async () => 3)
  }
  await context.step('after', async () => 4)
}

async function labeledBlockBranch(event: any, context: DurableContext) {
  blk: {
    if (event.ready) {
      await context.step('ready', async () => 1)
      break blk
    }
    await context.step('not-ready', async () => 2)
  }
  await context.step('after', async () => 3)
}

async function labeledBlockInLoop(event: any, context: DurableContext) {
  for (const item of event.items) {
    blk: {
      if (item.skip) break blk
      await context.step('work', async () => item)
    }
    await context.step('record', async () => item)
  }
}

// A branch with work that ends with a plain break leaves the switch as well.
async function switchBranchBreak(event: any, context: DurableContext) {
  switch (event.kind) {
    case 'a':
      if (event.retry) {
        await context.step('retry-a', async () => 1)
        break
      }
      await context.step('run-a', async () => 2)
      break
    default:
      await context.step('run-default', async () => 3)
  }
  await context.step('after', async () => 4)
}

export const handler = withDurableExecution(labeledSwitch)
