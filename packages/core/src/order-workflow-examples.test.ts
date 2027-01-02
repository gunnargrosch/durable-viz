import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from './parser.js'

const examplesDir = resolve(import.meta.dirname, '../../..', 'examples')

const files = [
  'order-workflow.ts',
  'order_workflow.py',
  'OrderWorkflow.java',
  'OrderWorkflow.cs',
  'order_workflow.go',
  'order_workflow.rs',
]

describe('order-workflow examples (DV-70)', () => {
  for (const fileName of files) {
    describe(fileName, () => {
      const graph = parseFile(resolve(examplesDir, fileName))
      const parallel = graph.nodes.find((n) => n.kind === 'parallel')!

      it('should draw the steps, the parallel, the approval and the guard in order', () => {
        const kinds = graph.nodes.map((n) => `${n.kind}:${n.kind === 'condition' ? '' : n.label}`)
        assert.deepEqual(kinds, [
          'start:Start',
          'step:validate-order',
          'parallel:prepare-order',
          'step:review-results',
          'condition:',
          'waitForCallback:manager-approval',
          'condition:',
          'step:fulfill-order',
          'end:End',
        ])
      })

      it('should invoke InventoryFunction and PaymentFunction from the two named branches', () => {
        assert.deepEqual(
          parallel.branches!.map((branch) => ({ name: branch.name, nodes: branch.nodes.map((n) => [n.kind, n.label, n.target]) })),
          [
            { name: 'check-inventory', nodes: [['invoke', 'check-inventory', 'InventoryFunction']] },
            { name: 'reserve-payment', nodes: [['invoke', 'reserve-payment', 'PaymentFunction']] },
          ],
        )
      })
    })
  }
})

const parallelFiles = [
  'order-parallel.ts',
  'order_parallel.py',
  'OrderParallel.java',
  'OrderParallel.cs',
  'order_parallel.go',
  'order_parallel.rs',
]

describe('order-parallel examples (DV-70)', () => {
  for (const fileName of parallelFiles) {
    describe(fileName, () => {
      const graph = parseFile(resolve(examplesDir, fileName))
      const parallel = graph.nodes.find((n) => n.kind === 'parallel')!

      it('should draw a step, the parallel and a step in order', () => {
        assert.deepEqual(
          graph.nodes.map((n) => `${n.kind}:${n.label}`),
          ['start:Start', 'step:validate-order', 'parallel:run-checks', 'step:confirm-order', 'end:End'],
        )
      })

      it('should invoke the four functions from the four named branches', () => {
        assert.deepEqual(
          parallel.branches!.map((branch) => ({ name: branch.name, nodes: branch.nodes.map((n) => [n.kind, n.label, n.target]) })),
          [
            { name: 'check-inventory', nodes: [['invoke', 'check-inventory', 'InventoryFunction']] },
            { name: 'reserve-payment', nodes: [['invoke', 'reserve-payment', 'PaymentFunction']] },
            { name: 'screen-fraud', nodes: [['invoke', 'screen-fraud', 'FraudFunction']] },
            { name: 'quote-shipping', nodes: [['invoke', 'quote-shipping', 'ShippingFunction']] },
          ],
        )
      })
    })
  }
})

const configFiles = [
  'order-workflow-config.ts',
  'order_workflow_config.py',
  'OrderWorkflowConfig.java',
  'OrderWorkflowConfig.cs',
  'order_workflow_config.go',
  'order_workflow_config.rs',
]

/** The SDKs that lack something the workflow uses (listed with reasons in scripts/sweep/parity.json). */
const noSubType = new Set(['OrderWorkflowConfig.java'])
const noRetryBlock = new Set(['OrderWorkflowConfig.cs'])
const noCombinator = new Set(['order_workflow_config.py'])

describe('order-workflow-config examples (DV-70)', () => {
  for (const fileName of configFiles) {
    describe(fileName, () => {
      const graph = parseFile(resolve(examplesDir, fileName))
      const byLabel = (label: string) => graph.nodes.find((n) => n.label === label)!

      it('should draw the operations in order', () => {
        const kinds = graph.nodes.map((n) => n.kind)
        const labels = graph.nodes.map((n) => n.label)
        assert.deepEqual(kinds.filter((kind) => kind !== 'step' && kind !== 'invoke'), [
          'start',
          'map',
          'runInChildContext',
          'waitForCondition',
          'createCallback',
          ...(noRetryBlock.has(fileName) ? [] : ['withRetry']),
          ...(noCombinator.has(fileName) ? [] : ['promiseAll']),
          'end',
        ])
        const combinator = graph.nodes.find((n) => n.kind === 'promiseAll')
        assert.deepEqual(labels.filter((label) => label !== combinator?.label), [
          'Start',
          'validate-order',
          'reserve-items',
          'start-fulfillment',
          'settlement',
          'await-shipment',
          'manager-approval',
          'notify-manager',
          ...(noRetryBlock.has(fileName) ? ['charge-payment'] : ['retry-payment']),
          ...(noCombinator.has(fileName) ? ['pack-order', 'create-label'] : []),
          'send-confirmation',
          'End',
        ])
      })

      it('should set the step semantics and subtype on validate-order', () => {
        assert.equal(byLabel('validate-order').stepSemantics, 'AtMostOncePerRetry')
        assert.equal(byLabel('validate-order').subType, noSubType.has(fileName) ? undefined : 'OrderValidation')
      })

      it('should set nesting, completion and concurrency on the map, with one branch for each item', () => {
        const map = byLabel('reserve-items')
        assert.equal(map.nestingType, 'FLAT')
        assert.equal(map.completionConfig, 'toleratedFailures:2')
        assert.equal(map.maxConcurrency, 4)
        assert.deepEqual(map.branches!.map((branch) => [branch.name, branch.nodes.map((n) => n.label)]), [['reserve-item', ['reserve-item']]])
      })

      it('should invoke the tenant function as a tenant', () => {
        assert.equal(byLabel('start-fulfillment').target, 'tenant-fulfillment')
        assert.equal(byLabel('start-fulfillment').tenantId, 'tenant-abc-123')
      })

      it('should draw the child context as flat, with its step', () => {
        const child = byLabel('settlement')
        assert.equal(child.nestingType, 'FLAT')
        assert.equal(child.subType, noSubType.has(fileName) ? undefined : 'Settlement')
        assert.deepEqual(child.children!.map((n) => n.label), ['close-ledger'])
      })

      if (!noRetryBlock.has(fileName)) {
        it('should draw the retry block with its strategy and its step', () => {
          const retry = byLabel('retry-payment')
          assert.ok(retry.retryStrategy, 'the retry block has a strategy')
          assert.deepEqual(retry.children!.map((n) => n.label), ['charge-payment'])
        })
      }

      if (!noCombinator.has(fileName)) {
        it('should wait on pack-order and create-label together', () => {
          const combinator = graph.nodes.find((n) => n.kind === 'promiseAll')!
          assert.deepEqual(
            combinator.branches!.map((branch) => branch.nodes.map((n) => [n.kind, n.label])),
            [[['step', 'pack-order']], [['invoke', 'create-label']]],
          )
        })
      }
    })
  }
})

const otelFiles = ['order-workflow-otel.ts', 'order_workflow_otel.py', 'OrderWorkflowOtel.java']

describe('order-workflow-otel examples (DV-70)', () => {
  for (const fileName of otelFiles) {
    describe(fileName, () => {
      const graph = parseFile(resolve(examplesDir, fileName))

      it('should draw validate-order, the manager-approval callback and fulfill-order in order', () => {
        assert.deepEqual(
          graph.nodes.map((n) => `${n.kind}:${n.label}`),
          [
            'start:Start',
            'step:validate-order',
            'waitForCallback:manager-approval',
            'step:fulfill-order',
            'end:End',
          ],
        )
      })

      it('should read the plugin in invocation mode with the OrderWorkflow span name', () => {
        assert.equal(graph.otel?.mode, 'invocation')
        assert.equal(graph.otel?.workflowSpanName, 'OrderWorkflow')
        assert.equal(graph.otel?.source, 'code')
        assert.equal(graph.otel?.modes, undefined)
        assert.equal(graph.otel?.environmentVariable, undefined)
      })
    })
  }
})
