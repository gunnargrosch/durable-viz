/**
 * Recording-only handler: The same three invokes run one after another, with Promise.all,
 * in a parallel and with the SDK's context.promise.all and race. Not part of ../examples.
 * Recorded while narrowing down the history bug for concurrent invokes (January 2027).
 */

import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'

// Each invoke gets its own payload, so the history shows which payload each one recorded.
export const handler = withDurableExecution(async (event: { run: string }, context: DurableContext) => {
  // 1. One after another
  await context.invoke('seq-email', 'notify-email', { case: 'sequential', target: 'email', run: event.run })
  await context.invoke('seq-sms', 'notify-sms', { case: 'sequential', target: 'sms', run: event.run })
  await context.invoke('seq-crm', 'notify-crm', { case: 'sequential', target: 'crm', run: event.run })

  // 2. At the same time, in the same context
  await Promise.all([
    context.invoke('all-email', 'notify-email', { case: 'promise-all', target: 'email', run: event.run }),
    context.invoke('all-sms', 'notify-sms', { case: 'promise-all', target: 'sms', run: event.run }),
    context.invoke('all-crm', 'notify-crm', { case: 'promise-all', target: 'crm', run: event.run }),
  ])

  // 3. In a parallel, one invoke per branch
  await context.parallel('par', [
    { name: 'par-email', func: async (ctx) => ctx.invoke('par-email', 'notify-email', { case: 'parallel', target: 'email', run: event.run }) },
    { name: 'par-sms', func: async (ctx) => ctx.invoke('par-sms', 'notify-sms', { case: 'parallel', target: 'sms', run: event.run }) },
    { name: 'par-crm', func: async (ctx) => ctx.invoke('par-crm', 'notify-crm', { case: 'parallel', target: 'crm', run: event.run }) },
  ], { completionConfig: { toleratedFailurePercentage: 100 } })

  // 4. The SDK's own combinators, named
  const ctxEmail = context.invoke('ctx-email', 'notify-email', { case: 'context-all', target: 'email', run: event.run })
  const ctxSms = context.invoke('ctx-sms', 'notify-sms', { case: 'context-all', target: 'sms', run: event.run })
  await context.promise.all('notify-all', [ctxEmail, ctxSms])

  await context.promise.race('fastest-channel', [
    context.invoke('race-email', 'notify-email', { case: 'context-race', target: 'email', run: event.run }),
    context.invoke('race-crm', 'notify-crm', { case: 'context-race', target: 'crm', run: event.run }),
  ])
  return { done: true }
})
