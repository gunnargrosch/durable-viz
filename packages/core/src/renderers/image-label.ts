/**
 * The label drawn above the diagram in an exported image (`--image`, and Save PNG on the
 * `--open` page and in the VS Code panel). The pages show the OTel and Telemetry badges, the
 * run banner and the file name around the diagram, and an export takes only the diagram, so
 * the label carries them into the image.
 *
 * imageLabel builds what the label says. imageLabelScript is the browser code that draws it
 * into the exported SVG, shared by the CLI page and the VS Code panel.
 */

import { basename, extname } from 'node:path'
import type { WorkflowGraph } from '../graph.js'
import { otelModeLabel } from '../otel.js'

/** Optional parts of the label, turned on with `--label` or the VS Code setting. */
export type ImageLabelKind = 'file' | 'language'
export const IMAGE_LABEL_KINDS: readonly ImageLabelKind[] = ['file', 'language']

/**
 * One piece of a label row. `badge` is an outlined pill, as the page's badges. `status` is a
 * filled pill in the color of the run status, as in the run banner. `strong`, `text`, `error`
 * and `warning` are plain text.
 */
export interface ImageLabelItem {
  text: string
  style: 'badge' | 'status' | 'strong' | 'text' | 'error' | 'warning'
  /** For `status`: the run status, such as SUCCEEDED, which picks the color. */
  status?: string
}

/**
 * What an exported image can say above the diagram. `rows` are always drawn: the OTel and
 * Telemetry badges, then the run. `parts` are the badges the user can add, the file name and
 * the language, drawn first in the badge row when chosen (see composeImageLabel).
 */
export interface ImageLabel {
  rows: ImageLabelItem[][]
  parts?: Partial<Record<ImageLabelKind, string>>
}

const LANGUAGES: Record<string, string> = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.mts': 'TypeScript',
  '.js': 'JavaScript', '.jsx': 'JavaScript', '.mjs': 'JavaScript',
  '.py': 'Python',
  '.java': 'Java',
  '.cs': 'C#',
  '.go': 'Go',
  '.rs': 'Rust',
}

/** The language of a handler file, by its extension. Undefined for an extension no parser reads. */
export function languageOf(filePath: string): string | undefined {
  return LANGUAGES[extname(filePath).toLowerCase()]
}

/**
 * Read a `--label` value: a comma-separated list of file and language. Throws on anything
 * else, so a typo doesn't quietly draw no label.
 */
export function parseImageLabelKinds(value: string): ImageLabelKind[] {
  const kinds = value.split(',').map((k) => k.trim()).filter(Boolean)
  if (kinds.length === 0) throw new Error('--label needs file, language or both, as in --label file,language.')
  for (const kind of kinds) {
    if (!(IMAGE_LABEL_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`--label takes file and language, not ${kind}.`)
    }
  }
  return [...new Set(kinds)] as ImageLabelKind[]
}

export interface ImageLabelOptions {
  /** The handler file. Only its name is offered, never the folders it's in. */
  filePath?: string
  /** Rows that describe a run, from runImageLabelRows in @durable-viz/runtime. */
  runRows?: ImageLabelItem[][]
}

/**
 * What the label of an exported image can say: the OTel and Telemetry badges when the handler
 * registers them, the run rows, and the file name and language as parts to add. Undefined when
 * there's nothing to show or offer, so the image is the diagram alone.
 */
export function imageLabel(graph: WorkflowGraph, options: ImageLabelOptions = {}): ImageLabel | undefined {
  const badges: ImageLabelItem[] = []
  if (graph.otel) badges.push({ text: `OTel: ${otelModeLabel(graph.otel)}`, style: 'badge' })
  if (graph.telemetry) badges.push({ text: 'Telemetry', style: 'badge' })
  const rows = [...(badges.length ? [badges] : []), ...(options.runRows ?? [])].filter((row) => row.length > 0)
  const parts: Partial<Record<ImageLabelKind, string>> = {}
  if (options.filePath) {
    parts.file = basename(options.filePath)
    const language = languageOf(options.filePath)
    if (language) parts.language = language
  }
  const hasParts = Object.keys(parts).length > 0
  if (!rows.length && !hasParts) return undefined
  return hasParts ? { rows, parts } : { rows }
}

/**
 * The rows to draw for a label with the chosen parts: the file name, then the language, in
 * front of the OTel and Telemetry badges (or in a row of their own above the run when there are
 * none). Runs in the browser too, through imageLabelScript, so it uses nothing from outside.
 */
export function composeImageLabel(label: ImageLabel | null | undefined, show: readonly string[]): ImageLabelItem[][] {
  if (!label) return []
  const added: ImageLabelItem[] = []
  const parts = label.parts || {}
  if (show.indexOf('file') !== -1 && parts.file) added.push({ text: parts.file, style: 'badge' })
  if (show.indexOf('language') !== -1 && parts.language) added.push({ text: parts.language, style: 'badge' })
  const rows = label.rows.slice()
  if (!added.length) return rows
  const badgeRow = rows.length > 0 && rows[0].every((item) => item.style === 'badge')
  if (badgeRow) rows[0] = added.concat(rows[0])
  else rows.unshift(added)
  return rows
}

/**
 * Browser code that draws a label into an SVG being exported. It defines
 * `composeImageLabel(label, show)` (as above), `imageLabelSize(rows, fontFamily)`, which returns
 * the rows' width and height in diagram units, and `drawImageLabel(svg, rows, x, y, fontFamily)`,
 * which adds them to the svg with their top left corner at x, y. Colors follow the page: text in the body color, pills outlined in
 * the same color at lower opacity, and run status colors as in the run banner.
 */
export function imageLabelScript(): string {
  return `
    const composeImageLabel = ${composeImageLabel.toString()};
    const LABEL_FONT_SIZE = 13;
    const LABEL_ROW_HEIGHT = 24;
    const LABEL_PILL_HEIGHT = 20;
    const LABEL_PILL_PADDING = 9;
    const LABEL_GAP = 10;
    const LABEL_MARGIN_BELOW = 18;
    const STATUS_COLORS = { SUCCEEDED: '#238636', FAILED: '#da3633', TIMED_OUT: '#da3633', RUNNING: '#1f6feb', PAUSING: '#1f6feb', PAUSED: '#1f6feb' };
    const labelCanvas = document.createElement('canvas').getContext('2d');
    function labelFont(item, fontFamily) {
      const weight = item.style === 'strong' || item.style === 'status' ? 600 : 400;
      const size = item.style === 'status' ? LABEL_FONT_SIZE - 2 : LABEL_FONT_SIZE;
      return weight + ' ' + size + 'px ' + fontFamily;
    }
    function labelItemWidth(item, fontFamily) {
      labelCanvas.font = labelFont(item, fontFamily);
      const text = Math.ceil(labelCanvas.measureText(item.text).width);
      return item.style === 'badge' || item.style === 'status' ? text + LABEL_PILL_PADDING * 2 : text;
    }
    function imageLabelSize(rows, fontFamily) {
      if (!rows.length) return { width: 0, height: 0 };
      let width = 0;
      for (const row of rows) {
        const rowWidth = row.reduce((sum, item) => sum + labelItemWidth(item, fontFamily), 0) + LABEL_GAP * (row.length - 1);
        width = Math.max(width, rowWidth);
      }
      return { width, height: rows.length * LABEL_ROW_HEIGHT + LABEL_MARGIN_BELOW };
    }
    function drawImageLabel(svg, rows, x, y, fontFamily) {
      if (!rows.length) return;
      const ns = 'http://www.w3.org/2000/svg';
      const fg = getComputedStyle(document.body).color;
      const group = document.createElementNS(ns, 'g');
      group.setAttribute('class', 'durable-viz-image-label');
      rows.forEach((row, r) => {
        let left = x;
        const middle = y + r * LABEL_ROW_HEIGHT + LABEL_ROW_HEIGHT / 2;
        for (const item of row) {
          const width = labelItemWidth(item, fontFamily);
          const pill = item.style === 'badge' || item.style === 'status';
          if (pill) {
            const rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('x', left);
            rect.setAttribute('y', middle - LABEL_PILL_HEIGHT / 2);
            rect.setAttribute('width', width);
            rect.setAttribute('height', LABEL_PILL_HEIGHT);
            rect.setAttribute('rx', LABEL_PILL_HEIGHT / 2);
            if (item.style === 'status') {
              rect.setAttribute('fill', STATUS_COLORS[item.status] || '#6e7681');
            } else {
              rect.setAttribute('fill', 'none');
              rect.setAttribute('stroke', fg);
              rect.setAttribute('stroke-opacity', '0.45');
            }
            group.appendChild(rect);
          }
          const text = document.createElementNS(ns, 'text');
          text.setAttribute('x', pill ? left + LABEL_PILL_PADDING : left);
          text.setAttribute('y', middle);
          text.setAttribute('dominant-baseline', 'central');
          text.setAttribute('font-family', fontFamily);
          text.setAttribute('font-size', item.style === 'status' ? LABEL_FONT_SIZE - 2 : LABEL_FONT_SIZE);
          text.setAttribute('font-weight', item.style === 'strong' || item.style === 'status' ? 600 : 400);
          const fill = item.style === 'status' ? '#ffffff' : item.style === 'error' ? '#f85149' : item.style === 'warning' ? '#d29922' : fg;
          text.setAttribute('fill', fill);
          if (item.style === 'text') text.setAttribute('fill-opacity', '0.75');
          text.textContent = item.text;
          group.appendChild(text);
          left += width + LABEL_GAP;
        }
      });
      svg.appendChild(group);
    }
`
}
