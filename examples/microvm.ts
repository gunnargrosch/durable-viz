import { withDurableExecution } from '@aws/durable-execution-sdk-js'
import { microvm, microvmSession } from '@aws/durable-execution-sdk-js-extensions/compute/microvm'

const imageIdentifier = process.env.MICROVM_IMAGE_ARN!
const executionRoleArn = process.env.MICROVM_ROLE_ARN!

export const handler = withDurableExecution(async (event: { key: string }, context) => {
  // One job in a new MicroVM. The MicroVM is terminated when the job ends.
  const build = await microvm(context, 'build', { key: event.key }, {
    imageIdentifier,
    executionRoleArn,
    timeout: { minutes: 5 },
  })

  // Several jobs share one MicroVM, its files, and its processes.
  const session = await microvmSession(context, 'pipeline', {
    imageIdentifier,
    executionRoleArn,
    timeout: { minutes: 10 },
  }, async (vm, sessionContext) => {
    const written = await vm.invoke(sessionContext, 'write', { key: event.key }, {
      path: '/write',
      timeout: { minutes: 5 },
    })
    await sessionContext.wait('pause', { seconds: 10 })
    return vm.invoke(sessionContext, 'read', written, {
      path: '/read',
      timeout: { minutes: 5 },
    })
  })

  return { build, session }
})
