import { withDurableExecution } from '@aws/durable-execution-sdk-js'
import { llm } from '@aws/durable-execution-sdk-js-extensions/ai'

const model = llm()
const cache = { check: (key: string) => key }

export const handler = withDurableExecution(async (event: { key: string; body: string }, context) => {
  // Not durable: the first argument is not the context.
  cache.check(event.key)
  await model.ask(event, 'Not the context')
  await model.ask(context, 'Summarize', event.body)
  return {}
})
