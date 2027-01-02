// Add a GitHub repo to the sweep.
//   node scripts/sweep/add-source.mjs <github-url> [--group sdk|published|community] [--name <name>]
// Clones the repo's default branch into .sweep/sources, records URL, full commit and license in sources.json,
// and lists how many handlers it found.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkout, fail, findHandlers, git, loadSources, sourcesDir, sweepScripts } from './lib.mjs'

const args = process.argv.slice(2)
const take = (flag) => {
  const i = args.indexOf(flag)
  if (i === -1) return undefined
  const [, value] = args.splice(i, 2)
  if (!value || value.startsWith('--')) fail(`${flag} needs a value`)
  return value
}
const group = take('--group')
let name = take('--name')
const [input, ...rest] = args
if (!input || rest.length) fail('Usage: node scripts/sweep/add-source.mjs <github-url> [--group sdk|published|community] [--name <name>]')
if (group && !['sdk', 'published', 'community'].includes(group)) fail('--group must be sdk, published or community')
if (name && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail('--name may only have letters, digits, dots, dashes and underscores')

const m = input.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
if (!m) fail('Give the repo as https://github.com/<owner>/<repo>')
const [, owner, repoName] = m
const url = `https://github.com/${owner}/${repoName}`

const sources = loadSources()
const existing = sources.find((s) => s.url.toLowerCase() === url.toLowerCase())
if (existing) fail(`${url} is already in sources.json as ${existing.name}`)
name ??= sources.some((s) => s.name === repoName) ? `${owner}_${repoName}` : repoName
if (sources.some((s) => s.name === name)) fail(`A source named ${name} exists. Pick another with --name`)

/** A short license id from the text of a license file. */
function detectLicense(text) {
  const t = text.replace(/\s+/g, ' ')
  if (/Apache License/i.test(t) && /Version 2\.0/.test(t)) return 'Apache-2.0'
  if (/MIT No Attribution/i.test(t)) return 'MIT-0'
  if (/Permission is hereby granted, free of charge/i.test(t)) return /shall be included/i.test(t) ? 'MIT' : 'MIT-0'
  if (/GNU (Affero )?General Public License/i.test(t)) return 'GPL'
  if (/Redistribution and use in source and binary forms/i.test(t)) return 'BSD'
  if (/Mozilla Public License/i.test(t)) return 'MPL'
  if (/This is free and unencumbered software/i.test(t)) return 'Unlicense'
  return undefined
}

const line = (await git(['ls-remote', url, 'HEAD']).catch((e) => fail(e.message))).split('\n')[0]
const commit = line?.split(/\s+/)[0]
if (!/^[0-9a-f]{40}$/.test(commit ?? '')) fail(`Could not read the default branch commit of ${url}`)

const source = { name, url, commit, license: 'none', group: group ?? 'community' }
await checkout(source, commit)
const dir = join(sourcesDir, name)

const licenseFile = readdirSync(dir).find((f) => /^(licen[sc]e|copying)/i.test(f))
let note
if (licenseFile) {
  const id = detectLicense(readFileSync(join(dir, licenseFile), 'utf8'))
  if (id) source.license = id
  else { source.license = 'other'; note = `${licenseFile} is not a license I recognise. Read it and set the license in sources.json by hand.` }
}
if (!group) source.group = source.license === 'none' || source.license === 'other' ? 'community' : 'published'
if (source.group === 'published' && (source.license === 'none' || source.license === 'other')) fail(`${name} has no license I can confirm, so it cannot be in the published group. Use --group community. It is cloned in .sweep/sources/${name} but not added.`)
if (source.license === 'none') note = 'No license file. Any README claim of a license is not a license, so this repo is checked only and never copied into this repo.'

writeFileSync(join(sweepScripts, 'sources.json'), JSON.stringify({ sources: [...sources, source] }, null, 2) + '\n')
const handlers = findHandlers(dir)
console.log(`${name}: ${url} at ${commit}`)
console.log(`license: ${source.license}, group: ${source.group}`)
if (note) console.log(note)
console.log(`${handlers.length} handlers found`)
console.log(`Next: review what they draw (see review-brief.md), then run: node scripts/sweep/snapshot.mjs --update ${name}`)
