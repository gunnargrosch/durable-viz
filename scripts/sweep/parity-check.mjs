// Check that each example workflow draws the same graph in every language it's written in.
//   node scripts/sweep/parity-check.mjs [--only <workflow>[,<workflow>]] [--full]
//
// The workflows and their files are in parity.json. Each file is compared with the workflow's
// reference file, twice: as the JSON graph and as the Mermaid text rendered from it. Before the
// comparison, only these are normalized:
//   - node IDs, renumbered in the order the nodes appear (each parser numbers its own)
//   - source lines and the file name
//   - text copied from the code, which differs by language: condition text, loop headers, caught
//     error type names, retry strategies and the OTel registration call
//   - timeouts, which are dropped: they're code text that only the TypeScript and Go parsers keep,
//     for code generation in those languages, and nothing draws them
//   - the order of a node's fields
// Everything else must be equal. A difference an SDK can't avoid is listed in parity.json as an
// exception for that file, with the reason and the exact differing lines it allows.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fail, loadCore, repo, sweepScripts } from './lib.mjs'

const args = process.argv.slice(2)
const full = args.includes('--full')
const onlyAt = args.indexOf('--only')
const only = onlyAt === -1 ? null : (args[onlyAt + 1] ?? '').split(',').filter(Boolean)

const { workflows } = JSON.parse(readFileSync(join(sweepScripts, 'parity.json'), 'utf8'))
if (only) for (const name of only) if (!workflows.some((w) => w.name === name)) fail(`Unknown workflow ${name}`)
const core = await loadCore()

/** Fields holding text copied from the code. Their value is replaced by a placeholder. */
const CODE_TEXT = ['condition', 'loopHeader', 'retryStrategy']
const DROPPED = ['sourceLine', 'timeout']
/** Fields shown first, in this order. The rest follow sorted by name. */
const FIRST = ['id', 'kind', 'label']
const fieldOrder = (a, b) => {
  const ia = FIRST.indexOf(a), ib = FIRST.indexOf(b)
  if (ia !== -1 || ib !== -1) return (ia === -1 ? FIRST.length : ia) - (ib === -1 ? FIRST.length : ib)
  return a.localeCompare(b)
}

function normalize(graph) {
  const ids = new Map()
  const number = (nodes) => nodes.forEach((n) => {
    ids.set(n.id, `n${ids.size + 1}`)
    number(n.children ?? [])
    ;(n.branches ?? []).forEach((b) => number(b.nodes))
  })
  number(graph.nodes)
  const id = (old) => ids.get(old) ?? old
  const node = (n) => {
    const out = {}
    for (const [k, v] of Object.entries(n).sort(([a], [b]) => fieldOrder(a, b))) {
      if (v === undefined || DROPPED.includes(k)) continue
      if (k === 'id') out.id = id(v)
      else if (CODE_TEXT.includes(k)) out[k] = '<code>'
      else if (k === 'label' && (n.kind === 'condition' || n.kind === 'loop')) out.label = '<code>'
      else if (k === 'children') out.children = v.map(node)
      else if (k === 'branches') out.branches = v.map((b) => ({ ...b, nodes: b.nodes.map(node) }))
      else if (k === 'catches') out.catches = v.map(({ sourceLine, ...c }) => ({ ...c, label: '<code>' }))
      else out[k] = v
    }
    return out
  }
  // An edge out of a try group is labelled with the caught error type, which is code text too.
  const catchLabels = new Map()
  const collect = (nodes) => nodes.forEach((n) => {
    if (n.catches) catchLabels.set(n.id, new Set(n.catches.map((c) => c.label)))
    collect(n.children ?? [])
    ;(n.branches ?? []).forEach((b) => collect(b.nodes))
  })
  collect(graph.nodes)
  const edgeLabel = (e) => (e.label !== undefined && catchLabels.get(e.from)?.has(e.label) ? '<code>' : e.label)
  const result = {
    nodes: graph.nodes.map(node),
    edges: graph.edges.map((e) => {
      const label = edgeLabel(e)
      return { ...e, from: id(e.from), to: id(e.to), ...(label === undefined ? {} : { label }) }
    })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  }
  if (graph.otel) {
    const { sourceLine, registration, ...otel } = graph.otel
    result.otel = registration === undefined ? otel : { ...otel, registration: '<code>' }
  }
  if (graph.telemetry) {
    const { sourceLine, ...telemetry } = graph.telemetry
    result.telemetry = telemetry
  }
  return result
}

/** Lines only in a ("- ") or only in b ("+ "), from a longest common subsequence. */
function diffLines(a, b) {
  const m = a.length, n = b.length
  const lcs = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out = []
  let i = 0, j = 0
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) { i++; j++ }
    else if (j < n && (i === m || lcs[i][j + 1] >= lcs[i + 1][j])) out.push(`+ ${b[j++].trim()}`)
    else out.push(`- ${a[i++].trim()}`)
  }
  return out
}

function views(file) {
  const graph = normalize(core.parseFile(join(repo, 'examples', file)))
  return {
    // Trailing commas are dropped so that a line added at the end of an object is the only difference.
    json: JSON.stringify(graph, null, 2).split('\n').map((line) => line.replace(/,$/, '')),
    mermaid: core.renderMermaid(graph).split('\n'),
  }
}

let problems = 0
let compared = 0
for (const workflow of workflows) {
  if (only && !only.includes(workflow.name)) continue
  const missing = workflow.files.filter((f) => !existsSync(join(repo, 'examples', f)))
  for (const f of missing) { console.log(`${workflow.name}: examples/${f} is missing`); problems++ }
  if (missing.includes(workflow.reference)) continue
  const reference = views(workflow.reference)
  for (const file of workflow.files) {
    if (file === workflow.reference || missing.includes(file)) continue
    compared++
    const exception = (workflow.exceptions ?? []).find((e) => e.file === file)
    const theirs = views(file)
    for (const view of ['json', 'mermaid']) {
      const diff = diffLines(reference[view], theirs[view])
      const allowed = [...(exception?.[view] ?? [])]
      const unexpected = diff.filter((line) => {
        const at = allowed.indexOf(line)
        if (at === -1) return true
        allowed.splice(at, 1)
        return false
      })
      if (unexpected.length) {
        problems++
        console.log(`\n${workflow.name}: ${file} differs from ${workflow.reference} (${view})`)
        for (const line of full ? unexpected : unexpected.slice(0, 20)) console.log(`  ${line}`)
        if (!full && unexpected.length > 20) console.log(`  ... ${unexpected.length - 20} more (--full)`)
      }
      if (allowed.length) {
        problems++
        console.log(`\n${workflow.name}: the exception for ${file} (${view}) allows lines that no longer differ:`)
        for (const line of allowed) console.log(`  ${line}`)
      }
    }
  }
}
console.log(problems ? `\n${problems} parity problems in ${compared} comparisons.` : `Parity clean: ${compared} files match their workflow's reference.`)
process.exit(problems ? 1 : 0)
