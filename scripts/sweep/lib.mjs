// Shared helpers for the sweep scripts.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const sweepScripts = join(repo, 'scripts/sweep')
export const sweepDir = join(repo, '.sweep')
export const sourcesDir = join(sweepDir, 'sources')
export const snapshotsDir = join(sweepScripts, 'snapshots')
export const localBin = join(repo, 'packages/cli/dist/bin.cjs')
export const historiesDir = join(repo, 'packages/runtime/test-fixtures/histories')

export function loadSources() {
  return JSON.parse(readFileSync(join(sweepScripts, 'sources.json'), 'utf8')).sources
}

export function fail(message) {
  console.error(message)
  process.exit(1)
}

async function loadDist(pkg) {
  const file = join(repo, 'packages', pkg, 'dist/index.js')
  if (!existsSync(file)) fail(`packages/${pkg}/dist/index.js is missing. Build first: pnpm build`)
  return import(pathToFileURL(file).href)
}
export const loadCore = () => loadDist('core')
export const loadRuntime = () => loadDist('runtime')

/** Every node of a graph by id, including the nodes inside branches and children. */
export function indexNodes(graph) {
  const byId = new Map()
  const walk = (nodes) => nodes.forEach((n) => {
    byId.set(n.id, n)
    walk(n.children ?? [])
    ;(n.branches ?? []).forEach((b) => walk(b.nodes))
  })
  walk(graph.nodes)
  return byId
}

/** The handler a recorded history was taken from. */
export function sourceFor(fixture) {
  return [resolve(repo, 'recording/extra', fixture.example), resolve(repo, 'examples', fixture.example), resolve(repo, 'packages/core/test-fixtures', fixture.example)].find(existsSync)
}

export function historyFiles() {
  return readdirSync(historiesDir).filter((f) => f.endsWith('.json')).sort()
}

const EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.py', '.java', '.cs', '.rs', '.go'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'bin', 'obj', 'build', 'cdk.out', '.aws-sam'])
const MARKER = /withDurableExecution|@durable_execution|extends DurableHandler|DurableFunction\.WrapAsync|\[DurableExecution\]|durable::run|durable\.(Start|Wrap)\(|IDurableContext|DurableContext/
const MAX_SIZE = 400000

/** Every file under dir that looks like a durable function handler, sorted. */
export function findHandlers(dir) {
  const files = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (SKIP_DIRS.has(name)) continue
      const p = join(d, name)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) walk(p)
      else if (EXTENSIONS.has(extname(p)) && st.size < MAX_SIZE && MARKER.test(readFileSync(p, 'utf8'))) files.push(p)
    }
  }
  walk(dir)
  return files.sort()
}

/** The places handlers come from: each pinned source, then the repo's own folders. */
export function handlerRoots() {
  const fromSources = loadSources().map((s) => ({ name: s.name, group: s.group, license: s.license, dir: join(sourcesDir, s.name), commit: s.commit }))
  const local = [
    ['examples', 'examples'],
    ['core-test-fixtures', 'packages/core/test-fixtures'],
    ['recording-extra', 'recording/extra'],
  ].map(([name, path]) => ({ name, group: 'repo', dir: join(repo, path) }))
  return [...fromSources, ...local].map((r) => ({ ...r, present: existsSync(r.dir) }))
}

export const relPath = (root, file) => relative(root, file).split('\\').join('/')

const opKinds = (kind) => !['start', 'end', 'condition', 'loop', 'try'].includes(kind)

/**
 * Operation count, nested node list and sorted edge strings of a parsed graph. With `codeFree`, a
 * condition's or loop's label, which is text from the handler's code, becomes its kind and line,
 * so a snapshot of a repo without a license holds no code of its own.
 */
export function describeGraph(graph, { codeFree = false } = {}) {
  const byId = indexNodes(graph)
  const text = (n) => codeFree && (n.kind === 'condition' || n.kind === 'loop') ? `line ${n.sourceLine ?? '?'}` : n.label
  const name = (id) => { const n = byId.get(id); return n ? `${n.kind}:${text(n)}` : id }
  let ops = 0
  const tree = (nodes) => nodes.map((n) => {
    if (opKinds(n.kind)) ops++
    const children = n.children?.length ? tree(n.children) : undefined
    const branches = n.branches?.length ? n.branches.map((b) => ({ branch: b.name, nodes: tree(b.nodes) })) : undefined
    const label = `${n.kind}:${text(n)}`
    return children || branches ? { node: label, ...(children && { children }), ...(branches && { branches }) } : label
  })
  const nodes = tree(graph.nodes)
  const edges = graph.edges
    .map((e) => `${name(e.from)} > ${name(e.to)}${e.label ? ` [${e.label}]` : ''}${e.style === 'back' ? ' ~back' : ''}`)
    .sort()
  return { ops, nodes, edges }
}

/** A nested node list as indented lines, for diffs. */
export function flattenNodes(nodes, indent = '') {
  const lines = []
  for (const n of nodes) {
    if (typeof n === 'string') { lines.push(indent + n); continue }
    lines.push(indent + n.node)
    if (n.children) lines.push(...flattenNodes(n.children, indent + '  '))
    for (const b of n.branches ?? []) {
      lines.push(`${indent}  branch ${b.branch}:`)
      lines.push(...flattenNodes(b.nodes, indent + '    '))
    }
  }
  return lines
}

/** Lines in a that are not in b, counting repeats. */
export function multisetMinus(a, b) {
  const left = new Map()
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1)
  return a.filter((x) => {
    const n = left.get(x) ?? 0
    if (n > 0) { left.set(x, n - 1); return false }
    return true
  })
}

/** Run fn over items, at most limit at a time, keeping the result order. */
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** An error message without this machine's absolute path to the handler. */
export function cleanError(message, file) {
  return String(message).split(file).join('<file>')
}

/** Run a CLI bundle on a handler with --json. Resolves to { graph } or { error }. */
export function runBundle(bin, file) {
  return new Promise((resolvePromise) => {
    execFile('node', [bin, file, '--json'], { encoding: 'utf8', timeout: 20000, maxBuffer: 256 << 20 }, (err, stdout, stderr) => {
      if (err) {
        if (err.killed) return resolvePromise({ error: 'TIMEOUT' })
        const line = String(stderr).split('\n').map((l) => l.trim()).find(Boolean)
        return resolvePromise({ error: cleanError(line ?? 'ERROR', file) })
      }
      try { resolvePromise({ graph: JSON.parse(stdout) }) } catch { resolvePromise({ error: 'invalid JSON output' }) }
    })
  })
}

export function git(args, cwd) {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.join(' ')}: ${String(stderr).trim() || err.message}`))
      else resolvePromise(stdout.trim())
    })
  })
}

/** Fetch one commit (depth 1) and check it out detached. */
export async function checkout(source, commit) {
  const dir = join(sourcesDir, source.name)
  mkdirSync(dir, { recursive: true })
  if (!existsSync(join(dir, '.git'))) {
    await git(['init', '-q'], dir)
    await git(['remote', 'add', 'origin', source.url], dir)
  } else {
    await git(['remote', 'set-url', 'origin', source.url], dir)
  }
  await git(['fetch', '-q', '--depth', '1', 'origin', commit], dir)
  await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'], dir)
}
