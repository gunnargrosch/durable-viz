/**
 * The agent that runs the jobs of the AgentCore examples (agentcore.ts and
 * agentcore.py). AgentCore Runtime starts it, and it answers each job through a
 * durable callback. It answers from the job input, so one worker serves both
 * examples:
 *   { pr }     -> the review of agentcore, a pull request check
 *   { repo }   -> the "build" job of agentcore_session
 *   { build }  -> the "test" job of agentcore_session
 */

import { startAgentcoreWorker } from '@aws/durable-execution-sdk-js-compute-worker/agentcore'

void startAgentcoreWorker<Record<string, unknown>, Record<string, unknown>>({
  handler: async (input, context) => {
    context.logger.info('job', { keys: Object.keys(input) })
    if ('pr' in input) return { approved: true, comments: [] }
    if ('repo' in input) return { image: `${String(input.repo)}:latest` }
    if ('build' in input) return { passed: true, tests: 12 }
    throw new Error('Unknown job')
  },
})
