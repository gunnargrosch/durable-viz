// Check every recorded run's overlay against its own history. Exits 1 on problems.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { historiesDir, historyFiles, indexNodes, loadCore, loadRuntime, sourceFor } from './lib.mjs'

const core = await loadCore()
const rt = await loadRuntime()
const problems = []
const files = historyFiles()
const ACTIVE = ['running', 'retrying', 'waiting', 'callback']
const CONTAINERS = ['runInChildContext', 'withRetry', 'promiseAll', 'promiseAny', 'promiseRace', 'promiseAllSettled']

for (const f of files) {
  const fx = JSON.parse(readFileSync(join(historiesDir, f), 'utf8'))
  const src = sourceFor(fx)
  if (!src) { problems.push(`${f}: no source`); continue }
  const graph = core.parseFile(src)
  const tree = rt.foldHistory(fx.events, fx.execution)
  const o = rt.reconcile(graph, tree)
  const finished = !['RUNNING', 'PAUSING', 'PAUSED'].includes(o.executionStatus)
  const byId = indexNodes(graph)
  const taken = new Set(o.takenEdges)
  const into = (id) => graph.edges.some((e) => e.to === id && taken.has(`${e.from}->${e.to}`))

  for (const e of graph.edges) {
    const key = `${e.from}->${e.to}`
    const from = byId.get(e.from), to = byId.get(e.to)
    if (taken.has(key) && from && !['start', 'end', 'condition', 'loop'].includes(from.kind) && ['condition', 'loop', 'end'].includes(to?.kind) && ACTIVE.includes(o.nodes[e.from]?.status)) {
      problems.push(`${f}: taken edge out of unfinished ${from.label} into ${to.label}`)
    }
    // A taken edge must not lead into an operation marked not run.
    if (taken.has(key) && o.nodes[e.to]?.status === 'notRun') problems.push(`${f}: taken edge into not-run ${to.label} (${key})`)
  }

  for (const n of byId.values()) {
    if (n.kind !== 'condition' || !finished) continue
    const out = graph.edges.filter((e) => e.from === n.id)
    const t = out.filter((e) => taken.has(`${e.from}->${e.to}`))
    const reached = into(n.id)
    const loopBack = out.some((e) => e.style === 'back') || [...byId.values()].some((x) => x.kind === 'loop')
    if (reached && t.length === 0) problems.push(`${f}: reached condition "${n.label}" has no taken edge`)
    if (t.length > 1 && !loopBack) problems.push(`${f}: condition "${n.label}" has ${t.length} taken edges: ${t.map((e) => e.label).join(', ')}`)
    if (!reached && t.length > 0) problems.push(`${f}: unreached condition "${n.label}" has a taken edge`)
  }

  // Every run operation is matched or listed as unmatched.
  const runOps = []
  const collect = (r) => r.children.forEach((c) => { if (!['branch', 'iteration'].includes(c.kind)) runOps.push(c); collect(c) })
  collect(tree.root)
  const matched = new Set(Object.values(o.nodes).flatMap((x) => x.runIds))
  const unmatched = new Set(o.unmatched.map((u) => u.id))
  for (const r of runOps) {
    if (matched.has(r.id) || unmatched.has(r.id)) continue
    const parent = runOps.find((p) => p.children.includes(r))
    if (parent && ['waitForCallback', 'waitForCondition'].includes(parent.kind)) continue
    const selectBranch = parent && parent.kind === 'context' && r.kind === 'context' && [...byId.values()].some((n) => core.COMBINATOR_KINDS.has(n.kind) && (n.branches ?? []).some((b) => b.name === r.name) && o.nodes[n.id]?.runIds?.includes(parent.id))
    if (selectBranch) continue
    // A Rust retry block runs each attempt in an attempt-<n> child context. Its operations are the
    // block's, and the attempt itself isn't another run of the block (DV-80).
    const retryAttempt = parent && r.kind === 'context' && /^attempt-\d+$/.test(r.name ?? '') && [...byId.values()].some((n) => n.kind === 'withRetry' && o.nodes[n.id]?.runIds?.includes(parent.id))
    if (retryAttempt) continue
    if (parent && (parent.kind === 'microvm' || parent.kind === 'agentcore' || /\.(session|launch|callback|request|stop|terminate)$/.test(r.name ?? ''))) continue
    problems.push(`${f}: run operation ${r.kind} "${r.name}" neither matched nor listed as unmatched`)
  }

  // A node marked with a run status must have a run, unless it is a derived container.
  for (const [id, n] of Object.entries(o.nodes)) {
    if (n.status !== 'notRun' && n.runIds.length === 0 && !CONTAINERS.includes(byId.get(id)?.kind)) problems.push(`${f}: ${byId.get(id)?.label} has status ${n.status} without a run`)
  }
}

console.log(problems.length ? problems.join('\n') : 'no problems')
console.log(`${files.length} runs checked`)
process.exit(problems.length ? 1 : 0)
