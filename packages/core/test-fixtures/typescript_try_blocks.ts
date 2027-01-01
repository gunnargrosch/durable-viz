import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// Handwritten cases for DV-38: each try/catch below is one case, in order.
export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  // A catch with work that handles the error and carries on
  try {
    await context.step('charge', async () => 1)
    await context.step('ship', async () => 1)
  } catch (error) {
    await context.step('refund', async () => 1)
  }

  // A catch that does work and then rethrows
  try {
    await context.step('reserve', async () => 1)
  } catch (error) {
    await context.step('release', async () => 1)
    throw error
  }

  // An empty catch that rethrows
  try {
    await context.step('notify', async () => 1)
  } catch (error) {
    throw error
  }

  // An empty catch that swallows the error
  try {
    await context.step('audit', async () => 1)
  } catch (error) {
    context.logger.warn('audit failed')
  }

  // A return at the end of the try block, in a branch
  if (event.quick) {
    try {
      await context.step('quick-path', async () => 1)
      return { done: true }
    } catch (error) {
      await context.step('quick-fallback', async () => 1)
    }
  }

  // finally runs on both paths
  try {
    await context.step('lock', async () => 1)
  } catch (error) {
    await context.step('unlock-early', async () => 1)
  } finally {
    await context.step('cleanup', async () => 1)
  }

  // A catch that continues the loop
  for (const item of event.items) {
    try {
      await context.step('process', async () => item)
    } catch (error) {
      await context.step('skip-item', async () => item)
      continue
    }
    await context.step('record', async () => item)
  }

  // An empty catch that breaks the loop
  for (const page of event.pages) {
    try {
      await context.step('fetch-page', async () => page)
    } catch (error) {
      break
    }
  }

  // A try in a child context
  await context.runInChildContext('inner', async (child) => {
    try {
      await child.step('inner-work', async () => 1)
    } catch (error) {
      await child.step('inner-recover', async () => 1)
    }
  })

  // A try inside a try
  try {
    await context.step('outer-work', async () => 1)
    try {
      await context.step('inner-try', async () => 1)
    } catch (error) {
      await context.step('inner-catch', async () => 1)
    }
  } catch (error) {
    await context.step('outer-catch', async () => 1)
  }

  // A try with no durable work and a catch with work
  let config
  try {
    config = JSON.parse(event.config)
  } catch (error) {
    await context.step('default-config', async () => 1)
  }

  await context.step('finish', async () => config)
})
