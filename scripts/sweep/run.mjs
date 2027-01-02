// Run the automatic sweep steps in order and print a summary. Exits 1 if any step failed.
//   pnpm sweep [--skip <step>[,<step>]]
// Steps: overlay-check, summary-check, live-check, parity-check, snapshot, compare-release.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { repo, sourcesDir, sweepScripts } from './lib.mjs'

const args = process.argv.slice(2)
const skipAt = args.indexOf('--skip')
const skip = skipAt === -1 ? [] : (args.splice(skipAt, 2)[1] ?? '').split(',')
if (args.length) { console.error('Usage: pnpm sweep [--skip <step>[,<step>]]'); process.exit(1) }

const steps = [
  ['overlay-check', ['overlay-check.mjs']],
  ['summary-check', ['summary-check.mjs']],
  ['live-check', ['live-check.mjs']],
  ['parity-check', ['parity-check.mjs']],
  ['snapshot', ['snapshot.mjs']],
  ['compare-release', ['compare-release.mjs', '--brief']],
]
for (const s of skip) if (!steps.some(([n]) => n === s)) { console.error(`Unknown step ${s}`); process.exit(1) }

/** Newest modification time of the files under dir that pass keep. */
function newest(dir, keep) {
  let t = 0
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules') continue
      const p = join(d, name)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else if (keep(name)) t = Math.max(t, st.mtimeMs)
    }
  }
  if (existsSync(dir)) walk(dir)
  return t
}

function buildCheck() {
  const stale = []
  for (const pkg of ['core', 'runtime', 'cli']) {
    const src = newest(join(repo, 'packages', pkg, 'src'), (n) => n.endsWith('.ts') || n.endsWith('.md'))
    const out = pkg === 'cli' ? newest(join(repo, 'packages/cli/dist'), (n) => n === 'bin.cjs') : newest(join(repo, 'packages', pkg, 'dist'), (n) => n.endsWith('.js'))
    if (!out) stale.push(`packages/${pkg} has no build`)
    else if (src > out) stale.push(`packages/${pkg}/src is newer than its build`)
  }
  return stale
}

const results = []
const started = Date.now()
const stale = buildCheck()
if (stale.length) {
  console.error(`The build is out of date:\n  ${stale.join('\n  ')}\nRun: pnpm build`)
  process.exit(1)
}
if (!existsSync(sourcesDir)) console.error('No .sweep/sources yet. snapshot and compare-release will fail until you run: node scripts/sweep/clone.mjs\n')

for (const [name, cmd] of steps) {
  if (skip.includes(name)) { results.push({ name, status: 'skipped', seconds: 0 }); continue }
  console.log(`\n== ${name} ==`)
  const t = Date.now()
  const code = await new Promise((resolve) => {
    const child = spawn('node', [join(sweepScripts, cmd[0]), ...cmd.slice(1)], { cwd: repo, stdio: 'inherit' })
    child.on('close', (c) => resolve(c ?? 1))
  })
  results.push({ name, status: code === 0 ? 'ok' : 'FAILED', seconds: (Date.now() - t) / 1000 })
}

console.log('\n== summary ==')
for (const r of results) console.log(`  ${r.name.padEnd(16)} ${r.status.padEnd(8)} ${r.seconds.toFixed(0)}s`)
const failed = results.filter((r) => r.status === 'FAILED')
console.log(failed.length ? `${failed.length} failed in ${((Date.now() - started) / 1000).toFixed(0)}s. Still manual: panel-check and the independent review (scripts/sweep/README.md).` : `Clean in ${((Date.now() - started) / 1000).toFixed(0)}s. Still manual: panel-check and the independent review (scripts/sweep/README.md).`)
process.exit(failed.length ? 1 : 0)
