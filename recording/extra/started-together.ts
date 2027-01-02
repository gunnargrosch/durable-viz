/**
 * Recording-only handler: operations started together and awaited one at a time, which
 * none of the examples have. With `fail` set, the started step fails. Not part of ../examples.
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

interface StartedEvent {
  fail?: boolean
}

export const handler = withDurableExecution(async (event: StartedEvent, context: DurableContext) => {
  // A step, a wait and a child context start one after another, before any of them is awaited.
  const charge = context.step('charge-card', async () => {
    if (event.fail) throw new Error('Card declined')
    return { charged: true }
  }, { retryStrategy: () => ({ shouldRetry: false }) })
  const coolDown = context.wait('cool-down', { seconds: 3 })
  const inventory = context.runInChildContext('inventory', async (child) => {
    return await child.step('reserve-items', async () => ({ reserved: 3 }))
  })

  await coolDown
  const reserved = await inventory
  const charged = await charge

  return await context.step('ship', async () => ({ charged, reserved }))
})
