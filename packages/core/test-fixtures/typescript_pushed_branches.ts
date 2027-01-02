import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-58: operations pushed onto a list that a combinator or parallel waits on are its branches.

async function loopIntoList(event: any, context: DurableContext) {
  const pending = []
  for (const id of event.ids) {
    pending.push(context.step(`load-${id}`, async () => id))
  }
  await Promise.all(pending)
  await context.step('after', async () => 1)
}

async function startedInLoop(event: any, context: DurableContext) {
  const tasks: Promise<number>[] = []
  for (const id of event.ids) {
    const task = context.step('score', async () => id)
    tasks.push(task)
  }
  await context.promise.all('score-all', tasks)
}

async function pushedOneByOne(event: any, context: DurableContext) {
  const pending = []
  pending.push(context.step('first', async () => 1))
  pending.push(context.step('second', async () => 2))
  await context.promise.all('both', pending)
}

async function parallelBranchesInLoop(event: any, context: DurableContext) {
  const branches = []
  for (const id of event.ids) {
    branches.push(async (ctx: DurableContext) => ctx.step('branch-step', async () => id))
  }
  await context.parallel('fan-out', branches)
}

async function forEachIntoList(event: any, context: DurableContext) {
  const pending = []
  event.ids.forEach((id: string) => pending.push(context.step('each', async () => id)))
  await Promise.all(pending)
}

export const handler = withDurableExecution(loopIntoList)
