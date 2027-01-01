import { resolve, extname, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, accessSync, statSync, constants } from 'node:fs'
import { execSync, execFile } from 'node:child_process'
import { UsageError, getTempDir, isWSL } from './platform.js'

export type ImageFormat = 'png' | 'svg'

/** What `--image` was asked to draw. */
export interface ImageOptions {
  format: ImageFormat
  /** Pixels per diagram unit in a PNG. Ignored for SVG. */
  scale: number
  /** Leave the background out, so the image sits on whatever it is placed on. */
  transparent: boolean
  /**
   * Draw in the light or dark colors. Always set: the page follows the color scheme the browser
   * reports, so without a flag a machine set to dark mode would draw a dark image.
   */
  theme: 'light' | 'dark'
}

export const DEFAULT_PNG_SCALE = 4
const MIN_SCALE = 0.5
const MAX_SCALE = 8

/** The command-line values that shape an image. */
export interface ImageCliOptions {
  image?: string
  theme?: string
  scale?: string
  transparent?: boolean
}

/**
 * Check `--image` and the options that only make sense with it, and return what to draw. Returns
 * undefined without `--image`. A flag that would be ignored is an error, so a script learns that
 * its command did not do what it asked.
 */
export function parseImageOptions(raw: ImageCliOptions): ImageOptions | undefined {
  if (!raw.image) {
    for (const [name, value] of [['theme', raw.theme], ['scale', raw.scale], ['transparent', raw.transparent]] as const) {
      if (value !== undefined && value !== false) throw new UsageError(`--${name} only works with --image.`)
    }
    return undefined
  }
  const format = imageFormatFor(raw.image)
  if (raw.theme !== undefined && raw.theme !== 'light' && raw.theme !== 'dark') {
    throw new UsageError(`--theme must be light or dark, not ${raw.theme}.`)
  }
  let scale = DEFAULT_PNG_SCALE
  if (raw.scale !== undefined) {
    if (format === 'svg') throw new UsageError('--scale only applies to .png output. An SVG has no pixel size.')
    scale = Number(raw.scale)
    if (!Number.isFinite(scale) || scale < MIN_SCALE || scale > MAX_SCALE) {
      throw new UsageError(`--scale must be a number from ${MIN_SCALE} to ${MAX_SCALE}, not ${raw.scale}.`)
    }
  }
  return { format, scale, transparent: Boolean(raw.transparent), theme: raw.theme === 'dark' ? 'dark' : 'light' }
}

/** The browser flag that picks the color scheme a page sees. In Blink's setting, 0 is dark and 1 is light. */
export function themeFlag(theme: 'light' | 'dark'): string {
  return `--blink-settings=preferredColorScheme=${theme === 'dark' ? 0 : 1}`
}

/** Extra browser flags from `DURABLE_VIZ_BROWSER_ARGS`, split on whitespace. There is no quoting. */
export function browserArgsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.DURABLE_VIZ_BROWSER_ARGS ?? '').split(/\s+/).filter(Boolean)
}

/** Why a browser that produced no page failed, with a way out for the failures that agents meet most. */
export function browserFailureMessage(stderr: string, fallback: string, extraArgs: string[]): string {
  const reason = (stderr || fallback).trim().split('\n')[0]
  const sandbox = /sandbox/i.test(stderr) && !extraArgs.includes('--no-sandbox')
  return `The browser failed: ${reason}` + (sandbox
    ? '\nChrome could not start its sandbox, which happens when it runs as root or in a container. If you trust this environment, set DURABLE_VIZ_BROWSER_ARGS=--no-sandbox and run again.'
    : '')
}

export function imageFormatFor(path: string): ImageFormat {
  const ext = extname(path).toLowerCase()
  if (ext === '.png') return 'png'
  if (ext === '.svg') return 'svg'
  throw new UsageError(`--image needs a path ending in .png or .svg, not ${path}.`)
}

/**
 * A file on PATH that can be started: a regular file, and on Linux and macOS one with an execute bit.
 * A data file or a directory named `chrome` earlier on PATH must not hide the real browser.
 */
function isRunnableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Find a Chromium-based browser that can run headless: DURABLE_VIZ_BROWSER first, then the usual install locations. */
export function findBrowser(platform: NodeJS.Platform = process.platform): string | undefined {
  const fromEnv = process.env.DURABLE_VIZ_BROWSER
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`DURABLE_VIZ_BROWSER points to ${fromEnv}, which does not exist.`)
    return fromEnv
  }
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'microsoft-edge', 'microsoft-edge-stable', 'msedge']
  // On Windows a program on PATH has an .exe extension that the bare name leaves out.
  const onPath = platform === 'win32' ? names.flatMap((name) => [`${name}.exe`, name]) : names
  const fixed = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].flatMap((v) => {
      const base = process.env[v]
      return base ? [`${base}\\Google\\Chrome\\Application\\chrome.exe`, `${base}\\Microsoft\\Edge\\Application\\msedge.exe`] : []
    }),
    '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
    '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
  ]
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  for (const name of onPath) {
    for (const dir of dirs) {
      const candidate = resolve(dir, name)
      if (isRunnableFile(candidate, platform)) return candidate
    }
  }
  return fixed.find((p) => existsSync(p))
}

/** Undo the escaping a browser applies to an attribute value in the DOM it dumps. One pass, so `&amp;quot;` gives `&quot;`. */
export function decodeEntities(text: string): string {
  const named: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" }
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(quot|amp|lt|gt|apos));/gi, (_, dec?: string, hex?: string, name?: string) =>
    name ? named[name.toLowerCase()] : String.fromCodePoint(dec ? Number(dec) : parseInt(hex as string, 16)))
}

/** Read the image the page put in the dumped DOM. Throws the page's own error when the export failed. */
/**
 * The page never ran its export. That happens when the Mermaid module from the CDN doesn't load,
 * which is often a one-off network failure, so exportImage tries once more.
 */
export class NoImageError extends Error {}

export function extractExport(dom: string): Buffer {
  const match = /<pre id="durable-viz-export"([^>]*)>([^<]*)<\/pre>/.exec(dom)
  if (!match) throw new NoImageError('The browser did not produce an image. Check that it can reach cdn.jsdelivr.net, which serves Mermaid.')
  const errorAttr = /data-error="([^"]*)"/.exec(match[1])
  if (errorAttr) throw new Error(decodeEntities(errorAttr[1]))
  return Buffer.from(match[2].trim(), 'base64')
}

/** Render the page in a headless browser and write the diagram to an image file. */
export async function exportImage(html: string, outPath: string, image: ImageOptions): Promise<void> {
  const browser = findBrowser()
  if (!browser) {
    throw new Error('--image needs Chrome, Edge or Chromium. Install one, or set DURABLE_VIZ_BROWSER to its path.')
  }
  const extraArgs = browserArgsFromEnv()
  const workDir = mkdtempSync(resolve(getTempDir(), 'durable-viz-'))
  try {
    const pagePath = resolve(workDir, 'page.html')
    writeFileSync(pagePath, html)
    const windowsBrowser = browser.toLowerCase().endsWith('.exe')
    const toBrowserPath = (p: string) => (windowsBrowser && isWSL() ? execSync(`wslpath -w ${JSON.stringify(p)}`).toString().trim() : p)
    // Encode the path, so a temp directory with a space, # or % in it still loads.
    const pageUrl = windowsBrowser && isWSL() ? `file:///${encodeURI(toBrowserPath(pagePath).replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')}` : pathToFileURL(pagePath).href
    const render = (attempt: number) => new Promise<string>((done, fail) => {
      execFile(
        browser,
        [
          '--headless',
          '--disable-gpu',
          '--hide-scrollbars',
          '--no-first-run',
          `--user-data-dir=${toBrowserPath(resolve(workDir, `profile-${attempt}`))}`,
          '--virtual-time-budget=30000',
          ...extraArgs,
          // After the extra flags: Chrome keeps the last --blink-settings, so --theme always wins.
          themeFlag(image.theme),
          '--dump-dom',
          pageUrl,
        ],
        { maxBuffer: 512 * 1024 * 1024, timeout: 90_000 },
        (error, out, stderr) => {
          if (error?.killed) fail(new Error('The browser took more than 90 seconds and was stopped.'))
          else if (error && !out) fail(new Error(browserFailureMessage(stderr, error.message, extraArgs)))
          else done(out)
        },
      )
    })
    let data: Buffer
    try {
      data = extractExport(await render(1))
    } catch (error) {
      // Only a page that produced nothing is tried again. A page error, a crash and the
      // timeout would fail the same way a second time.
      if (!(error instanceof NoImageError)) throw error
      console.error('The browser produced no image. Trying once more.')
      data = extractExport(await render(2))
    }
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(outPath, data)
    console.log(`Wrote ${image.format.toUpperCase()}: ${resolve(outPath)}`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
