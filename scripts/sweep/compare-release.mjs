// Compare a published durable-viz release with the local build over every handler.
//   node scripts/sweep/compare-release.mjs [version] [--brief] [--only name,name]
// Without a version it uses the newest on npm. --brief prints only how many edges changed per file.
// --only limits the run to some sources (names as in sources.json, or examples, core-test-fixtures, recording-extra).
// What the release draws is cached in .sweep/releases/<version>/cache.json, keyed by the handler's content,
// so a second run only runs the local build.
// Exits 1 when the local build draws fewer operations, or fails where the release drew operations,
// unless that difference is listed with its reason in scripts/sweep/reviewed/<version>.json.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describeGraph, fail, findHandlers, handlerRoots, localBin, mapPool, multisetMinus, relPath, runBundle, sweepDir, sweepScripts } from './lib.mjs'

const args = process.argv.slice(2)
const brief = args.includes('--brief')
const onlyAt = args.indexOf('--only')
const only = onlyAt === -1 ? undefined : (args.splice(onlyAt, 2)[1] ?? fail('--only needs names')).split(',')
const unknownFlag = args.find((a) => a.startsWith('--') && a !== '--brief')
if (unknownFlag) fail(`Unknown option ${unknownFlag}`)
const positional = args.filter((a) => !a.startsWith('--'))
if (positional.length > 1) fail('Usage: node scripts/sweep/compare-release.mjs [version] [--brief]')

const npm = (a, opts = {}) => execFileSync('npm', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

let version = positional[0]
if (!version) {
  try { version = npm(['view', 'durable-viz', 'version']) } catch (e) { fail(`Could not ask npm for the newest version: ${String(e.stderr ?? e.message).trim()}`) }
}
if (!VERSION.test(version)) fail(`"${version}" is not a version number`)
if (!existsSync(localBin)) fail('packages/cli/dist/bin.cjs is missing. Build first: pnpm build')

const dir = join(sweepDir, 'releases', version)
const releaseBin = join(dir, 'package/dist/bin.cjs')
if (!existsSync(releaseBin)) {
  mkdirSync(dir, { recursive: true })
  try {
    const tgz = npm(['pack', `durable-viz@${version}`, '--pack-destination', dir, '--silent']).split('\n').pop()
    execFileSync('tar', ['-xzf', join(dir, tgz), '-C', dir])
  } catch (e) { fail(`Could not download durable-viz@${version}: ${String(e.stderr ?? e.message).trim()}`) }
  if (!existsSync(releaseBin)) fail(`durable-viz@${version} has no dist/bin.cjs`)
}
console.log(`Comparing durable-viz ${version} (npm) with the local build (packages/cli/dist/bin.cjs)`)

const roots = handlerRoots().filter((r) => !only || only.includes(r.name))
if (only && roots.length !== only.length) fail(`Unknown source in --only ${only.join(',')}`)
const missing = roots.filter((r) => !r.present)
if (missing.length) fail(`Missing: ${missing.map((r) => r.name).join(', ')}. Run: node scripts/sweep/clone.mjs`)
const items = roots.flatMap((r) => findHandlers(r.dir).map((file) => ({ root: r.name, file, path: `${r.name}/${relPath(r.dir, file)}` })))

const cacheFile = join(dir, 'cache.json')
const cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {}
for (const item of items) item.hash = createHash('sha1').update(readFileSync(item.file)).digest('hex')
const cached = (item) => (cache[item.path]?.hash === item.hash ? cache[item.path].result : undefined)
const jobs = items.flatMap((item) => [
  ...(cached(item) ? [] : [{ item, side: 'before', bin: releaseBin }]),
  { item, side: 'after', bin: localBin },
])
console.log(`${items.length} handlers, ${jobs.length} runs (${items.length * 2 - jobs.length} of the release's answers cached)`)
const started = Date.now()
let finished = 0
const done = await mapPool(jobs, availableParallelism(), async (job) => {
  const r = await runBundle(job.bin, job.item.file)
  if (++finished % 500 === 0) console.error(`  ${finished} of ${jobs.length} runs`)
  return r.graph ? describeGraph(r.graph) : { error: r.error }
})
jobs.forEach((job, i) => { job.item[job.side] = done[i] })
for (const item of items) {
  item.before ??= cached(item)
  cache[item.path] = { hash: item.hash, result: item.before }
}
writeFileSync(cacheFile, JSON.stringify(cache))
const rows = items

const emptyNowError = [], fewer = [], newErrors = [], fixed = [], changedErrors = [], edgeChanges = []
const perSource = new Map()
let same = 0, more = 0
for (const row of rows) {
  const { before: a, after: b } = row
  const s = perSource.get(row.root) ?? { files: 0, zero: 0, errors: 0, changed: 0 }
  perSource.set(row.root, s)
  s.files++
  if (b.error) s.errors++
  else if (b.ops === 0) s.zero++
  if (a.error && b.error) { if (a.error !== b.error) changedErrors.push(`${row.path}: "${a.error}" -> "${b.error}"`); continue }
  if (b.error && a.ops === 0) { emptyNowError.push(`${row.path}: ${b.error} (was an empty diagram)`); s.changed++; continue }
  if (b.error) { newErrors.push(`${row.path}: ${b.error} (was ${a.ops} operations)`); s.changed++; continue }
  if (a.error) { fixed.push(`${row.path}: ${b.ops} operations (was: ${a.error})`); s.changed++; continue }
  if (b.ops < a.ops) { fewer.push(`${row.path}: ${a.ops} -> ${b.ops}`); s.changed++ } else if (b.ops > a.ops) { more++; s.changed++ } else same++
  const gone = multisetMinus(a.edges, b.edges), added = multisetMinus(b.edges, a.edges)
  if (gone.length || added.length) edgeChanges.push({ path: row.path, gone, added })
}

const print = (title, lines) => { if (lines.length) console.log(`\n${title} (${lines.length})\n${lines.map((l) => `  ${l}`).join('\n')}`) }
// Differences already reviewed for this release, with the issue that explains them: scripts/sweep/reviewed/<version>.json.
const reviewedFile = join(sweepScripts, 'reviewed', `${version}.json`)
const reviewed = existsSync(reviewedFile) ? JSON.parse(readFileSync(reviewedFile, 'utf8')).reviewed ?? {} : {}
const isReviewed = (line) => Object.prototype.hasOwnProperty.call(reviewed, line)
const unreviewedFewer = fewer.filter((line) => !isReviewed(line))
const unreviewedErrors = newErrors.filter((line) => !isReviewed(line))
// With --only, lines from other sources aren't seen, so none are stale.
const stale = only ? [] : Object.keys(reviewed).filter((line) => !fewer.includes(line) && !newErrors.includes(line))
print('Fewer operations, not reviewed', unreviewedFewer)
print('New errors, not reviewed', unreviewedErrors)
if (fewer.length - unreviewedFewer.length + newErrors.length - unreviewedErrors.length) console.log(`\n${fewer.length - unreviewedFewer.length + newErrors.length - unreviewedErrors.length} fewer operations or new errors are reviewed in scripts/sweep/reviewed/${version}.json`)
print(`Reviewed in ${version}.json but no longer seen (remove them)`, stale)
print('Empty diagram before, error now (not counted as a failure)', emptyNowError)
print('Errors fixed', fixed)
print('Errors with a different message', changedErrors)
if (edgeChanges.length) {
  console.log(`\nEdge changes (${edgeChanges.length} files)`)
  for (const c of edgeChanges) {
    console.log(`  ${c.path}: ${c.gone.length} removed, ${c.added.length} added`)
    if (!brief) { for (const l of c.gone) console.log(`    - ${l}`); for (const l of c.added) console.log(`    + ${l}`) }
  }
}

console.log('\nPer source (handlers, zero operations now, errors now, operations or errors changed)')
for (const [name, s] of perSource) console.log(`  ${name.padEnd(56)} ${String(s.files).padStart(4)} ${String(s.zero).padStart(4)} ${String(s.errors).padStart(4)} ${String(s.changed).padStart(4)}`)

console.log(`\n${rows.length} handlers in ${((Date.now() - started) / 1000).toFixed(0)}s: ${same} same operations, ${more} more, ${fewer.length} fewer, ${newErrors.length} new errors, ${emptyNowError.length} empty before and an error now, ${fixed.length} errors fixed, ${edgeChanges.length} with different edges`)
process.exit(unreviewedFewer.length || unreviewedErrors.length ? 1 : 0)
