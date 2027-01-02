import { Command } from 'commander'
import { resolve, basename } from 'node:path'
import { writeFileSync, readFileSync } from 'node:fs'
import { cardDiagramCss, cardLegendHtml, imageLabel, imageLabelScript, otelModeLabel, parseFile, parseImageLabelKinds, renderMermaid, renderOtelTree, type ImageLabel, type ImageLabelKind, type RunOverlay, type WorkflowGraph, type WorkflowOtel, type WorkflowTelemetry } from '@durable-viz/core'
import type { LoadedRun, SourceDrift } from '@durable-viz/runtime'
import { version } from '../package.json'
import { UsageError, getTempDir } from './platform.js'
import { DEFAULT_PNG_SCALE, exportImage, parseImageOptions, type ImageOptions } from './image.js'
import { openInBrowser } from './open.js'
import { checkLiveOptions, hashSignature, startLiveServer, type LiveFrame } from './live.js'
import { SKILL_TEXT, SKILL_VERSION } from './skill.js'
import { describeChosenExecution, describeNoExecutions, formatExecutionList, functionArnRegion, parseExecutionRequest, type ExecutionRequest } from './executions.js'

/** The parts of the page that show a deployed run: Its banner, and the details panel for clicked nodes. */
interface RunPage {
  banner: string
  css: string
  panelHtml: string
  panelScript: string
  detailsJson: string
  dateFormat: DateFormat
}

type DateFormat = 'locale' | 'iso'

/** A page that follows its run: The run's signature as the page has it, and the delay before its first read. */
interface LivePage {
  since: string
  delayMs: number
  /** How long the page waits before it tries again after a failed read. */
  retryMs: number
}

function buildHtml(mermaid: string, classicMermaid: string, title: string, graphJson: string, otel?: WorkflowOtel, otelTree?: string, run?: RunPage, image?: ImageOptions, telemetry?: WorkflowTelemetry, live?: LivePage, label?: ImageLabel, labelShow: readonly ImageLabelKind[] = []): string {
  const otelDetail = otel
    ? otel.environmentVariable
      ? `${otel.environmentVariable}${otel.modes?.length ? ` (${otel.modes.join(' or ')})` : ''}`
      : otel.mode
    : ''
  const otelBadge = otel ? `<span class="otel-badge" title="OTel plugin: ${otelDetail}">OTel: ${otelModeLabel(otel)}</span>` : ''
  const telemetryDetail = telemetry ? `records to ${telemetry.exporters.length ? telemetry.exporters.join(', ') : 'the default exporter'}, no spans` : ''
  const telemetryBadge = telemetry ? `<span class="otel-badge" title="Telemetry plugin: ${telemetryDetail}">Telemetry</span>` : ''
  const otelTab = otelTree ? '<button data-tab="otel">OTel</button>' : ''
  const labelMenu = label?.parts ? imageLabelMenuHtml(label, labelShow) : ''
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${title} - durable-viz</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      color-scheme: dark light;
      --dv-bg: #0f172a; --dv-fg: #e2e8f0;
      --dv-chrome: #1e293b; --dv-chrome-border: #334155; --dv-chrome-muted: #64748b; --dv-chrome-text: #94a3b8;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --dv-bg: #ffffff; --dv-fg: #1e293b;
        --dv-chrome: #f1f5f9; --dv-chrome-border: #cbd5e1; --dv-chrome-muted: #64748b; --dv-chrome-text: #475569;
      }
    }
    body {
      --dv-card: color-mix(in srgb, var(--dv-fg) 7%, var(--dv-bg));
      --dv-border: color-mix(in srgb, var(--dv-fg) 28%, var(--dv-bg));
      --dv-muted: color-mix(in srgb, var(--dv-fg) 62%, var(--dv-bg));
      --dv-edge: color-mix(in srgb, var(--dv-fg) 45%, var(--dv-bg));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--dv-bg);
      color: var(--dv-fg);
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 1rem 1.5rem;
      border-bottom: 1px solid var(--dv-chrome);
      flex-shrink: 0;
    }
    h1 {
      font-size: 1.1rem;
      font-weight: 500;
      color: var(--dv-chrome-text);
    }
    h1 span { color: var(--dv-fg); }
    .otel-badge { display: inline-block; margin-left: 0.6rem; padding: 0.15rem 0.45rem; border: 1px solid var(--dv-chrome-border); border-radius: 999px; color: var(--dv-chrome-text); font-size: 0.7rem; font-weight: 500; white-space: nowrap; }
    .label-part { border-style: dashed; }
    .controls {
      display: flex;
      gap: 0.5rem;
      align-items: center;
    }
    .controls button {
      background: var(--dv-chrome);
      border: 1px solid var(--dv-chrome-border);
      color: var(--dv-fg);
      padding: 0.3rem 0.7rem;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.9rem;
    }
    .controls button:hover { background: var(--dv-chrome-border); }
    .controls select { background: var(--dv-chrome); border: 1px solid var(--dv-chrome-border); color: var(--dv-fg); padding: 0.3rem 0.4rem; border-radius: 6px; font-size: 0.9rem; cursor: pointer; }
    .controls span { color: var(--dv-chrome-muted); font-size: 0.8rem; }
    .diagram-container {
      flex: 1;
      overflow: hidden;
      position: relative;
      cursor: grab;
    }
    .diagram-container.dragging { cursor: grabbing; }
    .diagram-wrapper {
      position: absolute;
      transform-origin: 0 0;
      opacity: 0;
      transition: opacity 0.3s ease;
    }
    .diagram-wrapper.ready { opacity: 1; }
    .mermaid svg {
      max-width: none !important;
      height: auto !important;
    }
    ${cardDiagramCss()}
    ${run?.css ?? ''}
    footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-top: 1px solid var(--dv-chrome);
      flex-shrink: 0;
      padding: 0.5rem 1.5rem;
    }
    .legend {
      display: flex;
      gap: 1.5rem;
      flex-wrap: wrap;
      font-size: 0.75rem;
      color: var(--dv-chrome-muted);
    }
    footer a {
      color: var(--dv-chrome-muted);
      font-size: 0.75rem;
      text-decoration: none;
    }
    footer a:hover { color: var(--dv-chrome-text); }
    .legend-item {
      display: flex;
      align-items: center;
      gap: 0.35rem;
    }
    .source-panel {
      display: none;
      position: absolute;
      inset: 0;
      background: var(--dv-bg);
      z-index: 10;
      flex-direction: column;
    }
    .source-panel.visible { display: flex; }
    .source-tabs {
      display: flex;
      gap: 0;
      border-bottom: 1px solid var(--dv-chrome);
      flex-shrink: 0;
    }
    .source-tabs button {
      background: none;
      border: none;
      color: var(--dv-chrome-muted);
      padding: 0.5rem 1rem;
      cursor: pointer;
      font-size: 0.8rem;
      border-bottom: 2px solid transparent;
    }
    .source-tabs button.active { color: var(--dv-fg); border-bottom-color: var(--dv-fg); }
    .source-content {
      flex: 1;
      overflow: auto;
      padding: 1rem;
      font-family: monospace;
      font-size: 0.8rem;
      white-space: pre;
      color: var(--dv-fg);
    }
  </style>
</head>
<body>
  <header>
    <h1>durable-viz: <span>${title}</span><span id="label-preview"></span>${otelBadge}${telemetryBadge}</h1>
    <div class="controls">
      <button id="zoom-out">-</button>
      <span id="zoom-level">100%</span>
      <button id="zoom-in">+</button>
      <button id="zoom-fit">Fit</button>
      <button id="toggle-direction">LR</button>
      ${labelMenu}<button id="download-png">Save PNG</button>
      <button id="toggle-source">Source</button>
    </div>
  </header>
  ${run?.banner ?? ''}
  ${live ? '<div class="run-live-error" id="live-error" hidden></div>' : ''}
  <div class="diagram-container" id="container">
    <div class="diagram-wrapper" id="wrapper">
      <pre class="mermaid">
${mermaid.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}
      </pre>
    </div>
    <div class="source-panel" id="source-panel">
      <div class="source-tabs">
        <button class="active" data-tab="mermaid">Mermaid</button>
        ${otelTab}
        <button data-tab="json">JSON</button>
      </div>
      <div class="source-content" id="source-content"></div>
    </div>
    ${run?.panelHtml ?? ''}
  </div>
  <footer>
    <div class="legend">
      ${cardLegendHtml()}
    </div>
    <a href="https://github.com/gunnargrosch/durable-viz" target="_blank">github.com/gunnargrosch/durable-viz</a>
  </footer>
  <script type="application/json" id="graph-json">${graphJson}</script>
  ${run ? `<script type="application/json" id="run-details">${run.detailsJson}</script>
  <script>
    // Run details panel. The page has no editor and no AWS access, so the panel
    // shows the source line as text and has no payload button.
    window.durableVizHost = { dateFormat: '${run.dateFormat}' };
${run.panelScript}
    document.getElementById('execution-details').onclick = () => window.durableVizDetails.show('__execution');
  </script>` : ''}
  <script type="module">
    import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
    mermaid.initialize({
      startOnLoad: true,
      // Node clicks open the run details panel, which needs Mermaid's click callbacks.
      ${run ? "securityLevel: 'loose'," : ''}
      theme: window.matchMedia('(prefers-color-scheme: light)').matches ? 'default' : 'dark',
      flowchart: { curve: 'basis', padding: 12, nodeSpacing: 40, rankSpacing: 50, htmlLabels: true },
      themeVariables: { nodePadding: 12 },
    });

    const wrapper = document.getElementById('wrapper');
    const zoomLabel = document.getElementById('zoom-level');
    const container = document.getElementById('container');

    let mermaidRaw = document.querySelector('.mermaid').textContent.trim();
    let classicRaw = ${JSON.stringify(classicMermaid)};
    let scale = 1;
    let panX = 0;
    let panY = 0;
    let isDragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let panStartX = 0;
    let panStartY = 0;

    function applyTransform() {
      wrapper.style.transform = 'translate(' + panX + 'px, ' + panY + 'px) scale(' + scale + ')';
      zoomLabel.textContent = Math.round(scale * 100) + '%';
    }

    function setZoom(newScale, cx, cy) {
      newScale = Math.max(0.1, Math.min(5, newScale));
      if (cx !== undefined && cy !== undefined) {
        panX = cx - (cx - panX) * (newScale / scale);
        panY = cy - (cy - panY) * (newScale / scale);
      }
      scale = newScale;
      applyTransform();
    }

    function fitToView() {
      const svg = wrapper.querySelector('svg');
      if (!svg) return;
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      const sw = svg.clientWidth || svg.getBoundingClientRect().width;
      const sh = svg.clientHeight || svg.getBoundingClientRect().height;
      if (!sw || !sh) return;
      const fitScale = Math.min(cw / sw, ch / sh) * 0.85;
      scale = fitScale;
      panX = (cw - sw * scale) / 2;
      panY = (ch - sh * scale) / 2;
      applyTransform();
    }

    container.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const delta = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setZoom(scale * delta, cx, cy);
    }, { passive: false });

    container.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      isDragging = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      panStartX = panX;
      panStartY = panY;
      container.classList.add('dragging');
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      panX = panStartX + (e.clientX - dragStartX);
      panY = panStartY + (e.clientY - dragStartY);
      applyTransform();
    });

    window.addEventListener('mouseup', () => {
      isDragging = false;
      container.classList.remove('dragging');
    });

    document.getElementById('zoom-in').onclick = () => {
      const rect = container.getBoundingClientRect();
      setZoom(scale * 1.25, rect.width / 2, rect.height / 2);
    };
    document.getElementById('zoom-out').onclick = () => {
      const rect = container.getBoundingClientRect();
      setZoom(scale / 1.25, rect.width / 2, rect.height / 2);
    };
    document.getElementById('zoom-fit').onclick = fitToView;

    document.getElementById('toggle-direction').onclick = async () => {
      const btn = document.getElementById('toggle-direction');
      const mermaidEl = wrapper.querySelector('.mermaid');
      const isLR = mermaidRaw.startsWith('graph LR');
      mermaidRaw = isLR ? mermaidRaw.replace(/^graph LR/, 'graph TD') : mermaidRaw.replace(/^graph TD/, 'graph LR');
      classicRaw = isLR ? classicRaw.replace(/^graph LR/, 'graph TD') : classicRaw.replace(/^graph TD/, 'graph LR');
      btn.textContent = isLR ? 'LR' : 'TD';
      mermaidEl.removeAttribute('data-processed');
      mermaidEl.textContent = mermaidRaw;
      wrapper.classList.remove('ready');
      scale = 1; panX = 0; panY = 0; applyTransform();
      await mermaid.run({ nodes: [mermaidEl] });
      requestAnimationFrame(() => { fitToView(); wrapper.classList.add('ready'); });
    };

    // Standalone SVG images do not see page CSS, so copy computed styles onto a clone before export.
    // Copying every property of every element made files of several MB. A property is left out when
    // it has the value the element gets anyway: the browser's default for that tag, and the parent's
    // value (which the element inherits, if the property is inherited). Both must match, so a
    // property is only dropped when dropping it cannot change what the image shows.
    const EXPORT_PADDING = 24;
    const TRANSPARENT = ${Boolean(image?.transparent)};
    const SKIP_PROPS = new Set(['transform', 'transform-origin', 'perspective-origin', 'inline-size', 'block-size', 'x', 'y', 'cx', 'cy', 'd']);
    // SVG presentation attributes. Mermaid sets some, and an omitted property would let one show again.
    // transform is not here: it stays as the attribute, because it places the element.
    const PRESENTATION_ATTRS = ['alignment-baseline', 'baseline-shift', 'clip-path', 'clip-rule', 'color', 'color-interpolation', 'color-interpolation-filters', 'cursor', 'direction', 'display', 'dominant-baseline', 'fill', 'fill-opacity', 'fill-rule', 'filter', 'flood-color', 'flood-opacity', 'font-family', 'font-size', 'font-size-adjust', 'font-stretch', 'font-style', 'font-variant', 'font-weight', 'image-rendering', 'letter-spacing', 'lighting-color', 'marker-end', 'marker-mid', 'marker-start', 'mask', 'opacity', 'overflow', 'paint-order', 'pointer-events', 'shape-rendering', 'stop-color', 'stop-opacity', 'stroke', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'stroke-width', 'text-anchor', 'text-decoration', 'text-rendering', 'unicode-bidi', 'vector-effect', 'visibility', 'word-spacing', 'writing-mode'];
    const defaultStyles = new Map();
    // The computed style of a new element of this kind in an empty document: what it looks like with no page CSS.
    function defaultStyleFor(el) {
      const key = el.namespaceURI + '|' + el.localName;
      let defaults = defaultStyles.get(key);
      if (!defaults) {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:absolute;left:-9999px;width:10px;height:10px;border:0;visibility:hidden';
        document.body.appendChild(frame);
        const frameDocument = frame.contentDocument;
        const fresh = frameDocument.createElementNS(el.namespaceURI, el.localName);
        frameDocument.body.appendChild(fresh);
        const computed = frame.contentWindow.getComputedStyle(fresh);
        defaults = new Map();
        for (const prop of computed) defaults.set(prop, computed.getPropertyValue(prop));
        frame.remove();
        defaultStyles.set(key, defaults);
      }
      return defaults;
    }
    ${imageLabelScript()}
    // The label above the diagram in an exported image: badges and the run, see imageLabel. A live update replaces it.
    let imageLabelData = ${JSON.stringify(label ?? null).replace(/</g, '\\u003c')};
    // The parts the Label menu adds: file, language or both. --label sets the first choice.
    let imageLabelShow = ${JSON.stringify(labelShow)};
    // The chosen parts are shown in the title, in front of the OTel badge, as they'll be in the image.
    const labelPreview = document.getElementById('label-preview');
    function showLabelPreview() {
      if (!labelPreview) return;
      labelPreview.textContent = '';
      const parts = (imageLabelData && imageLabelData.parts) || {};
      for (const kind of ['file', 'language']) {
        if (imageLabelShow.indexOf(kind) === -1 || !parts[kind]) continue;
        const pill = document.createElement('span');
        pill.className = 'otel-badge label-part';
        pill.title = 'Added above the diagram by Save PNG';
        pill.textContent = parts[kind];
        labelPreview.appendChild(pill);
      }
    }
    showLabelPreview();
    const imageLabelMenu = document.getElementById('image-label');
    if (imageLabelMenu) imageLabelMenu.onchange = () => { imageLabelShow = imageLabelMenu.value ? imageLabelMenu.value.split(',') : []; showLabelPreview(); };
    // The size of an exported image in diagram units: the diagram, the label above it and the padding.
    function exportBox(svg) {
      const vb = svg.viewBox.baseVal;
      const width = vb.width || svg.clientWidth;
      const height = vb.height || svg.clientHeight;
      const fontFamily = getComputedStyle(svg).fontFamily;
      const labelRows = composeImageLabel(imageLabelData, imageLabelShow);
      const label = imageLabelSize(labelRows, fontFamily);
      // A label wider than the diagram widens the image, and the diagram stays centered under it.
      const contentWidth = Math.max(width, label.width);
      const x = vb.x - (contentWidth - width) / 2 - EXPORT_PADDING;
      return {
        x,
        y: vb.y - EXPORT_PADDING - label.height,
        width: contentWidth + EXPORT_PADDING * 2,
        height: height + label.height + EXPORT_PADDING * 2,
        labelX: x + EXPORT_PADDING,
        labelY: vb.y - label.height,
        labelRows,
        fontFamily,
      };
    }
    function serializeWithStyles(svg) {
      const clone = svg.cloneNode(true);
      const originals = [svg, ...svg.querySelectorAll('*')];
      const copies = [clone, ...clone.querySelectorAll('*')];
      const rootDefaults = defaultStyleFor(svg);
      originals.forEach((el, i) => {
        // The root keeps no style of its own, so its children are compared with a bare svg.
        if (i === 0) return;
        const computed = getComputedStyle(el);
        const defaults = defaultStyleFor(el);
        const parent = el.parentElement;
        const parentComputed = parent === svg ? undefined : getComputedStyle(parent);
        const isSvgEl = el instanceof SVGElement;
        let css = '';
        for (const prop of computed) {
          if (SKIP_PROPS.has(prop)) continue;
          if (isSvgEl && (prop === 'width' || prop === 'height')) continue;
          const value = computed.getPropertyValue(prop);
          const parentValue = parentComputed ? parentComputed.getPropertyValue(prop) : rootDefaults.get(prop);
          if (value === defaults.get(prop) && value === parentValue) continue;
          css += prop + ':' + value + ';';
        }
        copies[i].setAttribute('style', css);
        if (isSvgEl) for (const attr of PRESENTATION_ATTRS) copies[i].removeAttribute(attr);
      });
      // Mermaid embeds a style sheet of its own. Every value that differs from the default is now
      // written on its element, so the sheet has nothing left to add and only brings back what the page overrode.
      clone.querySelectorAll('style').forEach((sheet) => sheet.remove());
      const box = exportBox(svg);
      clone.removeAttribute('style');
      clone.setAttribute('viewBox', box.x + ' ' + box.y + ' ' + box.width + ' ' + box.height);
      clone.setAttribute('width', box.width);
      clone.setAttribute('height', box.height);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      if (!TRANSPARENT) {
        const background = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        background.setAttribute('x', box.x);
        background.setAttribute('y', box.y);
        background.setAttribute('width', box.width);
        background.setAttribute('height', box.height);
        background.setAttribute('fill', getComputedStyle(document.body).backgroundColor);
        clone.insertBefore(background, clone.firstChild);
      }
      drawImageLabel(clone, box.labelRows, box.labelX, box.labelY, box.fontFamily);
      return new XMLSerializer().serializeToString(clone);
    }

    // Draws the diagram to a PNG data URL. The canvas is capped, because browsers refuse very large ones.
    const MAX_CANVAS_SIDE = 16000;
    const PNG_SCALE = ${image?.scale ?? DEFAULT_PNG_SCALE};
    function renderPng() {
      return new Promise((resolve, reject) => {
        const svg = wrapper.querySelector('svg');
        if (!svg) { reject(new Error('The diagram did not render.')); return; }
        const svgData = serializeWithStyles(svg);
        const { width: sw, height: sh } = exportBox(svg);
        const pixelScale = Math.min(PNG_SCALE, MAX_CANVAS_SIDE / Math.max(sw, sh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(sw * pixelScale);
        canvas.height = Math.round(sh * pixelScale);
        const ctx = canvas.getContext('2d');
        const img = new Image();
        img.onload = () => {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/png'));
        };
        img.onerror = () => reject(new Error('The browser could not draw the diagram to an image.'));
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgData);
      });
    }

    document.getElementById('download-png').onclick = async () => {
      try {
        const a = document.createElement('a');
        a.download = '${title}-durable-viz.png';
        a.href = await renderPng();
        a.click();
      } catch (err) {
        alert('Could not save the PNG: ' + (err && err.message || err));
      }
    };

    ${image ? `// Image export for the CLI: Put the result in the page, where the CLI reads it from the dumped DOM.
    async function exportImage() {
      const out = document.createElement('pre');
      out.id = 'durable-viz-export';
      try {
        // The Mermaid module loads from a CDN, so wait for the diagram instead of assuming a delay.
        for (let i = 0; i < 200 && !wrapper.querySelector('svg'); i++) await new Promise(r => setTimeout(r, 100));
        const svg = wrapper.querySelector('svg');
        if (!svg) throw new Error('The diagram did not render. The browser may not have reached the Mermaid CDN.');
        out.textContent = ${image?.format === 'png'
          ? "(await renderPng()).replace('data:image/png;base64,', '')"
          : "btoa(unescape(encodeURIComponent(serializeWithStyles(svg))))"};
      } catch (err) {
        out.dataset.error = String(err && err.message || err);
      }
      document.body.appendChild(out);
    }` : ''}

    function getMermaidSource() { return classicRaw; }
    let jsonSource = document.getElementById('graph-json').textContent;
    const otelSource = ${JSON.stringify(otelTree ?? '')};
    const sourcePanel = document.getElementById('source-panel');
    const sourceContent = document.getElementById('source-content');
    let activeTab = 'mermaid';

    document.querySelectorAll('.source-tabs button').forEach(btn => {
      btn.onclick = () => {
        document.querySelector('.source-tabs .active').classList.remove('active');
        btn.classList.add('active');
        activeTab = btn.dataset.tab;
        sourceContent.textContent = activeTab === 'mermaid' ? getMermaidSource() : activeTab === 'otel' ? otelSource : jsonSource;
      };
    });

    const toggleBtn = document.getElementById('toggle-source');
    toggleBtn.onclick = () => {
      const visible = sourcePanel.classList.toggle('visible');
      toggleBtn.textContent = visible ? 'Diagram' : 'Source';
      if (visible) sourceContent.textContent = activeTab === 'mermaid' ? getMermaidSource() : activeTab === 'otel' ? otelSource : jsonSource;
    };

    ${live ? `// Live following: The CLI serves this page and answers /update with the newest drawing. It is swapped in
    // off screen, so pan, zoom and an open details panel stay, as in the VS Code panel.
    let liveSince = ${JSON.stringify(live.since)};
    let liveDelay = ${live.delayMs};
    let liveRenders = 0;
    const liveError = document.getElementById('live-error');
    function showLiveError(message) {
      liveError.textContent = message ? 'Could not read the run: ' + message + '. Trying again.' : '';
      liveError.hidden = !message;
    }
    async function applyUpdate(update) {
      imageLabelData = update.imageLabel ?? null;
      const banner = document.querySelector('.run-banner');
      if (banner) {
        banner.outerHTML = update.banner;
        const details = document.getElementById('execution-details');
        if (details) details.onclick = () => window.durableVizDetails.show('__execution');
        window.durableVizDetails.formatTimes();
      }
      // Keep the direction the page shows, in case the toggle and the update crossed.
      const direction = mermaidRaw.startsWith('graph LR') ? 'graph LR' : 'graph TD';
      mermaidRaw = update.mermaid.replace(/^graph (TD|LR)/, direction);
      classicRaw = update.classicMermaid.replace(/^graph (TD|LR)/, direction);
      jsonSource = update.graphJson;
      if (sourcePanel.classList.contains('visible')) {
        sourceContent.textContent = activeTab === 'mermaid' ? getMermaidSource() : activeTab === 'otel' ? otelSource : jsonSource;
      }
      try {
        const { svg, bindFunctions } = await mermaid.render('dv-live-' + (++liveRenders), mermaidRaw);
        const mermaidEl = wrapper.querySelector('.mermaid');
        mermaidEl.innerHTML = svg;
        mermaidEl.setAttribute('data-processed', 'true');
        if (bindFunctions) bindFunctions(mermaidEl);
      } catch (error) {
        console.error('durable-viz: live update failed to render', error);
      }
      window.durableVizDetails.update(update.details);
    }
    async function livePoll() {
      let next = ${live.retryMs};
      try {
        const response = await fetch('/update?since=' + encodeURIComponent(liveSince) + '&delay=' + liveDelay, { cache: 'no-store' });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'HTTP ' + response.status);
        showLiveError('');
        if (body.changed && body.update) await applyUpdate(body.update);
        liveSince = body.signature;
        liveDelay = body.nextDelayMs;
        next = body.nextDelayMs;
        // Polling stops with the run. The server has sent the final state, and the CLI ends.
        if (!body.active) { document.body.dataset.live = 'finished'; return; }
      } catch (error) {
        showLiveError(error && error.message || String(error));
      }
      setTimeout(livePoll, next);
    }
    document.body.dataset.live = 'following';
    setTimeout(livePoll, liveDelay);` : ''}

    setTimeout(() => {
      fitToView();
      wrapper.classList.add('ready');
      ${image ? 'exportImage();' : ''}
    }, 500);
  </script>
</body>
</html>`
}

interface CliOptions {
  direction: string
  name?: string
  json?: boolean
  open?: boolean
  live?: boolean
  image?: string
  theme?: string
  scale?: string
  transparent?: boolean
  label?: string | true
  skill?: boolean
  skillVersion?: boolean
  durableExecutionArn?: string
  history?: string
  function?: string
  status?: string
  listExecutions?: boolean
  limit?: string
  profile?: string
  region?: string
  dateFormat: string
}

/** The Label menu next to Save PNG: whether the image gets the file name, the language or both. */
function imageLabelMenuHtml(label: ImageLabel, show: readonly ImageLabelKind[]): string {
  const choices: Array<[string, string]> = [['', 'No file label'], ['file', 'Label: file name'], ['language', 'Label: language'], ['file,language', 'Label: file and language']]
  const current = (['file', 'language'] as const).filter((kind) => show.includes(kind)).join(',')
  const options = choices
    .filter(([value]) => value.split(',').every((kind) => !kind || label.parts?.[kind as ImageLabelKind]))
    .map(([value, text]) => `<option value="${value}"${value === current ? ' selected' : ''}>${text}</option>`)
  return `<select id="image-label" title="What Save PNG adds above the diagram">${options.join('')}</select>\n      `
}

/**
 * Read --label. It only changes an image, so it needs --image or --open (whose Save PNG uses it),
 * and it names the handler file, so it needs one.
 */
function parseLabelOption(options: CliOptions, file: string | undefined): ImageLabelKind[] | undefined {
  if (options.label === undefined) return undefined
  // A bare --label adds both.
  const value = options.label === true ? 'file,language' : options.label
  if (!options.image && !options.open) throw new UsageError('--label only changes an image, so it needs --image or --open.')
  if (!file) throw new UsageError('--label shows the handler file, so it needs a handler file.')
  try {
    return parseImageLabelKinds(value)
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}

/** A run from AWS (--durable-execution-arn) or from a saved history file (--history). */
async function loadRunForCli(options: CliOptions, request: ExecutionRequest): Promise<LoadedRun> {
  const runtime = await import('@durable-viz/runtime')
  if (options.history) {
    const saved = JSON.parse(readFileSync(resolve(options.history), 'utf-8')) as {
      Events?: unknown[]
      events?: unknown[]
      execution?: Record<string, unknown>
    }
    const events = saved.Events ?? saved.events
    if (!Array.isArray(events)) {
      throw new UsageError(`${options.history} has no Events. Save it with: aws lambda get-durable-execution-history --durable-execution-arn <arn> > history.json`)
    }
    return { tree: runtime.foldHistory(events as never, (saved.execution ?? {}) as never) }
  }
  const profile = runtime.resolveProfile(options.profile)
  let executionArn = options.durableExecutionArn as string
  if (request.kind === 'newest') {
    const { client, region } = await functionClient(options, request.functionName)
    const [newest] = await runtime.listExecutions(client, request.functionName, { limit: 1, profile, ...(request.status ? { statuses: [request.status] } : {}) })
    if (!newest) throw new Error(describeNoExecutions(request.functionName, region, request.status))
    // stderr, so stdout keeps its contract: Mermaid, JSON, a summary, or the Wrote line of --image.
    console.error(describeChosenExecution(request.functionName, newest))
    executionArn = newest.executionArn
  } else if (!runtime.parseExecutionArn(executionArn)) {
    throw new UsageError(`Not a durable execution ARN: ${executionArn}`)
  }
  const region = await runtime.resolveRegion({ region: options.region, profile, executionArn })
  const client = runtime.createLambdaClient({ profile, region })
  try {
    return await runtime.loadRun(client, executionArn, { profile })
  } catch (error) {
    throw runtime.describeAwsError(error, 'lambda:GetDurableExecution', profile)
  }
}

/** A Lambda client for a function's Region: the one in its ARN, else --region, AWS_REGION or the profile's. */
async function functionClient(options: CliOptions, functionName: string) {
  const runtime = await import('@durable-viz/runtime')
  const profile = runtime.resolveProfile(options.profile)
  const arnRegion = functionArnRegion(functionName)
  if (arnRegion && options.region && options.region !== arnRegion) {
    throw new UsageError(`--region ${options.region} does not match the function ARN, which is in ${arnRegion}.`)
  }
  const region = arnRegion ?? await runtime.resolveRegion({ region: options.region, profile })
  return { client: runtime.createLambdaClient({ profile, region }), region, profile }
}

/** --list-executions: the newest executions of a function, as a table or, with --json, as JSON. */
async function listExecutionsForCli(options: CliOptions, request: Extract<ExecutionRequest, { kind: 'list' }>): Promise<void> {
  const runtime = await import('@durable-viz/runtime')
  const { client, region, profile } = await functionClient(options, request.functionName)
  const executions = await runtime.listExecutions(client, request.functionName, { limit: request.limit, profile, ...(request.status ? { statuses: [request.status] } : {}) })
  if (options.json) {
    console.log(JSON.stringify(executions, null, 2))
    return
  }
  if (executions.length === 0) {
    console.error(describeNoExecutions(request.functionName, region, request.status))
    return
  }
  console.log(formatExecutionList(executions))
}

/**
 * --skill and --skill-version print and exit. Anything else on the command line would be ignored,
 * so a script that asked for an image and got the skill would not notice. Reject it instead.
 */
function rejectExtrasWithSkill(file: string | undefined, options: CliOptions, command: Command): void {
  const flag = options.skill ? '--skill' : options.skillVersion ? '--skill-version' : undefined
  if (!flag) return
  const extras = command.options
    .filter((option) => {
      const key = option.attributeName()
      return key !== (options.skill ? 'skill' : 'skillVersion') && command.getOptionValueSource(key) === 'cli'
    })
    .map((option) => option.long ?? option.short ?? option.name())
  if (file) extras.unshift(file)
  if (extras.length > 0) throw new UsageError(`${flag} takes no handler file and no other options, not ${extras.join(', ')}.`)
}

/** Open the page in the browser and/or write it to an image, depending on the options. */
async function deliver(buildPage: (image?: ImageOptions) => string, image: ImageOptions | undefined, options: CliOptions): Promise<void> {
  if (image && options.image) await exportImage(buildPage(image), options.image, image)
  if (options.open) openPage(buildPage())
}

function openPage(html: string): void {
  const tmpPath = resolve(getTempDir(), `durable-viz-${Date.now()}.html`)
  writeFileSync(tmpPath, html)
  // The file is saved whether or not a browser opens. A launcher that fails later only warns.
  console.log(`Saved: ${tmpPath}`)
  openInBrowser(tmpPath, (reason) => {
    console.error(`Warning: could not open a browser (${reason}). Open the file yourself.`)
  })
}

async function runCommand(file: string | undefined, options: CliOptions): Promise<void> {
  if (options.skill) {
    process.stdout.write(SKILL_TEXT)
    return
  }
  if (options.skillVersion) {
    console.log(SKILL_VERSION)
    return
  }
  const direction = options.direction as 'TD' | 'LR'
  // An empty value, often an unset shell variable, would otherwise read as a missing option.
  for (const [key, value] of Object.entries(options)) {
    if (value === '') throw new UsageError(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} needs a value, not an empty string.`)
  }
  if (file === '') throw new UsageError('The handler file path is an empty string.')
  const request = parseExecutionRequest(options, file)
  checkLiveOptions(options)
  const wantsRun = Boolean(options.durableExecutionArn || options.history || request.kind === 'newest')

  const image = parseImageOptions(options)
  if (image && options.json) throw new UsageError('--image and --json cannot be used together.')
  const labelKinds = parseLabelOption(options, file)
  if (request.kind === 'list') {
    await listExecutionsForCli(options, request)
    return
  }
  if (!file && !wantsRun) throw new UsageError('Pass a handler file, --durable-execution-arn, --function, or a handler file with one of them.')
  if (options.dateFormat !== 'locale' && options.dateFormat !== 'iso') {
    throw new UsageError(`--date-format must be locale or iso, not ${options.dateFormat}.`)
  }
  const dateFormat: DateFormat = options.dateFormat

  if (!wantsRun) {
    const filePath = resolve(file as string)
    const graph = parseFile(filePath, { name: options.name })
    if (options.json) {
      console.log(JSON.stringify(graph, null, 2))
      return
    }
    const mermaid = renderMermaid(graph, { direction })
    if (options.open || options.image) {
      const cardMermaid = renderMermaid(graph, { direction, style: 'card' })
      const title = options.name ?? basename(filePath, '.ts')
      const label = imageLabel(graph, { filePath })
      await deliver((imageOptions) => buildHtml(cardMermaid, mermaid, title, JSON.stringify(graph, null, 2), graph.otel, renderOtelTree(graph), undefined, imageOptions, graph.telemetry, undefined, label, labelKinds), image, options)
    } else {
      // Printed Mermaid goes into Markdown, where click callbacks do nothing.
      console.log(renderMermaid(graph, { direction, clicks: false }))
    }
    return
  }

  const runtime = await import('@durable-viz/runtime')
  const loaded = await loadRunForCli(options, request)
  const { tree, deployed } = loaded

  // The handler is read once. A followed run is drawn over it again on every read.
  const filePath = file ? resolve(file) : undefined
  const fileGraph = filePath ? parseFile(filePath, { name: options.name }) : undefined

  /** The graph, overlay and drift of one read of the run. */
  const drawRun = (run: LoadedRun) => {
    let graph: WorkflowGraph
    let overlay: RunOverlay
    let drift: SourceDrift | undefined
    let title: string
    if (filePath && fileGraph) {
      graph = fileGraph
      overlay = runtime.reconcile(graph, run.tree)
      drift = runtime.checkSourceDrift(filePath, run.deployed)
      title = options.name ?? basename(filePath)
    } else {
      ({ graph, overlay } = runtime.runTreeToGraph(run.tree))
      title = options.name ?? run.tree.name ?? 'execution'
    }
    return { graph, overlay, drift, title }
  }

  if (options.json) {
    const { graph, overlay, drift } = drawRun(loaded)
    console.log(JSON.stringify({ graph, overlay, run: tree, deployed, drift }, null, 2))
    return
  }
  if (options.open || options.image) {
    /** Everything the page shows of one read of the run. `following` says whether the banner offers Live. */
    const viewOf = (run: LoadedRun, following: boolean) => {
      const { graph, overlay, drift, title } = drawRun(run)
      const status = following
        ? '<span class="run-live-badge" title="This page reads the run again while it goes, and stops when it finishes">Live</span>'
        : options.live ? '<span class="run-live-done">Finished, no longer updating</span>' : ''
      const details = runtime.overlayDetails(graph, overlay, run.tree)
      const runPage: RunPage = {
        banner: runtime.runBannerHtml(run.tree, {
          deployed: run.deployed,
          drift,
          unmatched: overlay.unmatched.length,
          actions: `${status}<button id="execution-details" title="Status, timing and configuration of the execution">Details</button>`,
        }),
        css: runtime.runBannerCss() + runtime.detailsPanelCss() + (options.live ? LIVE_CSS : ''),
        panelHtml: runtime.detailsPanelHtml(),
        panelScript: runtime.detailsPanelScript(),
        detailsJson: runtime.detailsJson(details),
        dateFormat,
      }
      const label = imageLabel(graph, {
        filePath,
        runRows: runtime.runImageLabelRows(run.tree, { drift, unmatched: overlay.unmatched.length }),
      })
      return {
        graph,
        title,
        runPage,
        details,
        label,
        cardMermaid: renderMermaid(graph, { direction, style: 'card', overlay }),
        classic: renderMermaid(graph, { direction }),
        graphJson: JSON.stringify({ graph, overlay }, null, 2),
      }
    }
    const pageOf = (view: ReturnType<typeof viewOf>, imageOptions?: ImageOptions, live?: LivePage) =>
      buildHtml(view.cardMermaid, view.classic, view.title, view.graphJson, view.graph.otel, renderOtelTree(view.graph), view.runPage, imageOptions, view.graph.telemetry, live, view.label, labelKinds)

    if (options.live && runtime.isExecutionActive(tree.status)) {
      await followRun(options, loaded, runtime, (run, following) => {
        const view = viewOf(run, following)
        const signature = hashSignature(runtime.runSignature(run.tree))
        return {
          signature,
          active: following,
          status: run.tree.status,
          page: pageOf(view, undefined, { since: signature, delayMs: runtime.LIVE_MIN_DELAY_MS, retryMs: runtime.LIVE_MAX_DELAY_MS }),
          update: { banner: view.runPage.banner, mermaid: view.cardMermaid, classicMermaid: view.classic, graphJson: view.graphJson, details: view.details, imageLabel: view.label ?? null },
        }
      })
      return
    }
    if (options.live) console.error(`The run is ${tree.status}, so there is nothing to follow. Drawn once.`)
    const view = viewOf(loaded, false)
    await deliver((imageOptions) => pageOf(view, imageOptions), image, options)
    return
  }
  const { graph, overlay, drift } = drawRun(loaded)
  console.log(runtime.formatRunText(tree, filePath ? { overlay, graph } : {}))
  if (drift?.message) console.log(`\nNote: ${drift.message}`)
}

const LIVE_CSS = `
.run-live-badge { display: inline-flex; align-items: center; gap: 5px; margin-right: 6px; color: var(--dv-fg); font-weight: 600; }
.run-live-badge::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: #1f6feb; animation: dv-live-pulse 1.6s ease-in-out infinite; }
.run-live-done { margin-right: 6px; color: var(--dv-muted); }
.run-live-error { padding: 4px 16px; font-size: 12px; color: #d29922; border-bottom: 1px solid var(--dv-border); flex-shrink: 0; }
.run-live-error[hidden] { display: none; }
@keyframes dv-live-pulse { 50% { opacity: 0.25; } }
`

/**
 * --open --live: Serve the page of a running execution on 127.0.0.1, open it, and keep it current until the
 * run finishes or Ctrl-C. Returns when that happens. `frameOf` draws one read of the run.
 */
async function followRun(
  options: CliOptions,
  first: LoadedRun,
  runtime: typeof import('@durable-viz/runtime'),
  frameOf: (run: LoadedRun, following: boolean) => LiveFrame,
): Promise<void> {
  const executionArn = first.tree.executionArn
  const profile = runtime.resolveProfile(options.profile)
  const region = await runtime.resolveRegion({ region: options.region, profile, executionArn })
  const client = runtime.createLambdaClient({ profile, region })

  let finish: (outcome: 'finished' | 'stopped') => void = () => {}
  const outcome = new Promise<'finished' | 'stopped'>((done) => { finish = done })
  let lastError = ''
  const server = await startLiveServer({
    first: frameOf(first, true),
    refresh: async () => {
      try {
        const run = await runtime.loadRun(client, executionArn, { profile })
        return frameOf(run, runtime.isExecutionActive(run.tree.status))
      } catch (error) {
        throw runtime.describeAwsError(error, 'lambda:GetDurableExecution', profile)
      }
    },
    onError: (error) => {
      // Once per message: the page asks again every 30 seconds.
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastError) console.error(`Warning: could not read the run: ${message}`)
      lastError = message
    },
    onFinished: (frame) => {
      console.log(`The run finished: ${frame.status}.`)
      finish('finished')
    },
  })
  process.once('SIGINT', () => finish('stopped'))
  process.once('SIGTERM', () => finish('stopped'))

  console.log(`Following ${first.tree.name ?? executionArn} at ${server.url}`)
  console.log('The page updates while the run goes. Press Ctrl-C to stop.')
  openInBrowser(server.url, (reason) => {
    console.error(`Warning: could not open a browser (${reason}). Open ${server.url} yourself.`)
  })
  const result = await outcome
  await server.close()
  if (result === 'stopped') console.log('Stopped following.')
}

const program = new Command()
  .name('durable-viz')
  .description('Visualize AWS Lambda Durable Functions workflows')
  .version(version)
  .argument('[file]', 'Path to a file containing a durable function handler')
  .option('-d, --direction <dir>', 'Graph direction: TD (top-down) or LR (left-right)', 'TD')
  .option('-n, --name <name>', 'Override the workflow name')
  .option('--json', 'Output the raw workflow graph as JSON instead of Mermaid')
  .option('-o, --open', 'Open the diagram in your browser')
  .option('--live', 'With --open and a deployed run, serve the page on 127.0.0.1 and keep it up to date while the run goes, until it finishes or you press Ctrl-C')
  .option('-i, --image <file>', 'Write the diagram to a .png or .svg file using headless Chrome, Edge or Chromium (set DURABLE_VIZ_BROWSER to pick one)')
  .option('--theme <theme>', 'Colors for --image, light or dark (default: light)')
  .option('--scale <n>', 'Pixels per diagram unit in a --image PNG, from 0.5 to 8 (default: 4)')
  .option('--transparent', 'Leave the background out of --image, so it sits on a slide or page of any color')
  .option('--label [parts]', 'Add the handler file name, its language or both above the diagram in an image: file, language, or both when left out')
  .option('--durable-execution-arn <arn>', 'Show a deployed execution: Over the handler file when one is given, on its own otherwise')
  .option('--history <file>', 'Show an execution from a saved get-durable-execution-history JSON file instead of calling AWS')
  .option('--function <name>', 'Show the newest execution of a durable function, by name or ARN')
  .option('--status <status>', 'With --function, pick the newest execution with this status, such as FAILED')
  .option('--list-executions', 'With --function, list its newest executions and exit (with --json, as JSON)')
  .option('--limit <n>', 'How many executions --list-executions shows, from 1 to 1000 (default: 20)')
  .option('--profile <name>', 'AWS profile (defaults to AWS_PROFILE, then default)')
  .option('--region <region>', 'AWS Region (defaults to the region in the ARN)')
  .option('--date-format <format>', 'Date format on the --open page of a run, locale (the browser language) or iso (2026-12-08 13:27:24)', 'locale')
  .option('--skill', 'Print the agent skill that ships with this version, for saving as a skill, and exit')
  .option('--skill-version', 'Print the version of that skill and exit')
  .addHelpText('after', `
Examples:
  durable-viz handler.ts                                Mermaid text, for Markdown
  durable-viz handler.ts --image diagram.png            PNG for slides and documents
  durable-viz handler.ts -d LR --image diagram.svg      wide SVG for web pages
  durable-viz handler.ts --image d.png --theme dark --transparent --scale 2
  durable-viz handler.py --image d.png --label           file name and language above it
  durable-viz handler.ts --durable-execution-arn <arn> --image run.png
  durable-viz handler.ts --function orders --status FAILED --open
  durable-viz --function orders --list-executions

Images need Chrome, Edge or Chromium, and network access to cdn.jsdelivr.net.
A successful --image prints "Wrote PNG: <path>" on stdout. Errors go to stderr with exit
code 1, or 2 when an AWS call fails. In a container running as root, Chrome needs
DURABLE_VIZ_BROWSER_ARGS=--no-sandbox.

For AI agents: "durable-viz --skill" prints step-by-step instructions that an agent can
save as a skill (for example in ~/.kiro/skills/durable-viz/SKILL.md or
~/.claude/skills/durable-viz/SKILL.md).
`)
  .action(async (file: string | undefined, options: CliOptions, command: Command) => {
    try {
      rejectExtrasWithSkill(file, options, command)
      await runCommand(file, options)
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
      const awsError = err instanceof Error && ['DurableVizAwsError', 'RegionError'].includes(err.constructor.name)
      process.exit(err instanceof UsageError ? 1 : awsError ? 2 : 1)
    }
  })

/**
 * An option that needs a value, followed by another option, as in `--image --theme dark`.
 * Commander would take `--theme` as the file name, so the mistake shows up later as a
 * missing file or a lookup of a function named `--status`, if it shows up at all.
 */
function optionTakenAsValue(args: string[], command: Command): string | undefined {
  const needsValue = new Set(command.options.filter((option) => option.required).flatMap((option) => [option.long, option.short]))
  for (let index = 0; index < args.length - 1; index++) {
    if (args[index] === '--') break
    const next = args[index + 1]
    if (needsValue.has(args[index]) && /^--?[A-Za-z]/.test(next)) {
      return `${args[index]} needs a value, not the option ${next}. Put the value right after ${args[index]}.`
    }
  }
  return undefined
}

const takenAsValue = optionTakenAsValue(process.argv.slice(2), program)
if (takenAsValue) {
  console.error(`Error: ${takenAsValue}`)
  process.exit(1)
}
program.parseAsync()
