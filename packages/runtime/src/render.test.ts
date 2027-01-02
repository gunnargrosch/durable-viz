import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { renderMermaid } from '@durable-viz/core'
import { checkSourceDrift } from './drift.js'
import { foldHistory } from './fold.js'
import { formatRunText, plainDateTime, runBannerHtml, runImageLabelRows, runTreeToGraph, timeHtml } from './render.js'
import type { ExecutionSummary, HistoryEvent, RunTree } from './types.js'

const historiesDir = resolve(import.meta.dirname, '..', 'test-fixtures', 'histories')

function tree(file: string): RunTree {
  const fixture = JSON.parse(readFileSync(resolve(historiesDir, file), 'utf-8')) as { execution: ExecutionSummary; events: HistoryEvent[] }
  return foldHistory(fixture.events, fixture.execution)
}

describe('runTreeToGraph', () => {
  it('should draw parallel branches and mark every operation with its status', () => {
    const { graph, overlay } = runTreeToGraph(tree('ts-order-parallel.standard.json'))
    const parallel = graph.nodes.find((node) => node.kind === 'parallel')
    assert.ok(parallel)
    assert.deepEqual(parallel.branches?.map((branch) => branch.name), ['check-inventory', 'reserve-payment', 'screen-fraud', 'quote-shipping'])
    assert.equal(parallel.branches?.[0].nodes[0].kind, 'invoke')
    assert.ok(Object.values(overlay.nodes).every((node) => node.status === 'succeeded'))
    assert.equal(graph.nodes.at(-1)?.kind, 'end')
  })

  it('should render as card Mermaid with run classes', () => {
    const { graph, overlay } = runTreeToGraph(tree('ts-step-retries.failed.json'))
    const mermaid = renderMermaid(graph, { style: 'card', overlay })
    assert.match(mermaid, /dv-run-failed/)
    assert.match(mermaid, /2 attempts/)
  })
})

describe('formatRunText', () => {
  it('should list operations with status, attempts and the error', () => {
    const text = formatRunText(tree('ts-step-retries.failed.json'))
    assert.match(text, /: FAILED, version \d+/)
    assert.match(text, /step broken-call {2}\[FAILED, 2 attempts/)
    assert.match(text, /Error: .*This call always fails/)
  })
})

describe('runBannerHtml', () => {
  it('should escape names and show drift and unmatched notes', () => {
    const run = tree('ts-order-workflow.standard.json')
    run.name = '<script>'
    const html = runBannerHtml(run, { drift: { changed: true, message: 'handler.ts changed.' }, unmatched: 2 })
    assert.ok(!html.includes('<script>'))
    assert.match(html, /&lt;script&gt;/)
    assert.match(html, /handler.ts changed\./)
    assert.match(html, /2 operations in this run are not in the source/)
  })
})

describe('checkSourceDrift', () => {
  const deployed = { version: '4', lastModified: '2026-12-01T12:00:00.000+0000' }

  it('should report a file outside git that was modified after the deploy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'durable-viz-drift-'))
    try {
      const file = join(dir, 'handler.ts')
      writeFileSync(file, 'export {}')
      utimesSync(file, new Date('2026-12-02T00:00:00Z'), new Date('2026-12-02T00:00:00Z'))
      assert.deepEqual(checkSourceDrift(file, deployed), { changed: true, message: 'handler.ts was modified after version 4 was deployed.' })
      utimesSync(file, new Date('2026-11-30T00:00:00Z'), new Date('2026-11-30T00:00:00Z'))
      assert.deepEqual(checkSourceDrift(file, deployed), { changed: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('should report uncommitted changes and later commits in git', () => {
    const dir = mkdtempSync(join(tmpdir(), 'durable-viz-drift-git-'))
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: dir,
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: '2026-12-03T00:00:00Z', GIT_AUTHOR_DATE: '2026-12-03T00:00:00Z' },
    })
    try {
      const file = join(dir, 'handler.ts')
      git('init', '-q')
      writeFileSync(file, 'export {}')
      git('add', 'handler.ts')
      git('commit', '-q', '-m', 'add handler')
      assert.equal(checkSourceDrift(file, deployed).message, 'handler.ts was committed after version 4 was deployed.')
      assert.equal(checkSourceDrift(file, { version: '5', lastModified: '2026-12-04T00:00:00.000+0000' }).changed, false)
      writeFileSync(file, 'export const changed = true')
      assert.equal(checkSourceDrift(file, { version: '5', lastModified: '2026-12-04T00:00:00.000+0000' }).message, 'handler.ts has uncommitted changes, so it may not match version 5.')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('should say nothing without a deploy time', () => {
    assert.deepEqual(checkSourceDrift('/nowhere/handler.ts', { version: '1' }), { changed: false })
    assert.deepEqual(checkSourceDrift('/nowhere/handler.ts', undefined), { changed: false })
  })
})

describe('banner dates', () => {
  it('should mark the deploy time for the page script, with a UTC fallback', () => {
    const tree = foldHistory([{ EventId: 1, EventType: 'ExecutionStarted', Id: 'e' }], { Status: 'RUNNING', Version: '2' })
    const html = runBannerHtml(tree, { deployed: { version: '2', lastModified: '2026-12-08T10:45:58.000+0000' } })
    assert.match(html, /version 2<span data-time="2026-12-08T10:45:58.000\+0000" data-time-prefix=", deployed ">, deployed 2026-12-08 10:45:58 UTC<\/span>/)
  })

  it('should escape the prefix and keep text it cannot parse', () => {
    assert.equal(timeHtml('soon', '<b> '), '<span data-time="soon" data-time-prefix="&lt;b&gt; ">&lt;b&gt; soon</span>')
    assert.equal(plainDateTime('2026-12-08T13:27:24Z'), '2026-12-08 13:27:24 UTC')
  })
})

describe('runImageLabelRows', () => {
  it('describes the run as the banner does, without times', () => {
    const run = tree('ts-order-workflow.standard.json')
    const [summary, ...rest] = runImageLabelRows(run)
    assert.deepEqual(summary[0], { text: run.name, style: 'strong' })
    assert.deepEqual(summary[1], { text: 'SUCCEEDED', style: 'status', status: 'SUCCEEDED' })
    assert.ok(summary.some((item) => /^\d+ invocations?$/.test(item.text)))
    assert.deepEqual(rest, [])
  })

  it('adds the error, cut to one line, and the notes that the source may not match', () => {
    const run = tree('ts-order-workflow.standard.json')
    run.error = { message: `Card declined\n  at charge (handler.ts:12)\n${'x'.repeat(300)}` }
    const rows = runImageLabelRows(run, { drift: { changed: true, message: 'handler.ts changed.' }, unmatched: 1 })
    const error = rows[1][0]
    assert.equal(error.style, 'error')
    assert.ok(error.text.startsWith('Card declined at charge (handler.ts:12)'))
    assert.equal(error.text.length, 160)
    assert.ok(error.text.endsWith('...'))
    assert.deepEqual(rows[2], [{ text: 'handler.ts changed.', style: 'warning' }])
    assert.deepEqual(rows[3], [{ text: '1 operation in this run is not in the source. It is shown under "Not in source".', style: 'warning' }])
  })
})
