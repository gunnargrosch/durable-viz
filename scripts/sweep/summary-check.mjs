// Check every recorded run's text summary against its overlay and history. Exits 1 on problems.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { historiesDir, historyFiles, indexNodes, loadCore, loadRuntime, sourceFor } from './lib.mjs'

const core = await loadCore()
const rt = await loadRuntime()
const problems = []
const files = historyFiles()

for (const f of files) {
  const fx = JSON.parse(readFileSync(join(historiesDir, f), 'utf8'))
  const src = sourceFor(fx)
  if (!src) { problems.push(`${f}: no source`); continue }
  const graph = core.parseFile(src)
  const tree = rt.foldHistory(fx.events, fx.execution)
  const overlay = rt.reconcile(graph, tree)
  const text = rt.formatRunText(tree, { overlay, graph })
  const byId = indexNodes(graph)
  const lines = text.split('\n')

  // Not run list: exactly the nodes the overlay marks notRun.
  const notRunLines = text.includes('Not run:') ? lines.slice(lines.indexOf('Not run:') + 1).filter((l) => l.startsWith('  ')) : []
  const notRun = Object.entries(overlay.nodes).filter(([, n]) => n.status === 'notRun').map(([id]) => byId.get(id))
  if (notRun.length !== notRunLines.length) problems.push(`${f}: overlay has ${notRun.length} not run, summary lists ${notRunLines.length}`)
  for (const n of notRun) if (!notRunLines.some((l) => l.includes(` ${n.label}`))) problems.push(`${f}: not-run ${n.label} missing from summary`)

  // A node marked not run must not have a run with the same name in the history.
  const names = new Set()
  const collect = (r) => r.children.forEach((c) => { if (c.name) names.add(c.name); collect(c) })
  collect(tree.root)
  for (const n of notRun) if (names.has(n.label)) problems.push(`${f}: ${n.label} marked not run but the history has an operation named ${n.label}`)

  // Every operation line's status word matches its run status.
  const words = { failed: 'FAILED', timedOut: 'TIMED OUT', callback: 'waiting for callback' }
  const check = (r, depth) => {
    for (const c of r.children) {
      const name = c.name ?? '(unnamed)'
      const line = lines.find((l) => l.startsWith('  '.repeat(depth + 1) + `${c.kind} ${name}`))
      if (!line) problems.push(`${f}: no summary line for ${c.kind} ${name}`)
      else {
        const word = line.match(/\[([^,\]]+)/)?.[1]
        const expect = words[c.status] ?? c.status
        if (word !== expect) problems.push(`${f}: ${name} shows ${word}, history says ${c.status}`)
      }
      if (!['waitForCallback', 'waitForCondition'].includes(c.kind)) check(c, depth + 1)
    }
  }
  check(tree.root, 0)
}

console.log(problems.length ? problems.join('\n') : 'no problems')
console.log(`${files.length} runs checked`)
process.exit(problems.length ? 1 : 0)
