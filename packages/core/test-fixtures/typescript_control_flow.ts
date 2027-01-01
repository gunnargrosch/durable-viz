import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  // Ternary: the step runs only when there is no id
  const id = event.id ? event.id : await context.step('generate-id', async () => 'new')

  // Checks inside a step and its retry strategy stay out of the flow
  await context.step('validate', async () => {
    if (!event.ok) throw new Error('invalid')
    return 1
  }, {
    retryStrategy: (error: Error, attempt: number) => {
      if (attempt > 3) return { shouldRetry: false }
      return { shouldRetry: true }
    },
  })

  // continue after a guard skips the rest of the body
  for (const item of event.items) {
    if (item.skip) continue
    await context.step('enrich', async () => item)
    await context.step('notify', async () => item)
  }

  // A guard that does work, then continues
  for (const item of event.more) {
    if (!item.valid) {
      await context.step('log-skip', async () => item)
      continue
    }
    await context.step('store', async () => item)
  }

  // Unnamed function-array parallel
  await context.parallel([
    async (ctx: DurableContext) => ctx.step('left', async () => 1),
    async (ctx: DurableContext) => ctx.step('right', async () => 2),
  ])

  // try/catch: the return ends the run, a closure only the catch calls runs there
  const undo: { name: string; fn: () => Promise<void> }[] = []
  try {
    await context.step('reserve', async () => 1)
    undo.push({
      name: 'release',
      fn: async () => {
        await context.step('compensate-release', async () => 1)
      },
    })
    await context.step('charge', async () => 1)
    return { ok: true }
  } catch (error) {
    for (const entry of undo) {
      await entry.fn()
    }
    return { ok: false }
  }
})
