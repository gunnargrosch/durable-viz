import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseFile } from '../parser.js'
import type { WorkflowGraph } from '../graph.js'
import { composeImageLabel, imageLabel, imageLabelScript, languageOf, parseImageLabelKinds } from './image-label.js'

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
  it('is undefined when there is nothing to show or offer', () => {
    assert.equal(imageLabel(plain), undefined)
  })

  it('shows the OTel plugin of a handler that registers it', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow-otel.ts'))
    assert.deepEqual(imageLabel(graph)?.rows, [[{ text: 'OTel: invocation', style: 'badge' }]])
  })

  it('shows the Telemetry plugin', () => {
    const graph: WorkflowGraph = { ...plain, telemetry: { source: 'code', exporters: [] } }
    assert.deepEqual(imageLabel(graph)?.rows, [[{ text: 'Telemetry', style: 'badge' }]])
  })

  it('offers the file name and language as parts, without the folders', () => {
    assert.deepEqual(imageLabel(plain, { filePath: '/home/me/secret/project/order_workflow.py' }), {
      rows: [],
      parts: { file: 'order_workflow.py', language: 'Python' },
    })
  })

  it('offers no language for an extension no parser reads', () => {
    assert.deepEqual(imageLabel(plain, { filePath: 'notes.txt' })?.parts, { file: 'notes.txt' })
  })
})

describe('composeImageLabel', () => {
  const otel = { text: 'OTel: env', style: 'badge' as const }
  const runRow = [{ text: 'run-1', style: 'strong' as const }]
  const label = { rows: [[otel], runRow], parts: { file: 'a.go', language: 'Go' } }

  it('draws the fixed rows when no part is chosen', () => {
    assert.deepEqual(composeImageLabel(label, []), [[otel], runRow])
    assert.deepEqual(composeImageLabel(undefined, ['file']), [])
  })

  it('puts the chosen parts in front of the badges, file first', () => {
    assert.deepEqual(composeImageLabel(label, ['language', 'file']), [[{ text: 'a.go', style: 'badge' }, { text: 'Go', style: 'badge' }, otel], runRow])
    assert.deepEqual(composeImageLabel(label, ['language']), [[{ text: 'Go', style: 'badge' }, otel], runRow])
  })

  it('gives the parts a row of their own above a run with no badges', () => {
    assert.deepEqual(composeImageLabel({ rows: [runRow], parts: { file: 'a.go' } }, ['file', 'language']), [[{ text: 'a.go', style: 'badge' }], runRow])
  })

  it('does not change the label it was given', () => {
    const rows = composeImageLabel(label, ['file'])
    assert.notEqual(rows[0], label.rows[0])
    assert.deepEqual(label.rows, [[otel], runRow])
  })
})

describe('imageLabelScript', () => {
  it('is valid JavaScript that defines the size and draw functions', () => {
    const define = new Function('document', 'getComputedStyle', `${imageLabelScript()}; return { imageLabelSize, drawImageLabel, composeImageLabel }`)
    const canvas = { getContext: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }) }
    const fns = define({ createElement: () => canvas }, () => ({})) as {
      imageLabelSize: (rows: unknown[], font: string) => { width: number; height: number }
      composeImageLabel: typeof composeImageLabel
    }
    assert.deepEqual(fns.imageLabelSize([], 'x'), { width: 0, height: 0 })
    const rows = fns.composeImageLabel({ rows: [[{ text: 'OTel: env', style: 'badge' }], [{ text: 'boom', style: 'error' }]], parts: { language: 'Go' } }, ['language'])
    const size = fns.imageLabelSize(rows, 'x')
    // Two pills (text plus padding on both sides) and the gap between them. Two rows and the margin below.
    assert.equal(size.width, (14 + 18) + 10 + (63 + 18))
    assert.equal(size.height, 2 * 24 + 18)
  })
})
