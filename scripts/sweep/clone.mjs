// Clone every source in sources.json into .sweep/sources/<name> at its pinned commit.
//   node scripts/sweep/clone.mjs [name...]           clone or move to the pinned commit
//   node scripts/sweep/clone.mjs --update [name...]  move to the latest default-branch commit and rewrite sources.json
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkout, fail, git, loadSources, mapPool, sourcesDir, sweepScripts } from './lib.mjs'

const args = process.argv.slice(2)
const update = args.includes('--update')
const names = args.filter((a) => !a.startsWith('--'))
const unknownFlag = args.find((a) => a.startsWith('--') && a !== '--update')
if (unknownFlag) fail(`Unknown option ${unknownFlag}`)

const sources = loadSources()
for (const n of names) if (!sources.some((s) => s.name === n)) fail(`No source named ${n} in sources.json`)
const selected = sources.filter((s) => names.length === 0 || names.includes(s.name))

async function head(dir) {
  try { return await git(['rev-parse', 'HEAD'], dir) } catch { return undefined }
}

const results = await mapPool(selected, 4, async (source) => {
  const dir = join(sourcesDir, source.name)
  try {
    if (update) {
      const line = (await git(['ls-remote', source.url, 'HEAD'])).split('\n')[0]
      const latest = line?.split(/\s+/)[0]
      if (!/^[0-9a-f]{40}$/.test(latest ?? '')) throw new Error(`could not read the default branch commit of ${source.url}`)
      if (latest === source.commit && (await head(dir)) === latest) { console.log(`${source.name}: already at ${latest.slice(0, 10)}`); return { source } }
      await checkout(source, latest)
      console.log(`${source.name}: ${source.commit.slice(0, 10)} -> ${latest.slice(0, 10)}`)
      const licenseFile = readdirSync(dir).find((f) => /^(licen[sc]e|copying)/i.test(f))
      if (source.license === 'none' && licenseFile) console.log(`  ${licenseFile} now exists: check the license and update sources.json by hand`)
      if (source.license !== 'none' && !licenseFile) console.log('  the license file is gone: check the license and update sources.json by hand')
      return { source: { ...source, commit: latest } }
    }
    if ((await head(dir)) === source.commit) { console.log(`${source.name}: at ${source.commit.slice(0, 10)}`); return { source } }
    await checkout(source, source.commit)
    console.log(`${source.name}: cloned at ${source.commit.slice(0, 10)}`)
    return { source }
  } catch (e) {
    console.error(`${source.name}: FAILED ${e.message}`)
    return { source, failed: true }
  }
})

if (update) {
  const byName = new Map(results.map((r) => [r.source.name, r.source]))
  const next = sources.map((s) => byName.get(s.name) ?? s)
  writeFileSync(join(sweepScripts, 'sources.json'), JSON.stringify({ sources: next }, null, 2) + '\n')
  console.log('sources.json rewritten. Run snapshot.mjs to see what the new commits change.')
}
const failed = results.filter((r) => r.failed)
if (failed.length) fail(`${failed.length} of ${results.length} sources failed`)
console.log(`${results.length} sources ready in .sweep/sources`)
