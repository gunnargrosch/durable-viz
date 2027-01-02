/**
 * The examples that get deployed and recorded, and the inputs each one runs with.
 */

export type Runtime = 'typescript' | 'python' | 'java' | 'csharp' | 'go' | 'rust'

export interface RecordingCase {
  /** Short name, used in the fixture file name. */
  name: string
  input: unknown
  /**
   * How to answer callbacks the run waits on. "approve" and "reject" send a
   * success with { approved: true | false }, and "fail" sends a failure.
   * "none" answers nothing, for callbacks that something else completes, such as
   * the AgentCore worker. Defaults to "approve".
   */
  callbacks?: 'approve' | 'reject' | 'fail' | 'none'
  /** Result to send instead of { approved }, for handlers that expect another shape. */
  callbackResult?: unknown
}

export interface Example {
  /** File name in ../examples, or in ./extra when `extra` is set. */
  file: string
  /** A recording-only handler from ./extra instead of an example. */
  extra?: boolean
  runtime: Runtime
  /** CloudFormation logical id. */
  resource: string
  /** Handler string for runtimes that need one (Java, C# class libraries). */
  handler?: string
  /**
   * The experimental extensions packages. Those examples are built and deployed apart from the
   * rest, as the "extensions" group, because their packages are alpha releases (and for Python,
   * not on PyPI yet).
   */
  extensions?: {
    /** Needs the AgentCore runtime from `agentcore.ts`, and its ARN in AGENT_RUNTIME_ARN. */
    agentcore?: boolean
    /**
     * Needs the MicroVM image and role from `microvm.ts`, and their ARNs in MICROVM_IMAGE_ARN and
     * MICROVM_ROLE_ARN. These examples have their own template (template-microvm.yaml) and stack.
     */
    microvm?: boolean
    /** Calls a model on Amazon Bedrock. */
    bedrock?: boolean
    /** Calls the stub decision model in stubs/decider.mjs. */
    decider?: boolean
  }
  cases: RecordingCase[]
}

/** Functions the examples invoke. Each one is deployed from stubs/. */
export const STUB_FUNCTIONS = [
  'InventoryFunction',
  'PaymentFunction',
  'FraudFunction',
  'ShippingFunction',
  'fulfillment-service',
  'any-fulfillment',
  'async-fulfillment',
  'notify-async-fn',
]

/** The stub decision model that the AI examples call through lambda_transport and lambdaTransport. */
export const DECIDER_STUB = 'decider-stub'

/** Stubs with tenant isolation. A tenant-isolated function only accepts invokes with a tenant id. */
export const TENANT_STUB_FUNCTIONS = ['tenant-fulfillment', 'notify-fn']

const order = { orderId: 'ord-1001', items: ['book', 'lamp'], total: 120 }
const batch = {
  orders: [
    { id: 'ord-1', total: 80 },
    { id: 'ord-2', total: 12500 },
    { id: 'ord-3', total: 40 },
  ],
}

export const EXAMPLES: Example[] = [
  {
    file: 'order-workflow.ts',
    runtime: 'typescript',
    resource: 'TsOrderWorkflow',
    cases: [
      { name: 'standard', input: order },
      { name: 'approved', input: { ...order, total: 7200 } },
      { name: 'rejected', input: { ...order, total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'order-parallel.ts',
    runtime: 'typescript',
    resource: 'TsOrderParallel',
    cases: [{ name: 'standard', input: order }],
  },
  {
    file: 'order-batch-loop.ts',
    runtime: 'typescript',
    resource: 'TsOrderBatchLoop',
    cases: [{ name: 'standard', input: batch }],
  },
  {
    file: 'order-workflow-config.ts',
    runtime: 'typescript',
    resource: 'TsOrderWorkflowConfig',
    cases: [
      { name: 'standard', input: order },
      { name: 'callback-failed', input: order, callbacks: 'fail' },
    ],
  },
  {
    file: 'order_workflow_otel.ts',
    runtime: 'typescript',
    resource: 'TsOrderWorkflowOtel',
    cases: [{ name: 'standard', input: { orderId: 'ord-1001' } }],
  },
  {
    file: 'step-retries.ts',
    extra: true,
    runtime: 'typescript',
    resource: 'TsStepRetries',
    cases: [
      { name: 'retried', input: {} },
      { name: 'failed', input: { failAtEnd: true } },
    ],
  },
  {
    file: 'combinator-failures.ts',
    extra: true,
    runtime: 'typescript',
    resource: 'TsCombinatorFailures',
    cases: [{ name: 'member-fails', input: {} }],
  },
  {
    file: 'combinators.go',
    extra: true,
    runtime: 'go',
    resource: 'GoCombinators',
    cases: [{ name: 'member-fails', input: {} }],
  },
  {
    file: 'combinators.rs',
    extra: true,
    runtime: 'rust',
    resource: 'RsCombinators',
    cases: [{ name: 'member-fails', input: {} }],
  },
  {
    file: 'CombinatorFailures.java',
    extra: true,
    runtime: 'java',
    resource: 'JavaCombinatorFailures',
    handler: 'com.example.orders.CombinatorFailures',
    cases: [{ name: 'member-fails', input: {} }],
  },
  {
    file: 'Combinators.cs',
    extra: true,
    runtime: 'csharp',
    resource: 'CsCombinators',
    cases: [{ name: 'member-fails', input: {} }],
  },
  {
    file: 'try-blocks.ts',
    runtime: 'typescript',
    resource: 'TsTryBlocks',
    cases: [
      { name: 'fail-second', input: { mode: 'fail-second' } },
      { name: 'ok', input: { mode: 'ok' } },
      { name: 'rethrow', input: { mode: 'rethrow' } },
    ],
  },
  {
    file: 'try_blocks.py',
    runtime: 'python',
    resource: 'PyTryBlocks',
    cases: [
      { name: 'fail-second', input: { mode: 'fail-second' } },
      { name: 'ok', input: { mode: 'ok' } },
      { name: 'rethrow', input: { mode: 'rethrow' } },
    ],
  },
  {
    file: 'TryBlocks.java',
    runtime: 'java',
    resource: 'JavaTryBlocks',
    handler: 'com.example.orders.TryBlocks',
    cases: [
      { name: 'fail-second', input: { mode: 'fail-second' } },
      { name: 'ok', input: { mode: 'ok' } },
      { name: 'rethrow', input: { mode: 'rethrow' } },
    ],
  },
  {
    // DV-18: where the .NET SDK throws a failed operation's error on replay.
    file: 'DotnetReplay.cs',
    extra: true,
    runtime: 'csharp',
    resource: 'CsDotnetReplay',
    cases: [
      { name: 'invoke-outside', input: { mode: 'invoke-outside' } },
      { name: 'invoke-inside', input: { mode: 'invoke-inside' } },
      { name: 'step-outside', input: { mode: 'step-outside' } },
    ],
  },
  {
    file: 'TryBlocks.cs',
    runtime: 'csharp',
    resource: 'CsTryBlocks',
    cases: [
      { name: 'fail-second', input: { mode: 'fail-second' } },
      { name: 'ok', input: { mode: 'ok' } },
      { name: 'rethrow', input: { mode: 'rethrow' } },
    ],
  },
  {
    file: 'started-together.ts',
    runtime: 'typescript',
    resource: 'TsStartedTogether',
    cases: [
      { name: 'standard', input: {} },
      { name: 'step-fails', input: { fail: true } },
    ],
  },
  {
    file: 'StartedTogether.java',
    runtime: 'java',
    resource: 'JavaStartedTogether',
    handler: 'com.example.orders.StartedTogether',
    cases: [
      { name: 'standard', input: {} },
      { name: 'step-fails', input: { fail: true } },
    ],
  },
  {
    file: 'started_together.go',
    runtime: 'go',
    resource: 'GoStartedTogether',
    cases: [
      { name: 'standard', input: {} },
      { name: 'step-fails', input: { fail: true } },
    ],
  },
  {
    file: 'StartedTogether.cs',
    runtime: 'csharp',
    resource: 'CsStartedTogether',
    cases: [
      { name: 'standard', input: {} },
      { name: 'step-fails', input: { fail: true } },
    ],
  },
  {
    file: 'started_together.rs',
    runtime: 'rust',
    resource: 'RsStartedTogether',
    cases: [
      { name: 'standard', input: {} },
      { name: 'step-fails', input: { fail: true } },
    ],
  },
  {
    file: 'order_parallel.py',
    runtime: 'python',
    resource: 'PyOrderParallel',
    cases: [{ name: 'standard', input: order }],
  },
  {
    file: 'order_batch_loop.py',
    runtime: 'python',
    resource: 'PyOrderBatchLoop',
    cases: [{ name: 'standard', input: batch }],
  },
  {
    file: 'order_workflow.py',
    runtime: 'python',
    resource: 'PyOrderWorkflow',
    cases: [
      { name: 'standard', input: order },
      { name: 'approved', input: { ...order, total: 7200 } },
      { name: 'rejected', input: { ...order, total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'order_processor.py',
    runtime: 'python',
    resource: 'PyOrderProcessor',
    cases: [
      { name: 'standard', input: { order_id: 'ord-1001', amount: 120, email: 'buyer@example.com' } },
      { name: 'approved', input: { order_id: 'ord-1002', amount: 15000, email: 'buyer@example.com' } },
    ],
  },
  {
    file: 'order_processor_otel.py',
    runtime: 'python',
    resource: 'PyOrderProcessorOtel',
    cases: [{ name: 'standard', input: { order_id: 'ord-1001' } }],
  },
  {
    file: 'order_workflow_config.py',
    runtime: 'python',
    resource: 'PyOrderWorkflowConfig',
    cases: [
      { name: 'standard', input: order },
      { name: 'callback-failed', input: order, callbacks: 'fail' },
    ],
  },
  {
    file: 'order_workflow.go',
    runtime: 'go',
    resource: 'GoOrderWorkflow',
    cases: [
      { name: 'standard', input: order },
      { name: 'approved', input: { ...order, total: 7200 } },
      { name: 'rejected', input: { ...order, total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'order_parallel.go',
    runtime: 'go',
    resource: 'GoOrderParallel',
    cases: [{ name: 'standard', input: order }],
  },
  {
    file: 'order_batch_loop.go',
    runtime: 'go',
    resource: 'GoOrderBatchLoop',
    cases: [{ name: 'standard', input: batch }],
  },
  {
    file: 'order_parallel_mixed.go',
    runtime: 'go',
    resource: 'GoOrderParallelMixed',
    cases: [{ name: 'standard', input: { orderId: 'ord-1001' } }],
  },
  {
    file: 'order_workflow_config.go',
    runtime: 'go',
    resource: 'GoOrderWorkflowConfig',
    cases: [
      { name: 'standard', input: order },
      { name: 'callback-failed', input: order, callbacks: 'fail' },
    ],
  },
  {
    file: 'OrderWorkflow.cs',
    runtime: 'csharp',
    resource: 'CsOrderWorkflow',
    handler: 'OrderWorkflow::OrderWorkflow.Function::Handler',
    cases: [
      { name: 'standard', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 120 } },
      { name: 'approved', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 7200 } },
      { name: 'rejected', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'OrderProcessor.cs',
    runtime: 'csharp',
    resource: 'CsOrderProcessor',
    handler: 'OrderProcessor::OrderProcessor.Function::Handler',
    cases: [
      { name: 'standard', input: { OrderId: 'ord-1001', Items: ['book'], Total: 120 } },
      { name: 'rejected', input: { OrderId: 'ord-1002', Items: ['tv'], Total: 15000 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'OrderParallel.cs',
    runtime: 'csharp',
    resource: 'CsOrderParallel',
    handler: 'OrderParallel::OrderParallel.Function::Handler',
    cases: [{ name: 'standard', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 120 } }],
  },
  {
    file: 'OrderWorkflowConfig.cs',
    runtime: 'csharp',
    resource: 'CsOrderWorkflowConfig',
    handler: 'OrderWorkflowConfig::OrderWorkflowConfig.Function::Handler',
    cases: [
      { name: 'standard', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 120 } },
      { name: 'callback-failed', input: { OrderId: 'ord-1001', Items: ['book', 'lamp'], Total: 120 }, callbacks: 'fail' },
    ],
  },
  {
    file: 'OrderBatchLoop.cs',
    runtime: 'csharp',
    resource: 'CsOrderBatchLoop',
    handler: 'OrderBatchLoop::OrderBatch.Function::Handler',
    cases: [{ name: 'standard', input: { Orders: [{ Id: 'ord-1', Total: 80 }, { Id: 'ord-2', Total: 12500 }, { Id: 'ord-3', Total: 40 }] } }],
  },
  {
    file: 'OrderWorkflow.java',
    runtime: 'java',
    resource: 'JavaOrderWorkflow',
    handler: 'com.example.orders.OrderWorkflow',
    cases: [
      { name: 'standard', input: order },
      { name: 'approved', input: { ...order, total: 7200 } },
      { name: 'rejected', input: { ...order, total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'OrderProcessor.java',
    runtime: 'java',
    resource: 'JavaOrderProcessor',
    handler: 'com.example.orders.OrderProcessor',
    cases: [
      { name: 'standard', input: { id: 'ord-1001', total: 120 } },
      { name: 'approved', input: { id: 'ord-1002', total: 15000 } },
    ],
  },
  {
    file: 'OrderParallel.java',
    runtime: 'java',
    resource: 'JavaOrderParallel',
    handler: 'com.example.orders.OrderParallel',
    cases: [{ name: 'standard', input: order }],
  },
  {
    file: 'OrderBatchLoop.java',
    runtime: 'java',
    resource: 'JavaOrderBatchLoop',
    handler: 'com.example.orders.OrderBatchLoop',
    cases: [{ name: 'standard', input: batch }],
  },
  {
    file: 'OrderWorkflowConfig.java',
    runtime: 'java',
    resource: 'JavaOrderWorkflowConfig',
    handler: 'com.example.orders.OrderWorkflowConfig',
    cases: [
      { name: 'standard', input: order },
      { name: 'callback-failed', input: order, callbacks: 'fail' },
    ],
  },
  {
    file: 'OrderProcessorOtel.java',
    runtime: 'java',
    resource: 'JavaOrderProcessorOtel',
    handler: 'com.example.orders.OrderProcessorOtel',
    cases: [{ name: 'standard', input: { id: 'ord-1001' } }],
  },
  {
    file: 'order_workflow.rs',
    runtime: 'rust',
    resource: 'RsOrderWorkflow',
    cases: [
      { name: 'standard', input: order },
      { name: 'approved', input: { ...order, total: 7200 } },
      { name: 'rejected', input: { ...order, total: 7200 }, callbacks: 'reject' },
    ],
  },
  {
    file: 'order_parallel.rs',
    runtime: 'rust',
    resource: 'RsOrderParallel',
    cases: [{ name: 'standard', input: order }],
  },
  {
    file: 'order_batch_loop.rs',
    runtime: 'rust',
    resource: 'RsOrderBatchLoop',
    cases: [{ name: 'standard', input: batch }],
  },
  {
    file: 'order_parallel_mixed.rs',
    runtime: 'rust',
    resource: 'RsOrderParallelMixed',
    cases: [{ name: 'standard', input: { orderId: 'ord-1001' } }],
  },
  {
    file: 'order_workflow_config.rs',
    runtime: 'rust',
    resource: 'RsOrderWorkflowConfig',
    cases: [
      { name: 'standard', input: order },
      { name: 'callback-failed', input: order, callbacks: 'fail' },
    ],
  },
  {
    file: 'ai.ts',
    runtime: 'typescript',
    resource: 'TsAi',
    extensions: { bedrock: true, decider: true },
    cases: [
      { name: 'standard', input: { body: 'I would like a refund for my lamp.' } },
      { name: 'human', input: { body: 'Please let me talk to a human about my refund.' } },
    ],
  },
  {
    file: 'ai.py',
    runtime: 'python',
    resource: 'PyAi',
    extensions: { bedrock: true, decider: true },
    cases: [
      { name: 'standard', input: { body: 'I would like a refund for my lamp.' } },
      { name: 'human', input: { body: 'Please let me talk to a human about my refund.' } },
    ],
  },
  {
    file: 'agentcore.ts',
    runtime: 'typescript',
    resource: 'TsAgentcore',
    extensions: { agentcore: true },
    cases: [{ name: 'standard', input: { pr: 7, repo: 'org/app' }, callbacks: 'none' }],
  },
  {
    file: 'agentcore.py',
    runtime: 'python',
    resource: 'PyAgentcore',
    extensions: { agentcore: true },
    cases: [{ name: 'standard', input: { pr: 7, repo: 'org/app' }, callbacks: 'none' }],
  },
  {
    file: 'microvm.ts',
    runtime: 'typescript',
    resource: 'TsMicrovm',
    extensions: { microvm: true },
    cases: [{ name: 'standard', input: { key: 'build-42' }, callbacks: 'none' }],
  },
  {
    file: 'microvm.py',
    runtime: 'python',
    resource: 'PyMicrovm',
    extensions: { microvm: true },
    cases: [{ name: 'standard', input: { key: 'build-42' }, callbacks: 'none' }],
  },
]

/** Path of the handler source, relative to the repo root. */
export function sourcePath(example: Example): string {
  return example.extra ? `recording/extra/${example.file}` : `examples/${example.file}`
}

/** Deployed function name for an example, for example dviz-ts-order-workflow. */
export function functionName(example: Example): string {
  const prefix = { typescript: 'ts', python: 'py', java: 'java', csharp: 'cs', go: 'go', rust: 'rs' }[example.runtime]
  const base = example.file
    .replace(/\.[a-z]+$/, '')
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[_.]/g, '-')
    .toLowerCase()
  return `dviz-${prefix}-${base}`
}
