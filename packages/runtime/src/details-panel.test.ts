import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { detailsJson, detailsPanelCss, detailsPanelHtml, detailsPanelScript } from './details-panel.js'

describe('details panel', () => {
  it('should produce a script that parses', () => {
    assert.doesNotThrow(() => new Function(detailsPanelScript()))
  })

  it('should take its actions from the page through durableVizHost', () => {
    const script = detailsPanelScript()
    assert.match(script, /window\.durableVizHost \|\| \{\}/)
    assert.match(script, /host\.goToLine/)
    assert.match(script, /host\.loadPayloads/)
    assert.doesNotMatch(script, /vscode/)
  })

  it('should keep the markup ids the script uses', () => {
    const html = detailsPanelHtml()
    for (const id of ['details', 'details-kind', 'details-name', 'details-close', 'details-body']) {
      assert.match(html, new RegExp(`id="${id}"`))
    }
    assert.match(detailsPanelCss(), /\.details \{/)
  })

  it('should escape < in the embedded details', () => {
    assert.equal(detailsJson({ label: '</script><b>' }), '{"label":"\\u003c/script>\\u003cb>"}')
  })
})

/** Just enough DOM for the panel script: Elements with children, text and handlers. */
class FakeElement {
  children: FakeElement[] = []
  textContent = ''
  className = ''
  hidden = true
  scrollTop = 0
  id = ''
  dataset: Record<string, string> = {}
  onclick: (() => void) | undefined
  parentElement: FakeElement | undefined
  constructor(readonly tagName: string) {}
  get childNodes() { return this.children }
  get childElementCount() { return this.children.length }
  appendChild(child: FakeElement) { child.parentElement = this; this.children.push(child); return child }
  replaceChildren() { this.children = [] }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this) }
  addEventListener() {}
  querySelector(): FakeElement | null { return null }
  querySelectorAll(): FakeElement[] { return [] }
  all(): FakeElement[] { return this.children.flatMap((child) => [child, ...child.all()]) }
  text(): string { return [this.textContent, ...this.children.map((child) => child.text())].join(' ') }
}

interface PanelApi {
  show(nodeId: string): void
  update(details: unknown): void
}

function loadPanel(details: unknown, host: Record<string, unknown> = {}, timed: FakeElement[] = []) {
  const elements = new Map<string, FakeElement>()
  for (const id of ['details', 'details-kind', 'details-name', 'details-close', 'details-body']) elements.set(id, new FakeElement('div'))
  const runDetailsEl = new FakeElement('script')
  runDetailsEl.textContent = JSON.stringify(details)
  elements.set('run-details', runDetailsEl)
  const body = elements.get('details-body')!
  const document = {
    getElementById: (id: string) => elements.get(id) ?? body.all().find((element) => element.id === id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    // Only used for [data-time], so return the timed elements outside the panel.
    querySelectorAll: () => timed,
  }
  const window: { durableVizHost?: unknown; durableVizDetails?: PanelApi; addEventListener(): void } = { addEventListener() {}, durableVizHost: host }
  // The script expects Node for instanceof checks on field values.
  new Function('window', 'document', 'Node', detailsPanelScript())(window, document, FakeElement)
  return { panel: window.durableVizDetails!, detailsEl: elements.get('details')!, body }
}

const step = (status: string, attempts: number) => ({
  nodeId: 'charge', label: 'charge', kind: 'step', status,
  operations: [{ id: 'op1', name: 'charge', kind: 'step', status, attempts: Array.from({ length: attempts }, (_, index) => ({ attempt: index + 1, status: 'failed' })) }],
})

describe('details panel dates', () => {
  // A local time, so the expected text is the same in every time zone.
  const local = new Date(2026, 11, 8, 13, 7, 4).toISOString()
  const execution = {
    __execution: {
      nodeId: '__execution', label: 'run', kind: 'execution', status: 'SUCCEEDED', operations: [],
      execution: { executionArn: 'arn', status: 'SUCCEEDED', startedAt: local, invocations: 1 },
    },
  }

  it('should show dates as YYYY-MM-DD HH:mm:ss in local time with the iso format', () => {
    const { panel, body } = loadPanel(execution, { dateFormat: 'iso' })
    panel.show('__execution')
    assert.match(body.text(), /2026-12-08 13:07:04/)
  })

  it('should use the locale format by default', () => {
    const { panel, body } = loadPanel(execution)
    panel.show('__execution')
    assert.ok(body.text().includes(new Date(local).toLocaleString()))
  })

  it('should format data-time elements outside the panel with their prefix', () => {
    const banner = new FakeElement('span')
    banner.dataset = { time: local, timePrefix: ', deployed ' }
    loadPanel({}, { dateFormat: 'iso' }, [banner])
    assert.equal(banner.textContent, ', deployed 2026-12-08 13:07:04')
  })
})

describe('details panel live updates', () => {
  it('should show an open node again when its details change', () => {
    const { panel, body } = loadPanel({ charge: step('retrying', 1) })
    panel.show('charge')
    assert.match(body.text(), /Retrying/)
    body.scrollTop = 40
    panel.update({ charge: step('succeeded', 2) })
    assert.match(body.text(), /Succeeded/)
    assert.doesNotMatch(body.text(), /Retrying/)
    assert.equal(body.scrollTop, 40)
  })

  it('should leave an open node alone when its details did not change', () => {
    const { panel, body } = loadPanel({ charge: step('retrying', 1) })
    panel.show('charge')
    const shown = body.children[0]
    panel.update({ charge: step('retrying', 1), other: step('running', 0) })
    assert.equal(body.children[0], shown)
  })

  it('should close when the open node is gone, and use new details for the next click', () => {
    const { panel, detailsEl, body } = loadPanel({ charge: step('retrying', 1) })
    panel.show('charge')
    panel.update({ refund: { ...step('failed', 1), nodeId: 'refund', label: 'refund' } })
    assert.equal(detailsEl.hidden, true)
    panel.show('refund')
    assert.equal(detailsEl.hidden, false)
    assert.match(body.text(), /Failed/)
  })
})
