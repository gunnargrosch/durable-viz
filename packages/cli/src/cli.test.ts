import { describe, it, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { FAKE_IMAGE_BYTES, writeFakeBrowser } from './test-helpers.js'

// The tests run from dist-test, next to the built CLI and the repository's examples.
const bin = resolve(__dirname, '../dist/bin.cjs')
const handler = resolve(__dirname, '../../../examples/order-workflow.ts')
const onWindows = process.platform === 'win32'

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, DURABLE_VIZ_BROWSER: '', ...env },
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('durable-viz --image', { skip: onWindows }, () => {
  const fake = writeFakeBrowser()
  after(() => rmSync(fake.dir, { recursive: true, force: true }))
  let out: string

  beforeEach(() => { out = mkdtempSync(resolve(tmpdir(), 'dv-cli-')) })
  afterEach(() => { rmSync(out, { recursive: true, force: true }) })

  it('writes a PNG and builds a page that exports PNG', () => {
    const target = resolve(out, 'order.png')
    const result = run([handler, '--image', target], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), `Wrote PNG: ${target}`)
    assert.deepEqual(readFileSync(target), FAKE_IMAGE_BYTES)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /exportImage\(\);/)
    assert.match(page, /await renderPng\(\)/)
    assert.doesNotMatch(page, /btoa\(unescape/)
  })

  it('builds a page that exports SVG for a .svg path', () => {
    const target = resolve(out, 'order.svg')
    const result = run([handler, '--image', target], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /exportImage\(\);/)
    assert.match(page, /btoa\(unescape/)
    assert.doesNotMatch(page, /await renderPng\(\)\)\.replace/)
  })

  it('passes the direction on to the diagram', () => {
    run([handler, '-d', 'LR', '--image', resolve(out, 'order.png')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.match(readFileSync(fake.pageCopy, 'utf-8'), /^graph LR/m)
    run([handler, '--image', resolve(out, 'order.png')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.match(readFileSync(fake.pageCopy, 'utf-8'), /^graph TD/m)
  })

  it('builds the page with the scale and background that were asked for', () => {
    const result = run([handler, '--image', resolve(out, 'order.png'), '--scale', '2', '--transparent'], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /const PNG_SCALE = 2;/)
    assert.match(page, /const TRANSPARENT = true;/)
    run([handler, '--image', resolve(out, 'order.png')], { DURABLE_VIZ_BROWSER: fake.path })
    const defaults = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(defaults, /const PNG_SCALE = 4;/)
    assert.match(defaults, /const TRANSPARENT = false;/)
  })

  it('passes --theme to the browser, and extra flags from DURABLE_VIZ_BROWSER_ARGS', () => {
    const result = run([handler, '--image', resolve(out, 'order.svg'), '--theme', 'dark'], { DURABLE_VIZ_BROWSER: fake.path, DURABLE_VIZ_BROWSER_ARGS: '--no-sandbox' })
    assert.equal(result.code, 0, result.stderr)
    const args = readFileSync(fake.argsFile, 'utf-8').split('\n')
    assert.ok(args.includes('--blink-settings=preferredColorScheme=0'))
    assert.ok(args.includes('--no-sandbox'))
  })

  it('tells the user how to get past Chrome refusing to run as root', () => {
    const result = run([handler, '--image', resolve(out, 'order.png')], { DURABLE_VIZ_BROWSER: fake.path, FAKE_MODE: 'sandbox' })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Running as root without --no-sandbox/)
    assert.match(result.stderr, /DURABLE_VIZ_BROWSER_ARGS=--no-sandbox/)
  })

  it('exits with 1 for options that do not fit --image, before starting a browser', () => {
    const cases: Array<[string[], RegExp]> = [
      [['--image', resolve(out, 'a.svg'), '--scale', '2'], /--scale only applies to \.png/],
      [['--image', resolve(out, 'a.png'), '--scale', '99'], /--scale must be a number from 0\.5 to 8/],
      [['--image', resolve(out, 'a.png'), '--theme', 'blue'], /--theme must be light or dark/],
      [['--theme', 'dark'], /--theme only works with --image/],
      [['--scale', '2'], /--scale only works with --image/],
      [['--transparent'], /--transparent only works with --image/],
    ]
    for (const [args, message] of cases) {
      const result = run([handler, ...args], { DURABLE_VIZ_BROWSER: fake.path })
      assert.equal(result.code, 1, args.join(' '))
      assert.match(result.stderr, message)
    }
  })

  it('puts the OTel badge in the label of the image, and the file and language with --label', () => {
    const otel = resolve(__dirname, '../../../examples/order-workflow-otel.ts')
    const plain = run([otel, '--image', resolve(out, 'a.png')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(plain.code, 0, plain.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /let imageLabelData = \{"rows":\[\[\{"text":"OTel: invocation","style":"badge"\}\]\],"parts":\{"file":"order-workflow-otel\.ts","language":"TypeScript"\}\};/)
    assert.match(page, /let imageLabelShow = \[\];/)
    for (const [args, show] of [[['--label', 'language'], '["language"]'], [['--label'], '["file","language"]']] as const) {
      const labelled = run([otel, '--image', resolve(out, 'b.png'), ...args], { DURABLE_VIZ_BROWSER: fake.path })
      assert.equal(labelled.code, 0, labelled.stderr)
      assert.ok(readFileSync(fake.pageCopy, 'utf-8').includes(`let imageLabelShow = ${show};`), args.join(' '))
    }
  })

  it('offers the file name and language in a Label menu next to Save PNG, with the --label choice selected', () => {
    const result = run([handler, '--image', resolve(out, 'a.png'), '--label', 'file'], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /<select id="image-label"[^>]*><option value="">No file label<\/option><option value="file" selected>Label: file name<\/option><option value="language">Label: language<\/option><option value="file,language">Label: file and language<\/option><\/select>\s*<button id="download-png">/)
    // The chosen parts are previewed in the title, where the OTel badge is.
    assert.match(page, /<h1>durable-viz: <span>[^<]*<\/span><span id="label-preview"><\/span>/)
    assert.match(page, /showLabelPreview\(\);/)
  })

  it('draws no label and offers no menu for a run with no handler file', () => {
    const history = resolve(__dirname, '../../runtime/test-fixtures/histories/ts-order-workflow.standard.json')
    const result = run(['--history', history, '--image', resolve(out, 'a.png')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.doesNotMatch(page, /id="image-label"/)
    assert.match(page, /let imageLabelData = \{"rows":\[\[\{"text":"[^"]+","style":"strong"\}/)
  })

  it('puts the run in the label of a run image', () => {
    const history = resolve(__dirname, '../../runtime/test-fixtures/histories/ts-try-blocks.rethrow.json')
    const tryBlocks = resolve(__dirname, '../../../examples/try-blocks.ts')
    const result = run([tryBlocks, '--history', history, '--image', resolve(out, 'a.png')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 0, result.stderr)
    const page = readFileSync(fake.pageCopy, 'utf-8')
    assert.match(page, /\{"text":"FAILED","style":"status","status":"FAILED"\}/)
    assert.match(page, /\{"text":"Mail service down","style":"error"\}/)
  })

  it('exits with 1 for a --label that would do nothing or is unknown', () => {
    const history = resolve(__dirname, '../../runtime/test-fixtures/histories/ts-try-blocks.rethrow.json')
    const cases: Array<[string[], RegExp]> = [
      [[handler, '--label', 'file'], /--label only changes an image, so it needs --image or --open/],
      [[handler, '--image', resolve(out, 'a.png'), '--label', 'path'], /--label takes file and language, not path/],
      [['--history', history, '--image', resolve(out, 'a.png'), '--label', 'file'], /--label shows the handler file, so it needs a handler file/],
    ]
    for (const [args, message] of cases) {
      const result = run(args, { DURABLE_VIZ_BROWSER: fake.path })
      assert.equal(result.code, 1, args.join(' '))
      assert.match(result.stderr, message)
    }
  })

  it('exits with 1 and writes nothing when the browser fails', () => {
    const target = resolve(out, 'order.png')
    const result = run([handler, '--image', target], { DURABLE_VIZ_BROWSER: fake.path, FAKE_MODE: 'crash' })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /The browser failed/)
    assert.equal(existsSync(target), false)
  })

  it('exits with 1 for an unsupported extension, before starting a browser', () => {
    const result = run([handler, '--image', resolve(out, 'order.jpg')], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /\.png or \.svg/)
  })

  it('exits with 1 when combined with --json', () => {
    const result = run([handler, '--image', resolve(out, 'order.png'), '--json'], { DURABLE_VIZ_BROWSER: fake.path })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /--image and --json/)
  })

  it('exits with 1 when DURABLE_VIZ_BROWSER points to nothing', () => {
    const result = run([handler, '--image', resolve(out, 'order.png')], { DURABLE_VIZ_BROWSER: resolve(out, 'nope') })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /does not exist/)
  })

  it('still prints Mermaid when --image is not given', () => {
    const result = run([handler])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /^graph TD/m)
  })
})

// Needs a real browser and network access to the Mermaid CDN. Run with DURABLE_VIZ_BROWSER set.
describe('durable-viz --image with a real browser', { skip: !process.env.DURABLE_VIZ_BROWSER || onWindows }, () => {
  it('writes a PNG and an SVG', () => {
    const out = mkdtempSync(resolve(tmpdir(), 'dv-real-'))
    try {
      for (const name of ['order.png', 'order.svg']) {
        execFileSync(process.execPath, [bin, handler, '--image', resolve(out, name)], { env: process.env })
      }
      const png = readFileSync(resolve(out, 'order.png'))
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      // The IHDR chunk holds the size. A diagram with nine operations is far bigger than a blank canvas.
      assert.ok(png.readUInt32BE(16) > 300 && png.readUInt32BE(20) > 300, `PNG is ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`)
      assert.ok(png.length > 20_000, `PNG is only ${png.length} bytes`)
      const svg = readFileSync(resolve(out, 'order.svg'), 'utf-8')
      assert.match(svg, /^<svg /)
      for (const label of ['validate-order', 'check-inventory', 'reserve-payment', 'manager-approval', 'fulfill-order']) {
        assert.ok(svg.includes(label), `the SVG has no "${label}" node`)
      }

      // Light and dark draw on different backgrounds, and --transparent draws on none.
      const background = (name: string, ...extra: string[]) => {
        execFileSync(process.execPath, [bin, handler, '--image', resolve(out, name), ...extra], { env: process.env })
        return /<rect x="-24" y="-24"[^>]*fill="([^"]*)"/.exec(readFileSync(resolve(out, name), 'utf-8'))?.[1]
      }
      assert.equal(background('light.svg', '--theme', 'light'), 'rgb(255, 255, 255)')
      assert.equal(background('dark.svg', '--theme', 'dark'), 'rgb(15, 23, 42)')
      assert.equal(background('clear.svg', '--transparent'), undefined)

      // A machine set to dark mode still gets the documented default, light.
      const darkMachine = { ...process.env, DURABLE_VIZ_BROWSER_ARGS: '--force-dark-mode' }
      execFileSync(process.execPath, [bin, handler, '--image', resolve(out, 'default.svg')], { env: darkMachine })
      assert.equal(/<rect x="-24" y="-24"[^>]*fill="([^"]*)"/.exec(readFileSync(resolve(out, 'default.svg'), 'utf-8'))?.[1], 'rgb(255, 255, 255)')

      // --scale sets the pixel size: half the scale, half the pixels, give or take a rounding pixel.
      execFileSync(process.execPath, [bin, handler, '--image', resolve(out, 'half.png'), '--scale', '2'], { env: process.env })
      const half = readFileSync(resolve(out, 'half.png'))
      assert.ok(Math.abs(half.readUInt32BE(16) * 2 - png.readUInt32BE(16)) <= 2, `${half.readUInt32BE(16)} against ${png.readUInt32BE(16)}`)
      assert.ok(Math.abs(half.readUInt32BE(20) * 2 - png.readUInt32BE(20)) <= 2)
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })
})

describe('durable-viz Mermaid and option values', () => {
  it('prints Mermaid without click callbacks, which do nothing in Markdown', () => {
    const { code, stdout } = run([handler])
    assert.equal(code, 0)
    assert.match(stdout, /^graph TD/)
    assert.doesNotMatch(stdout, /click |onNodeClick/)
  })

  it('rejects an empty option value instead of ignoring the option', () => {
    // An unset shell variable, as in --durable-execution-arn "$ARN", reads as an empty string.
    for (const args of [
      [handler, '--durable-execution-arn', ''],
      [handler, '--function', ''],
      [handler, '--history', ''],
      ['', '--image', 'out.png'],
    ]) {
      const { code, stdout, stderr } = run(args)
      assert.equal(code, 1, args.join(' '))
      assert.equal(stdout, '')
      assert.match(stderr, /empty string/)
    }
  })

  it('rejects an option given in place of a value', () => {
    for (const [args, message] of [
      [[handler, '--image', '--theme', 'dark'], /--image needs a value, not the option --theme/],
      [['--function', '--status', 'FAILED'], /--function needs a value, not the option --status/],
      [[handler, '--history', '--profile', 'dev'], /--history needs a value, not the option --profile/],
      [[handler, '-d', '-i', 'out.png'], /-d needs a value, not the option -i/],
    ] as [string[], RegExp][]) {
      const { code, stdout, stderr } = run(args)
      assert.equal(code, 1, args.join(' '))
      assert.equal(stdout, '')
      assert.match(stderr, message)
    }
  })
})
