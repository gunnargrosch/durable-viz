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

// DV-52: a `break label` that is not a direct statement of the switch: in an else, or in a loop (which it leaves too).
async function labeledSwitchDeep(event: any, context: DurableContext) {
  sw: switch (event.kind) {
    case 'a':
      for (const item of event.items) {
        await context.step('each', async () => item)
        if (item.fatal) break sw
      }
      await context.step('after-loop', async () => 1)
      break
    case 'b':
      if (event.ready) {
        await context.step('ready', async () => 2)
      } else {
        await context.step('not-ready', async () => 3)
        if (event.giveUp) break sw
        await context.step('retry', async () => 4)
      }
      await context.step('after-b', async () => 5)
      break
    default:
      await context.step('other', async () => 6)
  }
  await context.step('after', async () => 7)
}

// A labeled block that is one unit: a break at any depth in it leaves the block.
async function labeledBlockLoop(event: any, context: DurableContext) {
  blk: {
    for (const item of event.items) {
      await context.step('each', async () => item)
      if (item.fatal) break blk
    }
  }
  await context.step('after', async () => 1)
}

async function labeledBlockElse(event: any, context: DurableContext) {
  blk: {
    if (event.ready) {
      await context.step('ready', async () => 1)
    } else {
      await context.step('prepare', async () => 2)
      if (event.skip) break blk
      await context.step('finish-prepare', async () => 3)
    }
  }
  await context.step('after', async () => 4)
}

// A block of several units with a break label inside a loop in it is not drawn as a jump (a shared change is needed).
async function labeledBlockSeveral(event: any, context: DurableContext) {
  blk: {
    for (const item of event.items) {
      await context.step('each', async () => item)
      if (item.fatal) break blk
    }
    await context.step('more', async () => 1)
  }
  await context.step('after', async () => 2)
}

export const handler = withDurableExecution(labeledSwitch)
