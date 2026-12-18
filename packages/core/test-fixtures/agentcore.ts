import { withDurableExecution } from '@aws/durable-execution-sdk-js'
import { agentcore, agentcoreSession } from '@aws/durable-execution-sdk-js-extensions/compute/agentcore'

const agentRuntimeArn = process.env.AGENT_RUNTIME_ARN!

export const handler = withDurableExecution(async (event: { pr: number; repo: string }, context) => {
  // One job in a new AgentCore Runtime session. The session is stopped when the job ends.
  const review = await agentcore<{ approved: boolean }>(context, 'review', { pr: event.pr }, {
    agentRuntimeArn,
    qualifier: 'DEFAULT',
    timeout: { hours: 1 },
    heartbeatTimeout: { minutes: 5 },
  })

  // Several jobs share one runtime session, its memory, and its files.
  const session = await agentcoreSession(
    context,
    'pipeline',
    { agentRuntimeArn, qualifier: 'DEFAULT' },
    async (agent, sessionContext) => {
      const build = await agent.invoke(sessionContext, 'build', { repo: event.repo }, {
        timeout: { minutes: 15 },
        heartbeatTimeout: { seconds: 30 },
      })
      await sessionContext.wait('pause', { minutes: 5 })
      return agent.invoke(sessionContext, 'test', { build }, {
        timeout: { minutes: 10 },
        heartbeatTimeout: { seconds: 30 },
      })
    },
  )

  return { review, session }
})
