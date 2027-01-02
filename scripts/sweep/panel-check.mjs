// Render recorded runs in the VS Code panel's webview with headless Chromium, press Save PNG, and write both to .sweep/panel
// (<run>.png is the panel, <run>.save.png the saved image with its label).
//   node scripts/sweep/panel-check.mjs [run-name...]   run names are files in packages/runtime/test-fixtures/histories, without .json
//   node scripts/sweep/panel-check.mjs --all           every recorded run
// Exits 1 when a page logs an error. Look at the PNGs yourself: the check cannot tell whether a diagram is right.
// Playwright is not a dependency. Point PLAYWRIGHT_DIR at an installed `playwright` package
// (for example ~/Projects/pitchline/node_modules/playwright) with Chromium installed.
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fail, historiesDir, historyFiles, loadCore, loadRuntime, repo, sourceFor, sweepDir, sweepScripts } from './lib.mjs'

const DEFAULT_RUNS = [
  'ts-order-workflow.approved',
  'ts-try-blocks.fail-second',
  'ts-combinator-failures.member-fails',
  'ts-started-together.step-fails',
  'py-try-blocks.rethrow',
  'java-started-together.step-fails',
  'cs-try-blocks.rethrow',
  'go-combinators.member-fails',
  'rs-started-together.step-fails',
]

const args = process.argv.slice(2)
const all = args.includes('--all')
const names = args.filter((a) => !a.startsWith('--'))
const unknownFlag = args.find((a) => a.startsWith('--') && a !== '--all')
if (unknownFlag) fail(`Unknown option ${unknownFlag}`)
const runs = all ? historyFiles().map((f) => f.replace(/\.json$/, '')) : names.length ? names : DEFAULT_RUNS

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_DIR, join(repo, 'package.json')].filter(Boolean)
  for (const c of candidates) {
    try { return createRequire(c.endsWith('package.json') ? c : join(c, 'package.json'))(c.endsWith('package.json') ? 'playwright' : c) } catch { /* try the next */ }
  }
  fail('Playwright not found. Set PLAYWRIGHT_DIR to an installed playwright package with Chromium, for example:\n  PLAYWRIGHT_DIR=$HOME/Projects/pitchline/node_modules/playwright node scripts/sweep/panel-check.mjs')
}
const { chromium } = loadPlaywright()

const out = join(sweepDir, 'panel')
mkdirSync(out, { recursive: true })

// Bundle the extension with buildWebviewHtml exported. The source is rewritten in memory, so nothing in packages/vscode changes.
const esbuild = createRequire(join(repo, 'packages/cli/package.json'))('esbuild')
const extSource = readFileSync(join(repo, 'packages/vscode/src/extension.ts'), 'utf8')
if (!/^function buildWebviewHtml/m.test(extSource)) fail('packages/vscode/src/extension.ts has no top-level `function buildWebviewHtml`. Update panel-check.mjs.')
const built = await esbuild.build({
  stdin: { contents: extSource.replace(/^function buildWebviewHtml/m, 'export function buildWebviewHtml'), resolveDir: join(repo, 'packages/vscode/src'), sourcefile: 'extension.ts', loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'error',
  alias: { vscode: join(sweepScripts, 'panel/vscode-stub.cjs') },
})
const extFile = join(out, 'extension-under-test.cjs')
writeFileSync(extFile, built.outputFiles[0].text)
const ext = createRequire(import.meta.url)(extFile)

const core = await loadCore()
const rt = await loadRuntime()
const browser = await chromium.launch()
let bad = 0
for (const name of runs) {
  const file = join(historiesDir, `${name}.json`)
  if (!existsSync(file)) { console.log(`${name}: no such recorded run`); bad++; continue }
  const fx = JSON.parse(readFileSync(file, 'utf8'))
  const src = sourceFor(fx)
  if (!src) { console.log(`${name}: no source`); bad++; continue }
  const graph = core.parseFile(src)
  const tree = rt.foldHistory(fx.events, fx.execution)
  const overlay = rt.reconcile(graph, tree)
  const details = rt.overlayDetails(graph, overlay, tree)
  const banner = rt.runBannerHtml(tree, { titleHtml: tree.name ?? name, unmatched: overlay.unmatched.length, actions: '' })
  // The Save PNG label, with the file name on as if durable-viz.imageLabel were "file".
  const label = core.imageLabel(graph, { filePath: src, show: ['file'], runRows: rt.runImageLabelRows(tree, { unmatched: overlay.unmatched.length }) })
  let html = ext.buildWebviewHtml(core.renderMermaid(graph, { direction: 'TD', style: 'card', overlay }), core.renderMermaid(graph, { direction: 'TD' }), graph.name, JSON.stringify({ graph, overlay }), 'TD', graph.otel, core.renderOtelTree(graph), banner, details, graph.telemetry, label)
  // Messages to the extension are kept, so the Save PNG image can be read back.
  html = html.replace('<head>', '<head><script>window.sentMessages = []; window.acquireVsCodeApi = () => ({ postMessage(m) { window.sentMessages.push(m) }, setState() {}, getState() { return undefined } })</script>')
  html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  const htmlFile = join(out, `${name}.html`)
  writeFileSync(htmlFile, html)
  const page = await browser.newPage({ viewport: { width: 1300, height: 1400 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  await page.goto(pathToFileURL(htmlFile).href)
  await page.waitForTimeout(4000)
  await page.screenshot({ path: join(out, `${name}.png`), fullPage: true })
  // Save PNG, as the button does it: the panel posts the image to the extension.
  await page.click('#download-png')
  const saved = await page.waitForFunction(() => window.sentMessages.find((m) => m.type === 'savePng')?.data, null, { timeout: 15000 }).then((h) => h.jsonValue()).catch(() => undefined)
  if (saved) writeFileSync(join(out, `${name}.save.png`), Buffer.from(saved.replace(/^data:image\/png;base64,/, ''), 'base64'))
  else errors.push('Save PNG produced no image')
  await page.close()
  console.log(`${name}: ${errors.length ? 'ERRORS ' + errors.join(' | ').slice(0, 400) : 'ok'}`)
  if (errors.length) bad++
}
await browser.close()
console.log(bad ? `${bad} of ${runs.length} runs had errors` : `${runs.length} runs rendered to .sweep/panel`)
process.exit(bad ? 1 : 0)
