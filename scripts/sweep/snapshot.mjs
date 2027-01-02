// Parse every handler with the local build and compare the result with the committed snapshots.
//   node scripts/sweep/snapshot.mjs [name...]           list every difference, exit 1 when there is one
//   node scripts/sweep/snapshot.mjs --update [name...]  rewrite the snapshots
// A snapshot holds only what durable-viz draws (node kinds and labels, edges, error messages), never source code.
// For a repo without a license, condition and loop labels (code text) are replaced by their line.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanError, describeGraph, fail, findHandlers, flattenNodes, git, handlerRoots, loadCore, multisetMinus, relPath, snapshotsDir } from './lib.mjs'

const args = process.argv.slice(2)
const update = args.includes('--update')
const names = args.filter((a) => !a.startsWith('--'))
const unknownFlag = args.find((a) => a.startsWith('--') && a !== '--update')
if (unknownFlag) fail(`Unknown option ${unknownFlag}`)

const core = await loadCore()
const allRoots = handlerRoots()
for (const n of names) if (!allRoots.some((r) => r.name === n)) fail(`No source named ${n}. Known: ${allRoots.map((r) => r.name).join(', ')}`)
const roots = allRoots.filter((r) => names.length === 0 || names.includes(r.name))

const missing = roots.filter((r) => !r.present)
if (missing.length) fail(`Missing: ${missing.map((r) => r.name).join(', ')}. Run: node scripts/sweep/clone.mjs`)

function parse(file, codeFree) {
  try {
    const { nodes, edges } = describeGraph(core.parseFile(file), { codeFree })
    return { nodes, edges }
  } catch (e) {
    return { error: cleanError(String(e?.message ?? e).split('\n')[0], file) }
  }
}

function take(root) {
  const handlers = {}
  for (const file of findHandlers(root.dir)) handlers[relPath(root.dir, file)] = parse(file, root.license === 'none')
  return { source: root.name, ...(root.commit && { commit: root.commit }), handlers }
}

/** Lines describing how one handler's entry differs, or [] when it is the same. */
function diffEntry(before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  const out = []
  if (before.error && after.error) return [`    error "${before.error}" -> "${after.error}"`]
  if (before.error) return [`    error "${before.error}" -> parsed (${after.edges.length} edges)`]
  if (after.error) return [`    parsed (${before.edges.length} edges) -> error "${after.error}"`]
  const nb = flattenNodes(before.nodes), na = flattenNodes(after.nodes)
  const nodesGone = multisetMinus(nb, na), nodesNew = multisetMinus(na, nb)
  if (nodesGone.length || nodesNew.length) out.push('    nodes:', ...nodesGone.map((l) => `      - ${l.trim()}`), ...nodesNew.map((l) => `      + ${l.trim()}`))
  else if (nb.join('\n') !== na.join('\n')) out.push('    nodes: same, in a different order or nesting')
  const edgesGone = multisetMinus(before.edges, after.edges), edgesNew = multisetMinus(after.edges, before.edges)
  if (edgesGone.length || edgesNew.length) out.push('    edges:', ...edgesGone.map((l) => `      - ${l}`), ...edgesNew.map((l) => `      + ${l}`))
  return out
}

mkdirSync(snapshotsDir, { recursive: true })
let differences = 0
let handlerCount = 0
for (const root of roots) {
  const snap = take(root)
  handlerCount += Object.keys(snap.handlers).length
  const file = join(snapshotsDir, `${root.name}.json`)
  if (update) {
    writeFileSync(file, JSON.stringify(snap, null, 1) + '\n')
    console.log(`${root.name}: ${Object.keys(snap.handlers).length} handlers`)
    continue
  }
  if (!existsSync(file)) { console.log(`${root.name}: no snapshot (run with --update)`); differences++; continue }
  const old = JSON.parse(readFileSync(file, 'utf8'))
  const lines = []
  let count = 0
  const paths = [...new Set([...Object.keys(old.handlers), ...Object.keys(snap.handlers)])].sort()
  for (const p of paths) {
    if (!(p in old.handlers)) { lines.push(`  new handler ${p}`); count++; continue }
    if (!(p in snap.handlers)) { lines.push(`  handler gone ${p}`); count++; continue }
    const d = diffEntry(old.handlers[p], snap.handlers[p])
    if (d.length) { lines.push(`  changed ${p}`, ...d); count++ }
  }
  let note = ''
  if (root.commit && old.commit !== root.commit) note = ` (snapshot taken at ${old.commit?.slice(0, 10)}, source pinned at ${root.commit.slice(0, 10)})`
  try {
    const actual = root.commit ? await git(['rev-parse', 'HEAD'], root.dir) : undefined
    if (actual && actual !== root.commit) note += ` (clone is at ${actual.slice(0, 10)}, not the pinned commit: run clone.mjs)`
  } catch { /* not a git clone */ }
  console.log(count ? `${root.name}: ${count} of ${paths.length} handlers differ${note}` : `${root.name}: ${paths.length} handlers, no differences${note}`)
  for (const l of lines) console.log(l)
  differences += count
}

if (update) {
  if (names.length === 0) {
    const known = new Set(allRoots.map((r) => `${r.name}.json`))
    for (const f of readdirSync(snapshotsDir)) if (f.endsWith('.json') && !known.has(f)) { rmSync(join(snapshotsDir, f)); console.log(`removed stale snapshot ${f}`) }
  }
  console.log(`${handlerCount} handlers written to scripts/sweep/snapshots`)
} else {
  if (names.length === 0) {
    const known = new Set(allRoots.map((r) => `${r.name}.json`))
    for (const f of readdirSync(snapshotsDir)) if (f.endsWith('.json') && !known.has(f)) { console.log(`stale snapshot ${f}: its source is not in sources.json`); differences++ }
  }
  console.log(differences ? `${differences} differences in ${handlerCount} handlers. If they are intended, review them and run: node scripts/sweep/snapshot.mjs --update` : `${handlerCount} handlers match their snapshots`)
  process.exit(differences ? 1 : 0)
}
