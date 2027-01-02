// Check five live runs of the blog sample app against its handlers, without AWS. Exits 1 on problems.
// The runs are in live/runs (execution and history as the Lambda API returned them, account id replaced
// with 123456789012). The handlers are in live/handlers. See live/README.md.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { indexNodes, loadCore, loadRuntime, sweepScripts } from './lib.mjs'

const core = await loadCore()
const rt = await loadRuntime()
const live = join(sweepScripts, 'live')
const cases = [
  ['order-1001', 'order-workflow.ts'],
  ['order-1002', 'order-workflow.ts'],
  ['order-1003', 'order-workflow.ts'],
  ['order-2001-1798840791', 'order-workflow-v11.ts'],
  ['notify-1001', 'notify-customer.ts'],
]
const ACTIVE = ['running', 'retrying', 'waiting', 'callback']
let bad = 0

for (const [name, handler] of cases) {
  const ex = JSON.parse(readFileSync(join(live, 'runs', `${name}.execution.json`), 'utf8'))
  const h = JSON.parse(readFileSync(join(live, 'runs', `${name}.history.json`), 'utf8'))
  const graph = core.parseFile(join(live, 'handlers', handler))
  const tree = rt.foldHistory(h.Events, ex)
  const o = rt.reconcile(graph, tree)
  const byId = indexNodes(graph)
  const taken = new Set(o.takenEdges)
  const problems = []
  const finished = !['RUNNING', 'PAUSING', 'PAUSED'].includes(o.executionStatus)
  for (const e of graph.edges) {
    const from = byId.get(e.from), to = byId.get(e.to)
    const key = `${e.from}->${e.to}`
    if (taken.has(key) && from && !['start', 'end', 'condition', 'loop'].includes(from.kind) && ['condition', 'loop', 'end'].includes(to?.kind) && ACTIVE.includes(o.nodes[e.from]?.status)) problems.push(`taken edge out of unfinished ${from.label} into ${to.label}`)
    if (taken.has(key) && o.nodes[e.to]?.status === 'notRun') problems.push(`taken edge into not-run ${to.label}`)
  }
  for (const n of byId.values()) {
    if (n.kind !== 'condition' || !finished) continue
    const out = graph.edges.filter((e) => e.from === n.id && taken.has(`${e.from}->${e.to}`))
    const reached = graph.edges.some((e) => e.to === n.id && taken.has(`${e.from}->${e.to}`))
    if (reached && out.length !== 1) problems.push(`condition "${n.label}" has ${out.length} taken edges`)
    if (!reached && out.length) problems.push(`unreached "${n.label}" has taken edges`)
  }
  if (o.unmatched.length) problems.push(`unmatched: ${o.unmatched.map((u) => u.name).join(', ')}`)
  const status = Object.entries(o.nodes).map(([id, n]) => `${byId.get(id).label}=${n.status}${n.batchFailures ? ` (${core.formatBatchFailures(n.batchFailures)})` : ''}`).join(', ')
  console.log(`${name} [${o.executionStatus}]: ${problems.length ? 'PROBLEMS ' + problems.join('; ') : 'ok'}\n   ${status}`)
  if (problems.length) bad++
}

console.log(bad ? `${bad} of ${cases.length} runs have problems` : `${cases.length} runs checked, no problems`)
process.exit(bad ? 1 : 0)
