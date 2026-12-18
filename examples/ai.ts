import { withDurableExecution } from '@aws/durable-execution-sdk-js'
import { decider, lambdaTransport, llm } from '@aws/durable-execution-sdk-js-extensions/ai'

// Create the helpers once, when the module loads. The decision model runs as a Lambda function.
const decide = decider({ transport: lambdaTransport({ functionName: 'decider-stub' }) })
const model = llm()

export const handler = withDurableExecution(async (ticket: { body: string }, context) => {
  // Each call is one durable step. A replay returns the checkpointed answer.
  const team = await decide.classify(context, 'Which team?', ['billing', 'returns', 'other'], ticket.body)
  const wantsHuman = await decide.check(context, 'Is the customer asking for a human?', ticket.body, {
    name: 'wants-human',
  })
  if (wantsHuman) return { team, escalate: true }
  const summary = await model.ask(context, 'Summarize in one sentence.', ticket.body)
  return { team, summary }
})
