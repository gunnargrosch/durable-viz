import { withDurableExecution, StepSemantics, type DurableContext } from '@aws/durable-execution-sdk-js'

export const handler = withDurableExecution(async (event: unknown, context: DurableContext) => {
  await context.step('most-old', async () => 1, { semantics: StepSemantics.AtMostOncePerRetry })
  await context.step('most-new', async () => 1, { semantics: StepSemantics.AtMostOnce })
  await context.step('async', async () => 1, { semantics: StepSemantics.AtLeastOnceAsync })
  await context.step('least', async () => 1, { semantics: StepSemantics.AtLeastOnce })
})
