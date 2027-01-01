// Keeps the version in skills/durable-viz/SKILL.md equal to a hash of the file's own text.
//
//   node scripts/skill-version.mjs           write the version into the file
//   node scripts/skill-version.mjs --check   exit 1 when the version does not match the text
//   node scripts/skill-version.mjs --check <file>   the same, for another file (used by tests)
//
// The version is the first 12 hex digits of the SHA-256 of the text with the version itself
// replaced by {{VERSION}}, so it changes when the text does and never on its own. src/skill.ts
// computes the same value, and a test holds the two together.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLACEHOLDER = '{{VERSION}}'
const defaultFile = resolve(dirname(fileURLToPath(import.meta.url)), '../skills/durable-viz/SKILL.md')

const args = process.argv.slice(2)
const check = args.includes('--check')
const file = args.find((arg) => !arg.startsWith('--')) ?? defaultFile
const text = readFileSync(file, 'utf-8')

const declared = /^metadata:\n(?:[ \t]+.*\n)*?[ \t]+version: "([^"]+)"/m.exec(text)?.[1]
if (!declared) {
  console.error(`${file} has no metadata.version in its front matter.`)
  process.exit(1)
}
const version = createHash('sha256').update(text.split(declared).join(PLACEHOLDER)).digest('hex').slice(0, 12)

if (check) {
  if (declared === version) {
    console.log(`SKILL.md version ${version} matches its text.`)
  } else {
    console.error(`SKILL.md says version ${declared} but its text hashes to ${version}. Run: pnpm --filter durable-viz skill:version`)
    process.exit(1)
  }
} else {
  writeFileSync(file, text.split(declared).join(version))
  console.log(declared === version ? `SKILL.md is already at version ${version}.` : `SKILL.md is now version ${version}.`)
}
