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
