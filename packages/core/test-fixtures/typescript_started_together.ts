import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// DV-3: a durable operation starts when it's called, not when it's awaited.
// Each function below is a handler; the last line picks the one under test.

async function twoChildren(event: any, context: DurableContext) {
  const payment = context.runInChildContext('payment', async (ctx) => ctx.step('charge-card', async () => 1))
  const inventory = context.runInChildContext('inventory', async (ctx) => ctx.step('reserve-stock', async () => 2))
  const paid = await payment
  const reserved = await inventory
  return context.step('ship', async () => ({ paid, reserved }))
}

async function mixedKinds(event: any, context: DurableContext) {
  await context.step('validate', async () => event)
  const charge = context.step('charge', async () => 1)
  const coolDown = context.wait('cool-down', { seconds: 30 })
  const score = context.invoke('score', 'arn:aws:lambda:us-east-1:123456789012:function:scorer', event)
  await coolDown
  await charge
  return await score
}

async function startedAlone(event: any, context: DurableContext) {
  const audit = context.step('audit', async () => 1)
  await context.step('prepare', async () => 2)
  await audit
  await context.step('finish', async () => 3)
}

async function withCombinator(event: any, context: DurableContext) {
  const first = context.step('first', async () => 1)
  const second = context.step('second', async () => 2)
  const third = context.step('third', async () => 3)
  await context.promise.all([first, second])
  await third
}

async function combinatorOnly(event: any, context: DurableContext) {
  const first = context.step('first', async () => 1)
  const second = context.step('second', async () => 2)
  await Promise.all([first, second])
}

async function operationInBetween(event: any, context: DurableContext) {
  const left = context.step('left', async () => 1)
  const right = context.step('right', async () => 2)
  await context.step('between', async () => 3)
  await left
  await right
}

async function insideChild(event: any, context: DurableContext) {
  await context.runInChildContext('outer', async (ctx) => {
    const a = ctx.step('inner-a', async () => 1)
    const b = ctx.step('inner-b', async () => 2)
    await a
    await b
  })
  await context.parallel('fan', [
    async (ctx) => {
      const c = ctx.step('branch-c', async () => 3)
      const d = ctx.step('branch-d', async () => 4)
      await d
      await c
    },
    async (ctx) => ctx.step('branch-e', async () => 5),
  ])
}

async function notGrouped(event: any, context: DurableContext) {
  const unused = context.step('never-awaited', async () => 1)
  const later = context.step('awaited-in-if', async () => 2)
  const inCallback = context.step('awaited-in-callback', async () => 3)
  const inLoop = context.step('awaited-in-loop', async () => 4)
  if (event.wait) {
    await later
  }
  const run = async () => await inCallback
  for (const item of event.items) {
    await inLoop
  }
  await run()
}

async function inLoopIntoList(event: any, context: DurableContext) {
  const pending = []
  for (const id of event.ids) {
    pending.push(context.step(`load-${id}`, async () => id))
  }
  await Promise.all(pending)
  const one = context.step('one', async () => 1)
  await one
}

async function groupInLoop(event: any, context: DurableContext) {
  for (const id of event.ids) {
    const a = context.step('load-a', async () => id)
    const b = context.step('load-b', async () => id)
    await a
    await b
  }
}

async function groupInTry(event: any, context: DurableContext) {
  try {
    const a = context.step('try-a', async () => 1)
    const b = context.step('try-b', async () => 2)
    await a
    await b
  } catch (error) {
    await context.step('recover', async () => 3)
  }
}

async function helperStart(event: any, context: DurableContext) {
  const a = startA(context)
  const b = context.step('direct-b', async () => 2)
  await a
  await b
}

function startA(context: DurableContext) {
  return context.step('from-helper', async () => 1)
}

async function overlapThroughMember(event: any, context: DurableContext) {
  const a = context.step('a', async () => 1)
  const b = context.step('b', async () => 2)
  await a
  const c = context.step('c', async () => 3)
  await b
  await c
  await context.step('finish', async () => 4)
}

async function noOverlap(event: any, context: DurableContext) {
  const a = context.step('a', async () => 1)
  await a
  const b = context.step('b', async () => 2)
  await b
}

async function workInBetween(event: any, context: DurableContext) {
  const left = context.step('left', async () => 1)
  const right = context.step('right', async () => 2)
  await context.step('first-between', async () => 3)
  await context.step('second-between', async () => 4)
  await left
  await right
  await context.step('finish', async () => 5)
}

async function conditionCutsGroup(event: any, context: DurableContext) {
  const a = context.step('a', async () => 1)
  const b = context.step('b', async () => 2)
  if (event.extra) {
    await context.step('extra', async () => 3)
  }
  const c = context.step('c', async () => 4)
  await a
  await b
  await c
}

// DV-68: a start with nothing between it and its await stays a plain node.
async function startThenAwait(event: any, context: DurableContext) {
  const a = context.step('only', async () => 1)
  await a
  await context.step('after', async () => 2)
}

// DV-68: the work comes after a condition, so it doesn't run with the start.
async function workAfterCondition(event: any, context: DurableContext) {
  const a = context.step('early', async () => 1)
  if (event.extra) {
    await context.step('in-if', async () => 2)
  }
  await context.step('late', async () => 3)
  await a
}

// DV-68: the work before the condition runs with the start; the condition and what follows it stay in the sequence.
async function workBeforeCondition(event: any, context: DurableContext) {
  const a = context.step('early', async () => 1)
  await context.step('before', async () => 2)
  if (event.extra) {
    await context.step('in-if', async () => 3)
  }
  await a
}

export const handler = withDurableExecution(twoChildren)
