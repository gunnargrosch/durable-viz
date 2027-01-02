import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'
import type { WorkflowGraph } from '../graph.js'
import { imageLabel, imageLabelScript, languageOf, parseImageLabelKinds } from './image-label.js'

const examplesDir = resolve(import.meta.dirname, '../../../../examples')
const plain: WorkflowGraph = { name: 'h', nodes: [], edges: [] }

describe('languageOf', () => {
  it('names the language of each parser by extension', () => {
    assert.equal(languageOf('a/order-workflow.ts'), 'TypeScript')
    assert.equal(languageOf('handler.mjs'), 'JavaScript')
    assert.equal(languageOf('order_workflow.py'), 'Python')
    assert.equal(languageOf('OrderWorkflow.java'), 'Java')
    assert.equal(languageOf('OrderWorkflow.CS'), 'C#')
    assert.equal(languageOf('main.go'), 'Go')
    assert.equal(languageOf('main.rs'), 'Rust')
    assert.equal(languageOf('notes.txt'), undefined)
  })
})

describe('parseImageLabelKinds', () => {
  it('reads file, language and both, once each', () => {
    assert.deepEqual(parseImageLabelKinds('file'), ['file'])
    assert.deepEqual(parseImageLabelKinds('language, file,file'), ['language', 'file'])
  })
  it('rejects an unknown part and an empty list', () => {
    assert.throws(() => parseImageLabelKinds('path'), /--label takes file and language, not path/)
    assert.throws(() => parseImageLabelKinds(' , '), /--label needs file, language or both/)
  })
})

describe('imageLabel', () => {
  it('is undefined when there is nothing to show', () => {
    assert.equal(imageLabel(plain), undefined)
    assert.equal(imageLabel(plain, { show: ['file'] }), undefined)
  })

  it('shows the OTel plugin of a handler that registers it', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow-otel.ts'))
    assert.deepEqual(imageLabel(graph), { rows: [[{ text: 'OTel: invocation', style: 'badge' }]] })
  })

  it('shows the Telemetry plugin', () => {
    const graph: WorkflowGraph = { ...plain, telemetry: { source: 'code', exporters: [] } }
    assert.deepEqual(imageLabel(graph)?.rows, [[{ text: 'Telemetry', style: 'badge' }]])
  })

  it('puts the file name and language first, without the folders', () => {
    const label = imageLabel(plain, { filePath: '/home/me/secret/project/order_workflow.py', show: ['language', 'file'] })
    assert.deepEqual(label?.rows, [[{ text: 'order_workflow.py', style: 'badge' }, { text: 'Python', style: 'badge' }]])
  })

  it('leaves out the file and language unless asked for', () => {
    assert.equal(imageLabel(plain, { filePath: 'order_workflow.py' }), undefined)
  })

  it('adds the run rows under the badges', () => {
    const run = [[{ text: 'run-1', style: 'strong' as const }]]
    assert.deepEqual(imageLabel(plain, { filePath: 'a.go', show: ['language'], runRows: run })?.rows, [[{ text: 'Go', style: 'badge' }], ...run])
  })
})

describe('imageLabelScript', () => {
  it('is valid JavaScript that defines the size and draw functions', () => {
    const define = new Function('document', 'getComputedStyle', `${imageLabelScript()}; return { imageLabelSize, drawImageLabel }`)
    const canvas = { getContext: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }) }
    const fns = define({ createElement: () => canvas }, () => ({})) as { imageLabelSize: (label: unknown, font: string) => { width: number; height: number } }
    assert.deepEqual(fns.imageLabelSize(null, 'x'), { width: 0, height: 0 })
    const size = fns.imageLabelSize({ rows: [[{ text: 'OTel: env', style: 'badge' }, { text: 'Go', style: 'badge' }], [{ text: 'boom', style: 'error' }]] }, 'x')
    // Two pills (text plus padding on both sides) and the gap between them. Two rows and the margin below.
    assert.equal(size.width, (63 + 18) + 10 + (14 + 18))
    assert.equal(size.height, 2 * 24 + 18)
  })
})
