import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { SKILL_TEXT, SKILL_VERSION, declaredSkillVersion, skillVersionOf } from './skill.js'
import { writeFakeBrowser } from './test-helpers.js'

// The tests run from dist-test, next to the built CLI.
const cliDir = resolve(__dirname, '..')
const bin = resolve(cliDir, 'dist/bin.cjs')
const skillFile = resolve(cliDir, 'skills/durable-viz/SKILL.md')
const versionScript = resolve(cliDir, 'scripts/skill-version.mjs')
const examplesDir = resolve(cliDir, '../../examples')
const coreParsers = resolve(cliDir, '../core/src/parsers')
const onWindows = process.platform === 'win32'

/** The front matter of a SKILL.md: top-level `key: value` pairs and one nested `metadata` map. */
function parseFrontMatter(text: string): { fields: Record<string, string>; metadata: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  assert.ok(match, 'the file starts with a front matter block')
  const fields: Record<string, string> = {}
  const metadata: Record<string, string> = {}
  let inMetadata = false
  for (const line of match[1].split('\n')) {
    const nested = /^ {2}([a-z]+): (.*)$/.exec(line)
    const top = /^([a-z-]+):(?: (.*))?$/.exec(line)
    if (nested && inMetadata) metadata[nested[1]] = nested[2].replace(/^"(.*)"$/, '$1')
    else if (top) {
      inMetadata = top[1] === 'metadata'
      if (!inMetadata) fields[top[1]] = top[2] ?? ''
    } else assert.fail(`unexpected front matter line: ${line}`)
  }
  return { fields, metadata, body: match[2] }
}

function runCli(args: string[], env: Record<string, string> = {}, cwd?: string) {
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf-8', cwd, env: { ...process.env, DURABLE_VIZ_BROWSER: '', ...env } })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('the agent skill', () => {
  const { fields, metadata, body } = parseFrontMatter(SKILL_TEXT)

  it('is valid under the Agent Skills specification', () => {
    assert.match(fields.name, /^[a-z0-9]+(-[a-z0-9]+)*$/)
    assert.ok(fields.name.length <= 64)
    assert.equal(fields.name, 'durable-viz', 'the name must match the skill folder')
    assert.ok(fields.description.length > 0 && fields.description.length <= 1024, `description is ${fields.description.length} characters`)
    assert.ok(fields.compatibility.length > 0 && fields.compatibility.length <= 500)
    assert.deepEqual(Object.keys(metadata).sort(), ['source', 'version'])
    assert.ok(SKILL_TEXT.split('\n').length < 500, 'keep SKILL.md under 500 lines')
  })

  it('has a description that says what it does and when to use it', () => {
    assert.match(fields.description, /Use when/)
    for (const word of ['diagram', 'PNG', 'SVG', 'presentation', 'documentation']) assert.ok(fields.description.includes(word), word)
  })

  it('is the file in the repository', () => {
    assert.equal(SKILL_TEXT, readFileSync(skillFile, 'utf-8'))
  })

  it('has a version that is a hash of its own text', () => {
    assert.match(metadata.version, /^[0-9a-f]{12}$/)
    assert.equal(declaredSkillVersion(SKILL_TEXT), metadata.version)
    assert.equal(metadata.version, skillVersionOf(SKILL_TEXT), 'the text changed without a new version. Run: pnpm --filter durable-viz skill:version')
  })

  it('changes version when the text changes, and not when only the version does', () => {
    assert.notEqual(skillVersionOf(SKILL_TEXT + '\nOne more line.\n'), metadata.version)
    assert.equal(skillVersionOf(SKILL_TEXT.split(metadata.version).join('abcdef012345')), metadata.version)
  })

  it('says its version and source in the body, where a model can read them', () => {
    assert.ok(body.includes(`This file is version \`${metadata.version}\``))
    assert.ok(body.includes(metadata.source))
    assert.match(metadata.source, /^https:\/\//)
    assert.ok(!SKILL_TEXT.includes('{{VERSION}}'), 'the placeholder was not replaced')
    assert.equal(SKILL_TEXT.split(metadata.version).length - 1, 2, 'the version appears in the front matter and the body, and nowhere else')
  })

  it('tells an agent how to check and update a saved copy', () => {
    assert.ok(body.includes('npx -y durable-viz@latest --skill-version'))
    assert.ok(body.includes('npx -y durable-viz@latest --skill'))
    assert.match(body, /only after they say yes/)
    assert.doesNotMatch(body, /newer/, 'versions differ, they are not ordered')
  })

  it('writes paths in commands as placeholders, so an agent does not copy them', () => {
    const commands = [...SKILL_TEXT.matchAll(/npx -y durable-viz@latest ([^`\n]+)/g)].map((match) => match[1])
    for (const line of commands) {
      if (/^--(skill|skill-version|help)$/.test(line)) continue
      assert.ok(line.startsWith('HANDLER') || line.startsWith('--function FUNCTION'), `${line} does not start with a placeholder`)
      const out = /--image (\S+)/.exec(line)?.[1]
      if (out) assert.match(out, /^OUT\.(png|svg)$/, `${line} names a real output path`)
    }
    assert.match(SKILL_TEXT, /## The commands below are examples/)
    assert.match(SKILL_TEXT, /Don't copy the placeholders as they are/)
  })

  it('follows the writing rules: no em dashes', () => {
    assert.ok(!SKILL_TEXT.includes('\u2014'))
    assert.ok(!SKILL_TEXT.includes(' -- '))
  })
})

describe('the skill command line', { skip: onWindows }, () => {
  it('prints the skill with --skill, byte for byte', () => {
    const result = runCli(['--skill'])
    assert.equal(result.code, 0)
    assert.equal(result.stdout, readFileSync(skillFile, 'utf-8'))
  })

  it('prints its version with --skill-version', () => {
    const result = runCli(['--skill-version'])
    assert.equal(result.code, 0)
    assert.equal(result.stdout.trim(), SKILL_VERSION)
    assert.equal(result.stdout.trim(), declaredSkillVersion(readFileSync(skillFile, 'utf-8')))
  })

  it('refuses to run with a handler file or other options, which it would ignore', () => {
    const withImage = runCli(['examples/handler.ts', '--image', 'out.png', '--skill'])
    assert.equal(withImage.code, 1)
    assert.match(withImage.stderr, /--skill takes no handler file and no other options, not examples\/handler\.ts, --image/)
    assert.equal(withImage.stdout, '')
    const both = runCli(['--skill', '--skill-version'])
    assert.equal(both.code, 1)
    assert.match(both.stderr, /--skill takes no handler file and no other options, not --skill-version/)
    const direction = runCli(['--skill-version', '-d', 'LR'])
    assert.equal(direction.code, 1)
    assert.match(direction.stderr, /--skill-version takes no handler file and no other options, not --direction/)
  })

  it('needs no handler file, no browser and no AWS access', () => {
    assert.equal(runCli(['--skill-version'], { PATH: '', AWS_PROFILE: 'none' }).code, 0)
  })
})

describe('scripts/skill-version.mjs', { skip: onWindows }, () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'dv-skill-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const script = (...args: string[]) => spawnSync(process.execPath, [versionScript, ...args], { encoding: 'utf-8' })

  it('agrees with the version in the repository', () => {
    const result = script('--check')
    assert.equal(result.status, 0, result.stderr)
  })

  it('fails when the text changed and the version did not', () => {
    const tampered = resolve(dir, 'tampered.md')
    writeFileSync(tampered, SKILL_TEXT + '\nAn edit.\n')
    const result = script('--check', tampered)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /skill:version/)
  })

  it('writes the same version that the CLI computes, and is idempotent', () => {
    const edited = resolve(dir, 'edited.md')
    writeFileSync(edited, SKILL_TEXT + '\nAn edit.\n')
    assert.equal(script(edited).status, 0)
    const written = readFileSync(edited, 'utf-8')
    assert.equal(declaredSkillVersion(written), skillVersionOf(written))
    assert.notEqual(declaredSkillVersion(written), SKILL_VERSION)
    assert.equal(script('--check', edited).status, 0)
    assert.equal(script(edited).status, 0)
    assert.equal(readFileSync(edited, 'utf-8'), written)
  })

  it('starts from the placeholder in a new skill', () => {
    const fresh = resolve(dir, 'fresh.md')
    writeFileSync(fresh, SKILL_TEXT.split(SKILL_VERSION).join('{{VERSION}}'))
    assert.equal(script(fresh).status, 0)
    assert.equal(readFileSync(fresh, 'utf-8'), SKILL_TEXT)
  })
})

describe('the skill against the CLI', { skip: onWindows }, () => {
  const help = runCli(['--help']).stdout
  const options = [...help.matchAll(/^\s+(?:-\w, )?(--[\w-]+)/gm)].map((match) => match[1])

  it('only names options that the CLI has', () => {
    assert.ok(options.length > 10, 'read the option list from --help')
    const notOurs = new Set(['--no-sandbox']) // a Chrome flag
    for (const flag of new Set(SKILL_TEXT.match(/--[a-z][a-z-]*/g))) {
      assert.ok(notOurs.has(flag) || options.includes(flag), `the skill names ${flag}, which --help does not list`)
    }
  })

  it('is covered by the READMEs: every option is documented in both', () => {
    for (const readme of [resolve(cliDir, 'README.md'), resolve(cliDir, '../../README.md')]) {
      const text = readFileSync(readme, 'utf-8')
      for (const option of options) assert.ok(text.includes(option), `${readme} does not mention ${option}`)
    }
  })

  it('quotes error messages that the code really produces', () => {
    const sources = [
      ...readdirSync(coreParsers).filter((name) => name.endsWith('.ts') && !name.includes('.test.')).map((name) => readFileSync(resolve(coreParsers, name), 'utf-8')),
      ...['image.ts', 'bin.ts', 'executions.ts'].map((name) => readFileSync(resolve(cliDir, 'src', name), 'utf-8')),
    ].join('\n')
    const table = /## When it fails\n([\s\S]*?)\n\n/.exec(SKILL_TEXT)?.[1]
    assert.ok(table, 'the skill has a When it fails table')
    const firstColumns = table.split('\n').slice(2).map((row) => row.split(' | ')[0])
    const fragments = firstColumns.flatMap((cell) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]))
    assert.ok(fragments.length >= 8, `found ${fragments.length} quoted messages`)
    for (const fragment of fragments) {
      const templated = fragment.replace(/^--(theme|scale|transparent) /, '--${name} ')
      assert.ok(sources.includes(fragment) || sources.includes(templated), `"${fragment}" is not in the code`)
    }
  })

  const fake = writeFakeBrowser()
  after(() => rmSync(fake.dir, { recursive: true, force: true }))

  it('runs every image command it shows', () => {
    const work = mkdtempSync(resolve(tmpdir(), 'dv-skill-run-'))
    try {
      // The skill writes its commands with placeholders. Fill them in the way an agent would.
      const placeholders: Record<string, string> = {
        HANDLER: resolve(examplesDir, 'order-workflow.ts'),
        'OUT.png': 'out/diagram.png',
        'OUT.svg': 'out/diagram.svg',
      }
      const commands = [...SKILL_TEXT.matchAll(/npx -y durable-viz@latest ([^`\n]+)/g)]
        .map((match) => match[1])
        .filter((line) => line.includes('--image') && !/\b(ARN|FUNCTION|HISTORY)\b/.test(line))
      assert.ok(commands.length >= 4, `found ${commands.length} runnable image commands`)
      for (const line of commands) {
        const args = line.split(' ').map((arg) => placeholders[arg] ?? arg)
        assert.ok(!args.some((arg) => /^(HANDLER|FUNCTION|ARN|[A-Z]+\.[a-z]+)$/.test(arg)), `${line} has a placeholder the test does not fill in`)
        const result = runCli(args, { DURABLE_VIZ_BROWSER: fake.path }, work)
        assert.equal(result.code, 0, `${line}\n${result.stderr}`)
        const target = args[args.indexOf('--image') + 1]
        assert.ok(existsSync(resolve(work, target)), `${line} wrote no file`)
        assert.match(result.stdout, /^Wrote (PNG|SVG): /)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})
