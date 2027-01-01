import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: { id: string }, context: DurableContext) => {
  // Members started outside, combined inside try/catch
  const charge = context.step('charge', async () => 1)
  const notify = context.step('notify', async () => 2)
  try {
    await context.promise.all('both', [charge, notify])
  } catch {
    await context.step('compensate', async () => 0)
  }

  // Members started outside, combined inside an if
  const reserve = context.step('reserve', async () => 1)
  const hold = context.step('hold', async () => 2)
  if (event.id) {
    await context.promise.race('reserve-or-hold', [reserve, hold])
  }
  await context.step('after-if', async () => 0)

  // A shadowed variable: the inner declaration wins
  const shadowed = context.step('outer-shadowed', async () => 1)
  if (event.id) {
    const shadowed = context.step('inner-shadowed', async () => 2)
    await context.promise.any('shadow-any', [shadowed])
  }

  // Started in a loop, combined after it: stays unresolved
  for (const id of [1, 2]) {
    const looped = context.step('looped', async () => id)
  }
  await context.promise.all('after-loop', [looped])

  // One outer member and one inline
  const outer = context.step('mixed-outer', async () => 1)
  try {
    await context.promise.allSettled('mixed', [outer, context.step('mixed-inline', async () => 2)])
  } catch {
    await context.step('mixed-recover', async () => 0)
  }
})
