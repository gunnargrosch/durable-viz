import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { defaultLauncher, openInBrowser, type LaunchSpec } from './open.js'
import { isWSL } from './platform.js'

const onWindows = process.platform === 'win32'
const plainLinux = process.platform === 'linux' && !isWSL()

/** Run a launcher and wait for its answer. */
const launch = (spec: LaunchSpec) => new Promise<string | undefined>((done) => defaultLauncher(spec, done))

describe('openInBrowser', () => {
  it('stays quiet when the launcher succeeds, and hands it the file', () => {
    const failures: string[] = []
    let spec: LaunchSpec | undefined
    openInBrowser('/tmp/page.html', (reason) => failures.push(reason), (s, done) => {
      spec = s
      done()
    })
    assert.deepEqual(failures, [])
    assert.ok(spec)
    const text = 'file' in spec ? spec.args.join(' ') : spec.shell
    assert.match(text, /page\.html/)
  })

  it('reports the reason when the launcher fails', () => {
    const failures: string[] = []
    openInBrowser('/tmp/page.html', (reason) => failures.push(reason), (_s, done) => done('xdg-open not found'))
    assert.deepEqual(failures, ['xdg-open not found'])
  })

  it('does not throw when the launcher cannot be built or run', () => {
    assert.doesNotThrow(() => openInBrowser('/tmp/page.html', () => {}, () => {}))
  })
})

describe('defaultLauncher', { skip: onWindows }, () => {
  it('reports a program that is not installed', async () => {
    assert.equal(await launch({ file: 'durable-viz-no-such-program', args: [] }), 'durable-viz-no-such-program not found')
  })

  it('reports the first line of stderr when the program fails', async () => {
    assert.equal(await launch({ file: 'sh', args: ['-c', 'echo no display >&2; echo second >&2; exit 3'] }), 'no display')
  })

  it('reports the exit code when the program fails without a message', async () => {
    assert.equal(await launch({ file: 'sh', args: ['-c', 'exit 4'] }), 'exit code 4')
    assert.equal(await launch({ shell: 'exit 5' }), 'exit code 5')
  })

  it('reports nothing when the program succeeds', async () => {
    assert.equal(await launch({ file: 'sh', args: ['-c', 'exit 0'] }), undefined)
  })
})

// Needs a plain Linux host: on WSL the CLI uses cmd.exe, and macOS and Windows use their own launchers.
describe('durable-viz --open on a host where the launcher fails', { skip: !plainLinux }, () => {
  const bin = resolve(__dirname, '../dist/bin.cjs')
  const handler = resolve(__dirname, '../../../examples/order-workflow.ts')
  let binDir: string
  let saved: string | undefined

  beforeEach(() => { binDir = mkdtempSync(resolve(tmpdir(), 'dv-open-')); saved = undefined })
  afterEach(() => {
    if (saved && existsSync(saved)) rmSync(saved)
    rmSync(binDir, { recursive: true, force: true })
  })

  const run = () => {
    const result = spawnSync(process.execPath, [bin, handler, '--open'], { encoding: 'utf-8', env: { ...process.env, PATH: binDir } })
    saved = /^Saved: (.+)$/m.exec(result.stdout)?.[1]
    return result
  }

  it('prints Saved, then a warning, when xdg-open is missing', () => {
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(saved && existsSync(saved), result.stdout)
    assert.doesNotMatch(result.stdout, /Opened/)
    assert.match(result.stderr, /Warning: could not open a browser \(xdg-open not found\)/)
  })

  it('prints the same when xdg-open exits with an error', () => {
    const script = resolve(binDir, 'xdg-open')
    writeFileSync(script, '#!/bin/sh\necho "no method available" >&2\nexit 3\n')
    chmodSync(script, 0o755)
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(saved && existsSync(saved), result.stdout)
    assert.match(result.stderr, /could not open a browser \(no method available\)/)
  })

  it('prints no warning when xdg-open succeeds', () => {
    const script = resolve(binDir, 'xdg-open')
    writeFileSync(script, '#!/bin/sh\nexit 0\n')
    chmodSync(script, 0o755)
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(saved, result.stdout)
    assert.equal(result.stderr, '')
  })
})
