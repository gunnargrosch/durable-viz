import { describe, it, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { NoImageError, browserArgsFromEnv, browserFailureMessage, decodeEntities, exportImage, extractExport, findBrowser, imageFormatFor, parseImageOptions, themeFlag, type ImageOptions } from './image.js'
import { UsageError } from './platform.js'
import { FAKE_IMAGE_BYTES, writeFakeBrowser } from './test-helpers.js'

const onWindows = process.platform === 'win32'
const PNG: ImageOptions = { format: 'png', scale: 4, transparent: false, theme: 'light' }
const SVG: ImageOptions = { format: 'svg', scale: 4, transparent: false, theme: 'light' }

describe('imageFormatFor', () => {
  it('reads the format from the extension', () => {
    assert.equal(imageFormatFor('diagram.png'), 'png')
    assert.equal(imageFormatFor('out/diagram.svg'), 'svg')
  })

  it('ignores the case of the extension', () => {
    assert.equal(imageFormatFor('DIAGRAM.PNG'), 'png')
  })

  it('rejects other extensions and a missing one', () => {
    assert.throws(() => imageFormatFor('diagram.jpg'), UsageError)
    assert.throws(() => imageFormatFor('diagram'), /ending in \.png or \.svg/)
  })
})

describe('extractExport', () => {
  it('decodes the base64 in the export element', () => {
    const dom = `<html><body><pre id="durable-viz-export">${FAKE_IMAGE_BYTES.toString('base64')}\n</pre></body></html>`
    assert.deepEqual(extractExport(dom), FAKE_IMAGE_BYTES)
  })

  it('throws the error the page reported', () => {
    const dom = '<pre id="durable-viz-export" data-error="The diagram did not render."></pre>'
    assert.throws(() => extractExport(dom), /The diagram did not render\./)
  })

  it('decodes the escaping the browser adds to the error message', () => {
    const dom = '<pre id="durable-viz-export" data-error="Can\'t draw &quot;a&quot; &lt;b&gt; &amp; c"></pre>'
    assert.throws(() => extractExport(dom), (err: Error) => err.message === 'Can\'t draw "a" <b> & c')
  })

  it('throws when the page produced nothing, as an error that can be tried again', () => {
    assert.throws(() => extractExport('<html><body></body></html>'), NoImageError)
    assert.throws(() => extractExport('<html><body></body></html>'), /did not produce an image/)
    assert.throws(() => extractExport('<pre id="durable-viz-export" data-error="x"></pre>'), (err: Error) => !(err instanceof NoImageError))
  })
})

describe('decodeEntities', () => {
  it('decodes named and numeric entities in one pass', () => {
    assert.equal(decodeEntities('&quot;x&quot; &lt;y&gt; &amp; &#39;z&#39; &#x41;'), '"x" <y> & \'z\' A')
    assert.equal(decodeEntities('&amp;quot;'), '&quot;')
    assert.equal(decodeEntities('plain text'), 'plain text')
  })
})

describe('findBrowser', { skip: onWindows }, () => {
  const saved = { browser: process.env.DURABLE_VIZ_BROWSER, path: process.env.PATH }
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'dv-path-'))
    delete process.env.DURABLE_VIZ_BROWSER
  })

  afterEach(() => {
    if (saved.browser === undefined) delete process.env.DURABLE_VIZ_BROWSER
    else process.env.DURABLE_VIZ_BROWSER = saved.browser
    process.env.PATH = saved.path
    rmSync(dir, { recursive: true, force: true })
  })

  it('prefers DURABLE_VIZ_BROWSER', () => {
    const file = resolve(dir, 'my-browser')
    writeFileSync(file, '')
    process.env.DURABLE_VIZ_BROWSER = file
    assert.equal(findBrowser(), file)
  })

  it('fails when DURABLE_VIZ_BROWSER points to nothing', () => {
    process.env.DURABLE_VIZ_BROWSER = resolve(dir, 'nope')
    assert.throws(() => findBrowser(), /does not exist/)
  })

  it('finds chrome.exe and msedge.exe on a Windows PATH, where the name has an extension', () => {
    const file = resolve(dir, 'msedge.exe')
    writeFileSync(file, '')
    process.env.PATH = dir
    assert.equal(findBrowser('win32'), file)
    assert.notEqual(findBrowser('linux'), file)
  })

  it('skips a file on PATH that is not executable, and a directory with the name of a browser', () => {
    const first = resolve(dir, 'first')
    const second = resolve(dir, 'second')
    mkdirSync(first)
    mkdirSync(second)
    writeFileSync(resolve(first, 'google-chrome'), '')
    chmodSync(resolve(first, 'google-chrome'), 0o644)
    mkdirSync(resolve(first, 'chromium'))
    const real = resolve(second, 'chromium')
    writeFileSync(real, '')
    chmodSync(real, 0o755)
    process.env.PATH = `${first}:${second}`
    assert.equal(findBrowser(), real)
  })

  it('finds a known browser name on PATH', () => {
    const file = resolve(dir, 'chromium')
    writeFileSync(file, '')
    chmodSync(file, 0o755)
    process.env.PATH = dir
    assert.equal(findBrowser(), file)
  })
})

describe('exportImage', { skip: onWindows }, () => {
  const saved = { browser: process.env.DURABLE_VIZ_BROWSER, mode: process.env.FAKE_MODE }
  const fake = writeFakeBrowser()
  after(() => rmSync(fake.dir, { recursive: true, force: true }))
  let out: string
  let logged: string[]
  let warned: string[]
  const originalLog = console.log
  const originalError = console.error
  const calls = () => (existsSync(fake.callsFile) ? readFileSync(fake.callsFile, 'utf-8').trim().split('\n').length : 0)

  // The profile directory the browser was given lives inside the work directory the CLI created.
  const workDirOfLastRun = () => {
    const arg = readFileSync(fake.argsFile, 'utf-8').split('\n').find((a) => a.startsWith('--user-data-dir='))
    assert.ok(arg)
    return dirname(arg.slice('--user-data-dir='.length))
  }

  beforeEach(() => {
    process.env.DURABLE_VIZ_BROWSER = fake.path
    delete process.env.FAKE_MODE
    out = mkdtempSync(resolve(tmpdir(), 'dv-out-'))
    logged = []
    warned = []
    rmSync(fake.callsFile, { force: true })
    console.log = (...args: unknown[]) => { logged.push(args.join(' ')) }
    console.error = (...args: unknown[]) => { warned.push(args.join(' ')) }
  })

  afterEach(() => {
    console.log = originalLog
    console.error = originalError
    if (saved.browser === undefined) delete process.env.DURABLE_VIZ_BROWSER
    else process.env.DURABLE_VIZ_BROWSER = saved.browser
    if (saved.mode === undefined) delete process.env.FAKE_MODE
    else process.env.FAKE_MODE = saved.mode
    rmSync(out, { recursive: true, force: true })
  })

  it('writes the image the page produced and reports the path', async () => {
    const target = resolve(out, 'diagram.png')
    await exportImage('<html>page</html>', target, PNG)
    assert.deepEqual(readFileSync(target), FAKE_IMAGE_BYTES)
    assert.deepEqual(logged, [`Wrote PNG: ${target}`])
  })

  it('creates missing directories for the output file', async () => {
    const target = resolve(out, 'a/b/diagram.svg')
    await exportImage('<html>page</html>', target, SVG)
    assert.ok(existsSync(target))
    assert.match(logged[0], /^Wrote SVG: /)
  })

  it('runs the browser headless with a private profile on the page file', async () => {
    await exportImage('<html>page</html>', resolve(out, 'd.png'), PNG)
    const args = readFileSync(fake.argsFile, 'utf-8').trim().split('\n')
    assert.ok(args.includes('--headless'))
    assert.ok(args.includes('--dump-dom'))
    assert.ok(args.some((a) => a.startsWith('--virtual-time-budget=')))
    assert.ok(args.some((a) => a.startsWith('--user-data-dir=') && a.includes('durable-viz-')))
    assert.match(args[args.length - 1], /^file:\/\/.*page\.html$/)
    assert.equal(readFileSync(fake.pageCopy, 'utf-8'), '<html>page</html>')
  })

  it('removes its temporary directory after success and after failure', async () => {
    await exportImage('<html></html>', resolve(out, 'd.png'), PNG)
    assert.equal(existsSync(workDirOfLastRun()), false)
    process.env.FAKE_MODE = 'error'
    await assert.rejects(exportImage('<html></html>', resolve(out, 'e.png'), PNG))
    assert.equal(existsSync(workDirOfLastRun()), false)
  })

  it('reports an error from the page and writes no file', async () => {
    process.env.FAKE_MODE = 'error'
    const target = resolve(out, 'd.png')
    await assert.rejects(exportImage('<html></html>', target, PNG), /The diagram did not render\./)
    assert.equal(existsSync(target), false)
  })

  it('tries once more when the page produced no image, and keeps stdout to the Wrote line', async () => {
    process.env.FAKE_MODE = 'missing-once'
    const target = resolve(out, 'd.png')
    await exportImage('<html>page</html>', target, PNG)
    assert.equal(calls(), 2)
    assert.deepEqual(readFileSync(target), FAKE_IMAGE_BYTES)
    assert.deepEqual(logged, [`Wrote PNG: ${target}`])
    assert.deepEqual(warned, ['The browser produced no image. Trying once more.'])
    assert.ok(readFileSync(fake.argsFile, 'utf-8').includes('profile-2'), 'the second try gets a fresh browser profile')
  })

  it('gives up after the second try when the page never produces an image', async () => {
    process.env.FAKE_MODE = 'missing'
    const target = resolve(out, 'd.png')
    await assert.rejects(exportImage('<html></html>', target, PNG), /did not produce an image/)
    assert.equal(calls(), 2)
    assert.equal(existsSync(target), false)
  })

  it('does not try again after a page error or a browser crash, which would fail the same way', async () => {
    for (const mode of ['error', 'crash']) {
      rmSync(fake.callsFile, { force: true })
      process.env.FAKE_MODE = mode
      await assert.rejects(exportImage('<html></html>', resolve(out, 'd.png'), PNG))
      assert.equal(calls(), 1, mode)
    }
    assert.deepEqual(warned, [])
  })

  it('reports a page that produced nothing', async () => {
    process.env.FAKE_MODE = 'missing'
    await assert.rejects(exportImage('<html></html>', resolve(out, 'd.png'), PNG), /did not produce an image/)
  })

  it('passes the theme flag and the flags from DURABLE_VIZ_BROWSER_ARGS to the browser, before the page', async () => {
    const before = process.env.DURABLE_VIZ_BROWSER_ARGS
    process.env.DURABLE_VIZ_BROWSER_ARGS = '--no-sandbox --disable-dev-shm-usage'
    try {
      await exportImage('<html>page</html>', resolve(out, 'd.png'), { ...PNG, theme: 'dark' })
    } finally {
      if (before === undefined) delete process.env.DURABLE_VIZ_BROWSER_ARGS
      else process.env.DURABLE_VIZ_BROWSER_ARGS = before
    }
    const args = readFileSync(fake.argsFile, 'utf-8').trim().split('\n')
    assert.ok(args.includes('--blink-settings=preferredColorScheme=0'))
    assert.ok(args.includes('--no-sandbox'))
    assert.ok(args.includes('--disable-dev-shm-usage'))
    assert.ok(args.indexOf('--no-sandbox') < args.indexOf('--dump-dom'))
  })

  it('passes the light theme when no theme was asked for, so the setting of the machine does not decide', async () => {
    await exportImage('<html>page</html>', resolve(out, 'd.png'), PNG)
    assert.ok(readFileSync(fake.argsFile, 'utf-8').split('\n').includes('--blink-settings=preferredColorScheme=1'))
  })

  it('puts the theme flag after DURABLE_VIZ_BROWSER_ARGS, because Chrome keeps the last one', async () => {
    const before = process.env.DURABLE_VIZ_BROWSER_ARGS
    process.env.DURABLE_VIZ_BROWSER_ARGS = '--blink-settings=preferredColorScheme=0'
    try {
      await exportImage('<html>page</html>', resolve(out, 'd.png'), PNG)
    } finally {
      if (before === undefined) delete process.env.DURABLE_VIZ_BROWSER_ARGS
      else process.env.DURABLE_VIZ_BROWSER_ARGS = before
    }
    const args = readFileSync(fake.argsFile, 'utf-8').trim().split('\n')
    const schemes = args.filter((arg) => arg.startsWith('--blink-settings='))
    assert.equal(schemes.at(-1), '--blink-settings=preferredColorScheme=1')
  })

  it('reports a browser that crashes, with its first stderr line', async () => {
    process.env.FAKE_MODE = 'crash'
    await assert.rejects(exportImage('<html></html>', resolve(out, 'd.png'), PNG), /The browser failed: Fatal: no display/)
  })
})

describe('parseImageOptions', () => {
  it('returns nothing without --image', () => {
    assert.equal(parseImageOptions({}), undefined)
  })

  it('reads the format from the extension and fills in the defaults, with light as the theme', () => {
    assert.deepEqual(parseImageOptions({ image: 'a.png' }), { format: 'png', scale: 4, transparent: false, theme: 'light' })
    assert.deepEqual(parseImageOptions({ image: 'a.svg' }), { format: 'svg', scale: 4, transparent: false, theme: 'light' })
  })

  it('reads theme, scale and transparent', () => {
    assert.deepEqual(
      parseImageOptions({ image: 'a.png', theme: 'dark', scale: '2', transparent: true }),
      { format: 'png', scale: 2, transparent: true, theme: 'dark' },
    )
    assert.equal(parseImageOptions({ image: 'a.svg', theme: 'light', transparent: true })?.theme, 'light')
  })

  it('rejects a bad theme and a scale that is not a number from 0.5 to 8', () => {
    assert.throws(() => parseImageOptions({ image: 'a.png', theme: 'blue' }), /--theme must be light or dark, not blue/)
    for (const scale of ['abc', '0', '0.4', '8.5', '20', '-1', 'Infinity']) {
      assert.throws(() => parseImageOptions({ image: 'a.png', scale }), /--scale must be a number from 0.5 to 8/, scale)
    }
    assert.equal(parseImageOptions({ image: 'a.png', scale: '0.5' })?.scale, 0.5)
    assert.equal(parseImageOptions({ image: 'a.png', scale: '8' })?.scale, 8)
  })

  it('rejects a scale for SVG, which has no pixel size', () => {
    assert.throws(() => parseImageOptions({ image: 'a.svg', scale: '2' }), /--scale only applies to \.png/)
  })

  it('rejects options that need --image when there is none', () => {
    assert.throws(() => parseImageOptions({ theme: 'dark' }), /--theme only works with --image/)
    assert.throws(() => parseImageOptions({ scale: '2' }), /--scale only works with --image/)
    assert.throws(() => parseImageOptions({ transparent: true }), /--transparent only works with --image/)
  })
})

describe('browser flags', () => {
  it('turns a theme into Blink\'s color scheme setting, where 0 is dark and 1 is light', () => {
    assert.equal(themeFlag('dark'), '--blink-settings=preferredColorScheme=0')
    assert.equal(themeFlag('light'), '--blink-settings=preferredColorScheme=1')
  })

  it('splits DURABLE_VIZ_BROWSER_ARGS on whitespace', () => {
    assert.deepEqual(browserArgsFromEnv({ DURABLE_VIZ_BROWSER_ARGS: '--no-sandbox  --disable-dev-shm-usage\n' }), ['--no-sandbox', '--disable-dev-shm-usage'])
    assert.deepEqual(browserArgsFromEnv({}), [])
    assert.deepEqual(browserArgsFromEnv({ DURABLE_VIZ_BROWSER_ARGS: '   ' }), [])
  })

  it('explains the sandbox failure that root and containers cause', () => {
    const stderr = '[1:1:0101/000000.000000:ERROR:zygote_host_impl_linux.cc(90)] Running as root without --no-sandbox is not supported.\nmore'
    const message = browserFailureMessage(stderr, 'Command failed', [])
    assert.match(message, /^The browser failed: \[1:1:0101\/000000\.000000:ERROR:zygote_host_impl_linux\.cc\(90\)\] Running as root without --no-sandbox/)
    assert.match(message, /DURABLE_VIZ_BROWSER_ARGS=--no-sandbox/)
  })

  it('does not suggest --no-sandbox when it is already set, or for other failures', () => {
    assert.doesNotMatch(browserFailureMessage('sandbox error', 'x', ['--no-sandbox']), /DURABLE_VIZ_BROWSER_ARGS/)
    assert.equal(browserFailureMessage('', 'Command failed: chrome', []), 'The browser failed: Command failed: chrome')
    assert.equal(browserFailureMessage('Fatal: no display\nsecond line', 'x', []), 'The browser failed: Fatal: no display')
  })
})
