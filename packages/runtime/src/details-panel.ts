/**
 * The panel that opens when a node of a run is clicked: Status, each run of the
 * node, attempts and errors, and on request its payloads.
 *
 * Shared by the VS Code panel and the CLI page. The page puts detailsPanelHtml()
 * inside the diagram container, adds detailsPanelCss(), embeds the node details
 * from detailsJson() in a script element with id "run-details", and runs
 * detailsPanelScript(). Before that script, the page can set
 * `window.durableVizHost` with optional hooks:
 *
 * - `goToLine(line)` adds a "Go to line" button. Without it the line is shown as text.
 * - `loadPayloads(nodeId, operationIds)` adds a "Load input and result" button.
 *   The page then calls `durableVizDetails.showPayloads(nodeId, payloads)` or
 *   `durableVizDetails.payloadsFailed(nodeId)`.
 *
 * - `dateFormat` is 'locale' (the default) or 'iso'. Every element with a
 *   `data-time` attribute (and optional `data-time-prefix`) is formatted with it,
 *   and `durableVizDetails.formatTimes()` does it again after the page changes.
 *
 * For a live run the page calls `durableVizDetails.update(details)` with new
 * details. An open node is shown again only when its details changed.
 *
 * Mermaid calls `window.onRunNodeClick(nodeId)` for nodes with run data.
 */

/** Markup for the panel. Place it inside the positioned diagram container. */
export function detailsPanelHtml(): string {
  return `<aside class="details" id="details" hidden>
  <div class="details-head">
    <div><div class="details-kind" id="details-kind"></div><div class="details-name" id="details-name"></div></div>
    <button class="details-close" id="details-close" title="Close">&times;</button>
  </div>
  <div class="details-body" id="details-body"></div>
</aside>`
}

/** CSS for the panel. Uses VS Code theme variables when present, else the page's --dv-* variables. */
export function detailsPanelCss(): string {
  return `
.details {
  position: absolute;
  top: 0; right: 0; bottom: 0;
  width: min(380px, 85%);
  background: var(--vscode-sideBar-background, var(--dv-bg));
  border-left: 1px solid var(--vscode-panel-border, var(--dv-border));
  display: flex;
  flex-direction: column;
  z-index: 5;
  cursor: default;
  font-size: 12px;
}
.details[hidden] { display: none; }
.details-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--vscode-panel-border, var(--dv-border)); }
.details-kind { font-size: 11px; opacity: 0.7; }
.details-name { font-size: 14px; font-weight: 600; word-break: break-all; }
.details-close { background: none; border: none; color: inherit; font-size: 18px; line-height: 1; cursor: pointer; opacity: 0.7; }
.details-close:hover { opacity: 1; }
.details-body { overflow: auto; padding: 8px 12px 16px; user-select: text; }
.details-body h4 { margin: 12px 0 4px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }
.details-body dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 10px; margin: 4px 0; }
.details-body dt { opacity: 0.7; }
.details-body dd { margin: 0; word-break: break-all; }
.details-op { border-top: 1px solid var(--vscode-panel-border, var(--dv-border)); padding-top: 6px; margin-top: 8px; }
.details-op:first-of-type { border-top: none; margin-top: 0; }
.details-attempts { width: 100%; border-collapse: collapse; margin: 4px 0; }
.details-attempts th, .details-attempts td { text-align: left; padding: 2px 6px 2px 0; vertical-align: top; }
.details-attempts th { font-weight: 500; opacity: 0.7; }
.details-error { color: var(--vscode-errorForeground, #f85149); white-space: pre-wrap; }
.details-status { display: inline-flex; align-items: center; gap: 5px; }
.details-status::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--dv-run, #8b949e); }
.details pre { margin: 4px 0; padding: 6px 8px; max-height: 220px; overflow: auto; background: var(--vscode-textCodeBlock-background, rgba(127,127,127,0.1)); border-radius: 3px; font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.details-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 4px; }
.details-actions button, .details-more {
  background: var(--vscode-button-secondaryBackground, var(--dv-card));
  border: none;
  color: var(--vscode-button-secondaryForeground, var(--dv-fg));
  padding: 3px 8px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 12px;
}
.details-actions button:hover { background: var(--vscode-button-secondaryHoverBackground, var(--dv-border)); }
.details-note { opacity: 0.7; margin: 4px 0; }
.details { color: var(--dv-fg); font-family: inherit; }
.details button:disabled { opacity: 0.5; cursor: default; }
`
}

/** Script for the panel. Run it after the markup and the run-details element. */
export function detailsPanelScript(): string {
  return String.raw`
// Details of a node with run data, opened by clicking it. Built with DOM calls and
// textContent only, since labels, errors and payloads come from the run.
const host = window.durableVizHost || {};
let runDetails = JSON.parse(document.getElementById('run-details').textContent || '{}');
const detailsEl = document.getElementById('details');
const detailsBody = document.getElementById('details-body');
const MAX_OPERATIONS = 25;
const STATUS_TEXT = { RUNNING: 'Running', SUCCEEDED: 'Succeeded', FAILED: 'Failed', TIMED_OUT: 'Timed out', STOPPED: 'Stopped', PAUSING: 'Pausing', PAUSED: 'Paused', DELETING: 'Deleting', running: 'Running', retrying: 'Retrying', waiting: 'Waiting', callback: 'Waiting for callback', succeeded: 'Succeeded', failed: 'Failed', timedOut: 'Timed out', stopped: 'Stopped', cancelled: 'Cancelled', notRun: 'Not run' };
// Sub types the SDKs write for their own operations. Only custom ones are worth showing.
const STANDARD_SUB_TYPES = ['Step', 'Wait', 'Callback', 'ChainedInvoke', 'Parallel', 'ParallelBranch', 'Map', 'MapIteration', 'WaitForCallback', 'WaitForCondition', 'RunInChildContext', 'WithRetry'];
const KIND_TEXT = { execution: 'Execution', step: 'Step', invoke: 'Invoke', parallel: 'Parallel', map: 'Map', wait: 'Wait', waitForCallback: 'Wait for callback', createCallback: 'Callback', callback: 'Callback', waitForCondition: 'Wait for condition', runInChildContext: 'Child context', context: 'Child context', withRetry: 'Retry block', branch: 'Parallel branch', iteration: 'Map item', promiseAll: 'All', promiseAny: 'Any', promiseRace: 'Race', promiseAllSettled: 'All settled', microvm: 'MicroVM', agentcore: 'AgentCore' };
let shownNodeId;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function formatMs(ms) {
  if (ms === undefined || ms === null) return '';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' s';
  if (ms < 3600000) return (ms / 60000).toFixed(1) + ' min';
  return (ms / 3600000).toFixed(1) + ' h';
}
// Dates follow the page's locale, or with dateFormat 'iso' read 2026-12-08 13:27:24. Both use the local time zone.
const DATE_FORMAT = host.dateFormat === 'iso' ? 'iso' : 'locale';
function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (DATE_FORMAT === 'locale') return date.toLocaleString();
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}
// Times outside the panel, such as the banner and the execution list, carry data-time and an
// optional data-time-prefix, and are formatted here so the whole page uses one format.
function formatTimes() {
  document.querySelectorAll('[data-time]').forEach((node) => {
    node.textContent = (node.dataset.timePrefix || '') + formatTime(node.dataset.time);
  });
}
formatTimes();
function statusNode(status) {
  const node = el('span', STATUS_TEXT[status] || status, 'details-status dv-run-' + String(status).toLowerCase().replace('_', ''));
  return node;
}
function fields(rows) {
  const dl = el('dl');
  rows.forEach(([label, value]) => {
    if (value === undefined || value === null || value === '') return;
    dl.appendChild(el('dt', label));
    const dd = el('dd');
    if (value instanceof Node) dd.appendChild(value); else dd.textContent = String(value);
    dl.appendChild(dd);
  });
  return dl;
}
function attemptsTable(attempts) {
  const table = el('table', null, 'details-attempts');
  const head = el('tr');
  ['#', 'Result', 'Time', 'Retry in'].forEach((title) => head.appendChild(el('th', title)));
  table.appendChild(head);
  attempts.forEach((attempt) => {
    const row = el('tr');
    row.appendChild(el('td', attempt.attempt));
    const result = el('td');
    result.appendChild(statusNode(attempt.status));
    if (attempt.error && attempt.error.message) result.appendChild(el('div', (attempt.error.type ? attempt.error.type + ': ' : '') + attempt.error.message, 'details-error'));
    row.appendChild(result);
    const ms = attempt.startedAt && attempt.endedAt ? Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt) : undefined;
    row.appendChild(el('td', formatMs(ms)));
    row.appendChild(el('td', attempt.nextAttemptDelaySeconds !== undefined ? attempt.nextAttemptDelaySeconds + ' s' : ''));
    table.appendChild(row);
  });
  return table;
}
function prettyJson(text) {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
function operationSection(op, index, total) {
  const section = el('div', null, 'details-op');
  section.dataset.operationId = op.id;
  if (total > 1) section.appendChild(el('h4', (op.name || 'Run') + ' (' + (index + 1) + ' of ' + total + ')'));
  const showAttempts = op.attempts && op.attempts.length > 0 && (op.attempts.length > 1 || op.attempts[0].status === 'failed');
  section.appendChild(fields([
    ['Status', total > 1 ? statusNode(op.status) : undefined],
    ['Started', formatTime(op.startedAt)],
    ['Time', formatMs(op.durationMs)],
    ['Target', op.target],
    ['Tenant', op.tenantId],
    ['Sub type', STANDARD_SUB_TYPES.includes(op.subType) ? undefined : op.subType],
    ['Callback id', op.callbackId],
    ['Operation id', op.id],
  ]));
  // A failed step's error is in its attempts table, so show it here only without one.
  if (op.error && op.error.message && !showAttempts) section.appendChild(el('div', (op.error.type ? op.error.type + ': ' : '') + op.error.message, 'details-error'));
  if (showAttempts) {
    section.appendChild(el('h4', 'Attempts'));
    section.appendChild(attemptsTable(op.attempts));
  }
  section.appendChild(el('div', null, 'details-payloads'));
  return section;
}
function formatSeconds(seconds) {
  if (seconds === undefined || seconds === null) return '';
  return formatMs(seconds * 1000);
}
// The execution as a whole: What the console shows on its Details tab.
function showExecution(detail) {
  const run = detail.execution;
  const timeoutAt = run.startedAt && run.executionTimeout && (run.status === 'RUNNING' || run.status === 'PAUSING' || run.status === 'PAUSED')
    ? formatTime(new Date(Date.parse(run.startedAt) + run.executionTimeout * 1000).toISOString())
    : undefined;
  const section = el('div', null, 'details-op');
  section.dataset.operationId = run.executionArn;
  section.appendChild(fields([
    ['Status', statusNode(run.status)],
    ['Started', formatTime(run.startedAt)],
    ['Ended', formatTime(run.endedAt)],
    ['Duration', formatMs(run.durationMs)],
    ['Invocations', run.invocations],
    ['Times out at', timeoutAt],
  ]));
  if (run.error && run.error.message) section.appendChild(el('div', (run.error.type ? run.error.type + ': ' : '') + run.error.message, 'details-error'));
  if (run.pause) {
    section.appendChild(el('h4', 'Paused'));
    section.appendChild(fields([
      ['Requested', formatTime(run.pause.requestedAt)],
      ['Reason', run.pause.reason],
      ['Timeout paused', run.pause.timeoutPaused === undefined ? undefined : (run.pause.timeoutPaused ? 'Yes' : 'No')],
    ]));
  }
  section.appendChild(el('h4', 'Execution'));
  section.appendChild(fields([
    ['Name', run.name],
    ['Invocation ID', run.invocationId],
    ['ARN', run.executionArn],
    ['Function', run.functionArn],
    ['Version', run.version],
  ]));
  section.appendChild(el('h4', 'Configuration'));
  section.appendChild(fields([
    ['Timeout', formatSeconds(run.executionTimeout)],
    ['Retention', run.retentionPeriodInDays !== undefined ? run.retentionPeriodInDays + ' days' : undefined],
    ['X-Ray trace', run.traceHeader],
    ['KMS key', run.kmsKeyArn || 'AWS owned key'],
  ]));
  section.appendChild(el('div', null, 'details-payloads'));

  const actions = el('div', null, 'details-actions');
  if (detail.sourceLine && host.goToLine) {
    const go = el('button', 'Go to handler');
    go.onclick = () => host.goToLine(detail.sourceLine);
    actions.appendChild(go);
  }
  if (host.loadPayloads) {
    const load = el('button', 'Load input and result');
    load.id = 'load-payloads';
    load.onclick = () => {
      load.disabled = true;
      load.textContent = 'Loading\u2026';
      host.loadPayloads(detail.nodeId, [run.executionArn]);
    };
    actions.appendChild(load);
  }
  if (actions.childNodes.length > 0) detailsBody.appendChild(actions);
  detailsBody.appendChild(section);
}
function showDetails(nodeId) {
  const detail = runDetails[nodeId];
  if (!detail) return;
  shownNodeId = nodeId;
  document.getElementById('details-kind').textContent = KIND_TEXT[detail.kind] || detail.kind;
  document.getElementById('details-name').textContent = detail.label;
  detailsBody.replaceChildren();
  if (detail.execution) {
    showExecution(detail);
    detailsEl.hidden = false;
    return;
  }

  const operations = detail.operations || [];
  const summary = [['Status', statusNode(detail.status)]];
  if (operations.length > 1) summary.push(['Ran', operations.length + ' times']);
  // Without an editor to jump to, show where the operation is.
  if (detail.sourceLine && !host.goToLine) summary.push(['Line', detail.sourceLine]);
  detailsBody.appendChild(fields(summary));

  const actions = el('div', null, 'details-actions');
  if (detail.sourceLine && host.goToLine) {
    const go = el('button', 'Go to line ' + detail.sourceLine);
    go.onclick = () => host.goToLine(detail.sourceLine);
    actions.appendChild(go);
  }
  const shown = operations.slice(0, MAX_OPERATIONS);
  if (shown.length > 0 && host.loadPayloads) {
    const load = el('button', 'Load input and result');
    load.id = 'load-payloads';
    load.onclick = () => {
      load.disabled = true;
      load.textContent = 'Loading\u2026';
      host.loadPayloads(nodeId, shown.map((op) => op.id));
    };
    actions.appendChild(load);
  }
  detailsBody.appendChild(actions);

  if (detail.status === 'notRun') detailsBody.appendChild(el('p', 'This run did not reach this operation.', 'details-note'));
  shown.forEach((op, index) => detailsBody.appendChild(operationSection(op, index, operations.length)));
  if (operations.length > shown.length) {
    detailsBody.appendChild(el('p', 'Showing the first ' + shown.length + ' of ' + operations.length + ' runs.', 'details-note'));
  }
  detailsEl.hidden = false;
}
function showPayloads(nodeId, payloads) {
  if (nodeId !== shownNodeId) return;
  const load = document.getElementById('load-payloads');
  if (load) {
    const row = load.parentElement;
    load.remove();
    if (row && row.childElementCount === 0) row.remove();
  }
  detailsBody.querySelectorAll('.details-op').forEach((section) => {
    const target = section.querySelector('.details-payloads');
    const data = payloads[section.dataset.operationId];
    target.replaceChildren();
    // Error messages are already on the page. Only error data and stack traces are new.
    const errorDetails = data ? data.errors.filter((error) => error.data || (error.stackTrace && error.stackTrace.length)) : [];
    if (!data || (!data.input && !data.result && errorDetails.length === 0)) {
      target.appendChild(el('p', 'No input, result or error details recorded for this operation.', 'details-note'));
      return;
    }
    if (data.input) { target.appendChild(el('h4', 'Input')); target.appendChild(el('pre', prettyJson(data.input))); }
    if (data.result) { target.appendChild(el('h4', 'Result')); target.appendChild(el('pre', prettyJson(data.result))); }
    errorDetails.forEach((error) => {
      target.appendChild(el('h4', 'Error details'));
      target.appendChild(el('div', (error.type ? error.type + ': ' : '') + (error.message || ''), 'details-error'));
      if (error.data) target.appendChild(el('pre', prettyJson(error.data)));
      if (error.stackTrace && error.stackTrace.length) target.appendChild(el('pre', error.stackTrace.join('\n')));
    });
    if (data.truncated) target.appendChild(el('p', 'A payload was too large for the history and is cut off.', 'details-note'));
  });
}
function close() { detailsEl.hidden = true; shownNodeId = undefined; }
function payloadsFailed(nodeId) {
  if (nodeId !== shownNodeId) return;
  const load = document.getElementById('load-payloads');
  if (load) { load.disabled = false; load.textContent = 'Load input and result'; }
}
// New details for the same run, from a live update. An open node is shown again only when
// its details changed, so loaded payloads and the scroll position stay otherwise.
function update(details) {
  const previous = runDetails;
  runDetails = details || {};
  if (shownNodeId === undefined) return;
  const detail = runDetails[shownNodeId];
  if (!detail) { close(); return; }
  if (JSON.stringify(detail) === JSON.stringify(previous[shownNodeId])) return;
  const scrollTop = detailsBody.scrollTop;
  showDetails(shownNodeId);
  detailsBody.scrollTop = scrollTop;
}
window.onRunNodeClick = showDetails;
window.durableVizDetails = { show: showDetails, showPayloads, payloadsFailed, close, update, formatTimes };
document.getElementById('details-close').onclick = close;
// Keep the diagram's pan and zoom from reacting to drags and scrolls inside the details.
['mousedown', 'wheel'].forEach((type) => detailsEl.addEventListener(type, (event) => event.stopPropagation()));
window.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
`
}

/** Node details as JSON for a script element. Escapes < so labels and error text can't close the element. */
export function detailsJson(details: unknown): string {
  return JSON.stringify(details ?? {}).replace(/</g, '\\u003c')
}
