import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-52: labeled loops. A jump to the loop it is in is a plain jump. A jump to an outer loop goes to that loop (jumpDepth).

async function labeledInnermost(event: any, context: DurableContext) {
  scan: for (const item of event.items) {
    if (item.skip) continue scan
    await context.step('work', async () => item)
    if (item.stop) break scan
  }
  await context.step('after', async () => 1)
}

async function labeledOuter(event: any, context: DurableContext) {
  outer: for (const group of event.groups) {
    for (const item of group.items) {
      if (item.skip) continue outer
      await context.step('inner', async () => item)
    }
    await context.step('after-inner', async () => group)
  }
  await context.step('done', async () => 1)
}

async function labeledBreakOuter(event: any, context: DurableContext) {
  outer: for (const group of event.groups) {
    for (const item of group.items) {
      if (item.stop) break outer
      await context.step('inner', async () => item)
    }
    await context.step('after-inner', async () => group)
  }
  await context.step('done', async () => 1)
}

async function labeledBranch(event: any, context: DurableContext) {
  outer: for (const group of event.groups) {
    for (const item of group.items) {
      if (item.ok) {
        await context.step('ok', async () => item)
        continue outer
      }
      await context.step('inner', async () => item)
    }
    await context.step('after-inner', async () => group)
  }
  await context.step('done', async () => 1)
}

async function labeledElse(event: any, context: DurableContext) {
  outer: for (const group of event.groups) {
    for (const item of group.items) {
      if (item.ok) {
        await context.step('ok', async () => item)
      } else {
        break outer
      }
      await context.step('inner', async () => item)
    }
    await context.step('after-inner', async () => group)
  }
  await context.step('done', async () => 1)
}

export const handler = withDurableExecution(labeledInnermost)
