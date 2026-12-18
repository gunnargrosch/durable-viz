import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js'
import * as ai from '@aws/durable-execution-sdk-js-extensions/ai'
import { decider as makeDecider, llm } from '@aws/durable-execution-sdk-js-extensions/ai'
import * as ac from '@aws/durable-execution-sdk-js-extensions/compute/agentcore'
import { agentcore as runAgent, agentcoreSession } from '@aws/durable-execution-sdk-js-extensions/compute/agentcore'

const d1 = ai.decider()
const d2 = makeDecider({ threshold: 0.7 })
const model = llm()
const typed: ReturnType<typeof ai.llm> = ai.llm()

class Triage {
  private model = llm()
  async run(ctx: DurableContext, body: string) {
    return this.model.ask(ctx, 'class-method', body)
  }
}

async function helper(ctx: DurableContext, body: string) {
  return d1.check(ctx, 'helper-check', body)
}

async function pipeline(session: any, ctx: DurableContext) {
  await session.invoke(ctx, 'job-in-named', {}, { timeout: { minutes: 1 } })
  return model.ask(ctx, 'in-session', 'x', { name: 'session-ask' })
}

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  const a = await d1.classify(context, 'q', ['x', 'y'], event.body, { name: 'classify-named' })
  const [b, c] = await Promise.all([
    d2.check(context, 'p1', event.body),
    model.ask(context, 'p2', event.body),
  ])
  const e = await typed.ask(context, 'typed', event.body)
  const f = await ac.agentcore(context, 'ns-agentcore', {}, { agentRuntimeArn: 'a', timeout: { hours: 1 } })
  const g = await runAgent(context, 'alias-agentcore', {}, { agentRuntimeArn: 'a', timeout: { hours: 1 } })
  await helper(context, event.body)
  await agentcoreSession(context, 'named-handler', { agentRuntimeArn: 'a' }, pipeline)
  await context.map('each', event.items, async (ctx, item) => model.ask(ctx, 'map-ask', item))
  await context.parallel('par', [
    async (ctx) => d1.check(ctx, 'par-1', event),
    async (ctx) => model.ask(ctx, 'par-2', event),
  ])
  await context.runInChildContext('child', async (ctx) => d1.check(ctx, 'child-check', event))
  for (const item of event.items) {
    await model.ask(context, 'loop-ask', item)
  }
  try {
    await model.ask(context, 'try-ask', event)
  } catch (err) {
    return { failed: true }
  }
  return {}
})
