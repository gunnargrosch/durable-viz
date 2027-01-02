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

async function labeledCatch(event: any, context: DurableContext) {
  outer: for (const group of event.groups) {
    for (const item of group.items) {
      try {
        await context.step('risky', async () => item)
      } catch (error) {
        continue outer
      }
      await context.step('inner', async () => item)
    }
    await context.step('after-inner', async () => group)
  }
  await context.step('done', async () => 1)
}

async function labeledChild(event: any, context: DurableContext) {
  await context.runInChildContext('child', async (child: DurableContext) => {
    outer: for (const group of event.groups) {
      for (const item of group.items) {
        if (item.skip) continue outer
        await child.step('inner', async () => item)
      }
      await child.step('after-inner', async () => group)
    }
  })
  await context.step('done', async () => 1)
}

async function labeledParallelBranch(event: any, context: DurableContext) {
  await context.parallel('fan-out', [
    async (branch: DurableContext) => {
      outer: for (const group of event.groups) {
        for (const item of group.items) {
          if (item.stop) break outer
          await branch.step('inner', async () => item)
        }
      }
    },
    async (branch: DurableContext) => {
      await branch.step('other', async () => 1)
    },
  ])
  await context.step('done', async () => 1)
}

async function labeledThreeDeep(event: any, context: DurableContext) {
  outer: for (const a of event.as) {
    for (const b of a.bs) {
      for (const c of b.cs) {
        if (c.skip) continue outer
        await context.step('deep', async () => c)
      }
      await context.step('mid', async () => b)
    }
  }
  await context.step('done', async () => 1)
}

export const handler = withDurableExecution(labeledInnermost)
