/**
 * Python parser for durable function handlers.
 *
 * Uses regex-based parsing to find @durable_execution decorated handlers
 * and extract durable primitives. Python SDK uses snake_case method names:
 *
 *   context.step()              → step
 *   context.invoke()            → invoke
 *   context.parallel()          → parallel
 *   context.map()               → map
 *   context.wait()              → wait
 *   context.wait_for_callback() → waitForCallback
 *   context.create_callback()   → createCallback
 *   context.wait_for_condition()→ waitForCondition
 *   context.run_in_child_context() → runInChildContext
 */

import { readFileSync } from 'node:fs'
import type { HandlerDefaults, TryCatch, WorkflowNode, WorkflowBranch, WorkflowGraph } from '../graph.js'
import { applyHandlerDefaults, buildEdges, catchCount, hasOperation, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { detectPythonOtel } from '../otel.js'
import { applyFlowPatches, markLoopJump, type LoopScope } from './flow-patches.js'
import { basename } from 'node:path'

let nodeCounter = 0
function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}
function resetIds(): void {
  nodeCounter = 0
}

// ---------------------------------------------------------------------------
// Primitive mapping: Python method name → graph NodeKind
// ---------------------------------------------------------------------------

interface PrimitiveInfo {
  kind: WorkflowNode['kind']
  idPrefix: string
}

const PRIMITIVES: Record<string, PrimitiveInfo> = {
  'step': { kind: 'step', idPrefix: 'step' },
  'invoke': { kind: 'invoke', idPrefix: 'invoke' },
  'parallel': { kind: 'parallel', idPrefix: 'parallel' },
  'map': { kind: 'map', idPrefix: 'map' },
  'wait': { kind: 'wait', idPrefix: 'wait' },
  'wait_for_callback': { kind: 'waitForCallback', idPrefix: 'callback' },
  'create_callback': { kind: 'createCallback', idPrefix: 'createcb' },
  'wait_for_condition': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'run_in_child_context': { kind: 'runInChildContext', idPrefix: 'child' },
  'with_retry': { kind: 'withRetry', idPrefix: 'retry' },
}

/**
 * Position of the `name` parameter among a call's positional arguments, from the SDK's signatures
 * (`step(func, name=None, config=None)`, `map(inputs, func, name=None, config=None)`,
 * `wait(duration, name=None)`, `wait_for_condition(check, config, name=None)`, ...).
 * `invoke` reads its own arguments.
 */
const NAME_POSITION: Record<string, number> = {
  step: 1,
  map: 2,
  parallel: 1,
  wait: 1,
  wait_for_callback: 1,
  create_callback: 0,
  wait_for_condition: 2,
  run_in_child_context: 1,
}

/** Operations that take their name from the function they run (the SDK's `_resolve_step_name`), passed first. */
const FUNCTION_FIRST = new Set(['step', 'wait_for_callback', 'run_in_child_context'])

// ---------------------------------------------------------------------------
// Python-specific parsing
// ---------------------------------------------------------------------------

/**
 * Find the context parameter name from a @durable_execution handler.
 * Pattern: def handler(event: dict, context: DurableContext)
 * Returns the parameter name (e.g. "context", "ctx").
 */
function findContextParam(source: string, handlerBody: string): string[] {
  const bodyIndex = source.indexOf(handlerBody)
  const prefix = bodyIndex >= 0 ? source.slice(0, bodyIndex) : source
  const defs = [...prefix.matchAll(/def\s+\w+\s*\(/g)]
  const lastDef = defs[defs.length - 1]
  const open = lastDef ? lastDef.index! + lastDef[0].length - 1 : -1
  const close = open === -1 ? -1 : matchingParen(prefix, open)
  const signature = close === -1 ? '' : prefix.slice(open + 1, close)
  const names = [...signature.matchAll(/(\w+)\s*:\s*DurableContext/g)].map((match) => match[1])
  if (names.length === 0) {
    return ['context', 'ctx']
  }
  return names
}

/** The offset after the parenthesized arguments that follow `pos` (after blank space), or `pos` if none follow. */
function skipArguments(code: string, pos: number): number {
  let k = pos
  while (k < code.length && (code[k] === ' ' || code[k] === '\t')) k++
  if (code[k] !== '(') return pos
  return matchingParen(code, k) + 1 || pos
}

/** The offset of the `)` that closes the `(` at `open`, skipping strings, or -1. */
function matchingParen(code: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote || ch === '\n') quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth++
    } else if (ch === ')' && --depth === 0) {
      return i
    }
  }
  return -1
}

/** The offset just after the colon that ends a def signature whose `(` is at `open`, or -1. */
function skipSignature(code: string, open: number): number {
  const close = matchingParen(code, open)
  if (close === -1) return -1
  // A return annotation sits between the parentheses and the colon: `-> dict[str, Any]:`.
  const colon = code.indexOf(':', close)
  return colon === -1 ? -1 : colon + 1
}

/**
 * Extract the handler function body starting from @durable_execution.
 * Returns the text of the decorated function.
 */
function extractHandlerBody(source: string): string | null {
  // Search a copy without comments, so `@durable_execution` in a comment isn't taken
  // for the decorator. Offsets match the source, since comments become spaces.
  const code = blankComments(source)

  // Find the @durable_execution decorator, then the def it decorates. Other decorators can sit
  // above or below it (`@metrics.log_metrics(...)`), and their arguments can span lines.
  for (const decorator of code.matchAll(/(?<![\w.])@durable_execution\b/g)) {
    let pos = decorator.index! + decorator[0].length
    pos = skipArguments(code, pos)
    // Step over the decorators below it.
    for (;;) {
      const next = /^\s*@[\w.]+/.exec(code.slice(pos))
      if (!next) break
      pos = skipArguments(code, pos + next[0].length)
    }
    const def = /^\s*(?:async\s+)?def\s+\w+\s*\(/.exec(code.slice(pos))
    if (!def) continue
    const signatureEnd = skipSignature(code, pos + def[0].length - 1)
    if (signatureEnd === -1) continue
    return extractPythonBlock(source, signatureEnd)
  }

  // Functional entry point: handler = durable_execution(handler_fn, ...)
  const functional = code.match(/durable_execution\s*\(\s*(\w+)\s*(?:,|\))/)
  if (!functional) return null

  const fnName = functional[1]
  const fnMatch = new RegExp(`def\\s+${fnName}\\s*\\(`).exec(code)
  if (!fnMatch) return null

  const startIdx = skipSignature(code, fnMatch.index + fnMatch[0].length - 1)
  if (startIdx === -1) return null
  return extractPythonBlock(source, startIdx)
}

/**
 * Extract a Python block (indentation-based) starting after a colon.
 */
function extractPythonBlock(source: string, startIdx: number): string {
  const lines = source.slice(startIdx).split('\n')
  const bodyLines: string[] = []
  let baseIndent: number | null = null

  for (const line of lines) {
    // Skip empty lines at the start
    if (baseIndent === null) {
      if (line.trim() === '') continue
      baseIndent = line.length - line.trimStart().length
      if (baseIndent === 0) break // not indented = not part of function body
      bodyLines.push(line)
      continue
    }

    // Empty lines are part of the block
    if (line.trim() === '') {
      bodyLines.push(line)
      continue
    }

    if (line[0] === CONTINUATION) {
      bodyLines.push(line)
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent < baseIndent) break // dedented = end of block
    bodyLines.push(line)
  }

  return bodyLines.join('\n')
}

interface PythonHelper {
  body: string
  contextParam: string
  offset: number
}

/**
 * Find helper functions that accept DurableContext and contain durable calls.
 */
function findHelperFunctions(source: string): Map<string, PythonHelper> {
  const helpers = new Map<string, PythonHelper>()
  // Match: def func_name(..., param: DurableContext, ...):
  const funcPattern = /def\s+(\w+)\s*\(([^)]*DurableContext[^)]*)\)[^:]*:/g
  let match

  while ((match = funcPattern.exec(source)) !== null) {
    const funcName = match[1]
    const contextParam = match[2].match(/(\w+)\s*:\s*DurableContext/)?.[1]
    if (!contextParam) continue

    const startIdx = match.index + match[0].length
    const body = extractPythonBlock(source, startIdx)

    // Check if the body contains durable calls, or hands the context to another function
    // (an extension operation such as `decide.check(ctx, ...)`, or another helper).
    const hasContextCall = Object.keys(PRIMITIVES).some((method) =>
      body.includes(`${contextParam}.${method}(`)
    ) || new RegExp(`[\\w.]\\s*\\(\\s*${contextParam}\\s*[,)]`).test(body)

    if (hasContextCall) {
      helpers.set(funcName, {
        body,
        contextParam,
        offset: lineOfSubstring(source, body),
      })
    }
  }

  return helpers
}

/**
 * A function defined in the file, read as a helper from its first parameter: a nested `def body(child):`
 * that is passed to an operation and has no DurableContext annotation.
 */
function defAsHelper(source: string, name: string): PythonHelper | undefined {
  const def = findDefinitions(source).get(name)
  if (!def) return undefined
  const contextParam = new RegExp(`def\\s+${escapeRegExp(name)}\\s*\\(\\s*(\\w+)`).exec(source)?.[1]
  if (!contextParam) return undefined
  const body = extractPythonBlock(source, def.bodyStart)
  const leadingBlank = source.slice(def.bodyStart).split('\n').slice(1).findIndex((l) => l.trim() !== '')
  const offset = source.slice(0, def.bodyStart).split('\n').length + 1 + Math.max(leadingBlank, 0)
  return { body, contextParam, offset }
}

/**
 * Compute the 1-based line number of a substring within the full source.
 */
function lineOfSubstring(source: string, substring: string): number {
  const idx = source.indexOf(substring)
  if (idx === -1) return 0
  return source.slice(0, idx).split('\n').length
}

// ---------------------------------------------------------------------------
// MicroVM extension detection
// ---------------------------------------------------------------------------

interface PythonMicrovmHandler {
  body: string
  vmParam: string
  contextParam: string
  offset: number
}

/** The extension families that run a job elsewhere. Each has a one-job call and a session call. */
type ComputeFamily = 'microvm' | 'agentcore'

/** Subtype the `decider` and `llm` extension operations record on their steps. */
const AI_OPERATIONS: Record<string, { subType: string; defaultName: string }> = {
  check: { subType: 'DeciderCheck', defaultName: 'decider.check' },
  classify: { subType: 'DeciderClassify', defaultName: 'decider.classify' },
  label: { subType: 'DeciderLabel', defaultName: 'decider.label' },
  score: { subType: 'DeciderScore', defaultName: 'decider.score' },
  ask: { subType: 'LlmAsk', defaultName: 'llm.ask' },
}

interface PythonMicrovmInfo {
  microvmNames: Set<string>
  sessionNames: Set<string>
  agentcoreNames: Set<string>
  agentcoreSessionNames: Set<string>
  /** Variables holding a `decider()` or `llm()` object, mapped to the factory. */
  aiHandles: Map<string, 'decider' | 'llm'>
  handlers: Map<string, PythonMicrovmHandler>
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Collect imported MicroVM functions and named session handlers. */
function findMicrovmInfo(source: string): PythonMicrovmInfo {
  const microvmNames = new Set<string>()
  const sessionNames = new Set<string>()
  const agentcoreNames = new Set<string>()
  const agentcoreSessionNames = new Set<string>()
  const aiFactories = new Map<string, 'decider' | 'llm'>()

  // Imports and assignments are read from the code without comments.
  const code = blankComments(source)
  type ModuleFamily = 'microvm' | 'agentcore' | 'ai'
  const familyOf = (module: string): ModuleFamily | undefined => {
    if (/(^|\.)compute\.microvm(\.\w+)?$/.test(module)) return 'microvm'
    if (/(^|\.)compute\.agentcore(\.\w+)?$/.test(module)) return 'agentcore'
    if (/(^|[._])extensions\.ai(\.\w+)?$/.test(module)) return 'ai'
    return undefined
  }
  const addMember = (family: ModuleFamily, name: string, local: string) => {
    if (family === 'microvm' && name === 'microvm') microvmNames.add(local)
    if (family === 'microvm' && name === 'microvm_session') sessionNames.add(local)
    if (family === 'agentcore' && name === 'agentcore') agentcoreNames.add(local)
    if (family === 'agentcore' && name === 'agentcore_session') agentcoreSessionNames.add(local)
    if (family === 'ai' && (name === 'decider' || name === 'llm')) aiFactories.set(local, name)
  }
  const addModuleAlias = (family: ModuleFamily, alias: string) => {
    for (const name of ['microvm', 'microvm_session', 'agentcore', 'agentcore_session', 'decider', 'llm']) {
      addMember(family, name, `${alias}.${name}`)
    }
  }

  // from ...compute.agentcore import agentcore, agentcore_session as session
  // from ...extensions import ai            (the module itself)
  const importPattern = /from\s+([A-Za-z0-9_.]+)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/g
  for (const match of code.matchAll(importPattern)) {
    const family = familyOf(match[1])
    const imported = match[2] ?? match[3] ?? ''
    for (const item of imported.split(',')) {
      const cleaned = item.trim()
      if (!cleaned) continue
      const [original, alias] = cleaned.split(/\s+as\s+/)
      const name = original.trim()
      const local = alias?.trim() || name
      if (family) addMember(family, name, local)
      const submodule = familyOf(`${match[1]}.${name}`)
      if (submodule && !family) addModuleAlias(submodule, local)
    }
  }
  // import ...extensions.ai as ai
  for (const match of code.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)\s+as\s+(\w+)/gm)) {
    const family = familyOf(match[1])
    if (family) addModuleAlias(family, match[2])
  }

  // decide = decider(...), model: Llm = llm(...) and self.model = llm(...)
  const aiHandles = new Map<string, 'decider' | 'llm'>()
  for (const [factory, kind] of aiFactories) {
    const assign = new RegExp(`^[ \\t]*([\\w.]+)\\s*(?::[^=\\n]+)?=\\s*${escapeRegExp(factory)}\\s*\\(`, 'gm')
    for (const match of code.matchAll(assign)) aiHandles.set(match[1], kind)
  }

  const handlers = new Map<string, PythonMicrovmHandler>()
  const funcPattern = /def\s+(\w+)\s*\(([^)]*)\)[^:]*:/g
  for (const match of source.matchAll(funcPattern)) {
    const contextParam = match[2].match(/(\w+)\s*:\s*DurableContext/)?.[1]
    if (!contextParam) continue
    const vmParam = match[2].match(/^\s*(\w+)/)?.[1]
    if (!vmParam || vmParam === contextParam) continue

    const startIdx = match.index! + match[0].length
    const body = extractPythonBlock(source, startIdx)
    if (!body) continue
    handlers.set(match[1], {
      body,
      vmParam,
      contextParam,
      offset: lineOfSubstring(source, body),
    })
  }

  return { microvmNames, sessionNames, agentcoreNames, agentcoreSessionNames, aiHandles, handlers }
}

/** Find a bare MicroVM function call on a source line. */
function matchMicrovmCall(line: string, names: Set<string>): string | undefined {
  for (const name of names) {
    if (new RegExp(`(^|[^\\w.])${escapeRegExp(name)}\\s*\\(`).test(line)) return name
  }
  return undefined
}

/** Extract the operation name from the second positional argument. */
function extractMicrovmCallName(callText: string, callee: string): string | undefined {
  return callText.match(new RegExp(`${escapeRegExp(callee)}\\s*\\(\\s*\\w+\\s*,\\s*["']([^"']+)["']`))?.[1]
}

/** Extract the job name from `vm.invoke(ctx, "name", ...)`. */
function extractMicrovmJobName(callText: string): string | undefined {
  return callText.match(/\.invoke\s*\(\s*\w+\s*,\s*["']([^"']+)["']/)?.[1]
}

/** The string `name=` keyword argument of the call `callee(...)` that starts on line `lineIdx`, ignoring nested calls. */
function aiStepName(lines: string[], lineIdx: number, callee: string): string | undefined {
  const { text } = callSpan(lines, lineIdx)
  const open = new RegExp(`${escapeRegExp(callee)}\\s*\\(`).exec(text)
  if (!open) return undefined
  const nameArg = parseArgsAt(text, open.index + open[0].length - 1).find((arg) => arg.keyword === 'name')
  return nameArg && stringLiteral(nameArg.value)
}

/** Remove a trailing # comment from a line, ignoring # inside quoted strings. */
function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

/**
 * The source with comments and the insides of triple-quoted strings replaced by spaces.
 * Newlines stay, so offsets and line numbers match the original. A triple-quoted string becomes
 * an empty string (`""` then spaces), so it still reads as a string and no line of it starts in column 0. Single-line strings are left
 * as they are, since operation names are read from them.
 */
/** Starts a line that continues a multi-line string, in masked source. */
const CONTINUATION = '\u00a0'

function maskPython(source: string): string {
  const out = source.split('')
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '#') {
      let end = source.indexOf('\n', i)
      if (end === -1) end = source.length
      blank(i, end)
      i = end
    } else if (ch === '"' || ch === "'") {
      if (source.startsWith(ch.repeat(3), i)) {
        // Triple-quoted: runs to the next unescaped triple quote.
        let k = i + 3
        while (k < source.length && !source.startsWith(ch.repeat(3), k)) k += source[k] === '\\' ? 2 : 1
        const end = Math.min(k + 3, source.length)
        blank(i, end)
        out[i] = '"'
        out[i + 1] = '"'
        // Code after the closing quotes on a line that starts inside the string (`""",` in column 0)
        // must not read as a dedent. The line starts with a no-break space, which block detection skips.
        const eol = source.indexOf('\n', end)
        if (source.slice(i, end).includes('\n') && /\S/.test(source.slice(end, eol === -1 ? source.length : eol))) {
          out[source.lastIndexOf('\n', end - 1) + 1] = CONTINUATION
        }
        i = end
      } else {
        // Single-line string: skip to the closing quote, or the end of the line.
        let k = i + 1
        while (k < source.length && source[k] !== ch && source[k] !== '\n') k += source[k] === '\\' ? 2 : 1
        i = k + 1
      }
    } else {
      i++
    }
  }
  return out.join('')
}

/** The source with every # comment replaced by spaces, so offsets stay the same. */
function blankComments(source: string): string {
  return source
    .split('\n')
    .map((line) => stripComment(line).padEnd(line.length))
    .join('\n')
}

/** Split on commas that are not inside brackets or strings. Each part keeps its start offset. */
function splitTopLevel(text: string): { text: string; start: number }[] {
  const parts: { text: string; start: number }[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  // Inside a lambda's parameter list (`lambda ctx, item: ...`), commas don't end the argument.
  let inLambdaParams = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
    } else if (depth === 0 && !inLambdaParams && /^lambda\b/.test(text.slice(i)) && !/\w/.test(text[i - 1] ?? '')) {
      inLambdaParams = true
      i += 'lambda'.length - 1
    } else if (ch === ':' && depth === 0 && inLambdaParams) {
      inLambdaParams = false
    } else if (ch === ',' && depth === 0 && !inLambdaParams) {
      parts.push({ text: text.slice(start, i), start })
      start = i + 1
    }
  }
  parts.push({ text: text.slice(start), start })
  return parts.filter((part) => part.text.trim() !== '')
}

interface CallArg {
  keyword?: string
  value: string
  /** Offset of the value within the text the arguments were parsed from. */
  start: number
}

/** Parse the arguments of the call whose opening parenthesis is at `parenIdx`. */
function parseArgsAt(text: string, parenIdx: number): CallArg[] {
  let depth = 0
  let quote: string | null = null
  let end = text.length
  for (let i = parenIdx; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const inner = text.slice(parenIdx + 1, end)
  return splitTopLevel(inner).map((part) => {
    const base = parenIdx + 1 + part.start
    const keyword = part.text.match(/^\s*(\w+)\s*=(?!=)\s*([\s\S]*)$/)
    if (keyword) {
      return { keyword: keyword[1], value: keyword[2].trim(), start: base + part.text.length - keyword[2].length }
    }
    return { value: part.text.trim(), start: base + Math.max(part.text.search(/\S/), 0) }
  })
}

/** The text of a string literal, with f-string placeholders shown as `*`. */
function stringLiteral(expr: string): string | undefined {
  const match = expr.trim().match(/^(f?)(["'])((?:\\[\s\S]|(?!\2)[^\\])*)\2$/)
  if (!match) return undefined
  return match[1] ? match[3].replace(/\{[^}]*\}/g, '?') : match[3]
}

/**
 * The first string literal of an expression that is more than one literal, such as
 * `"a-" + str(i)`, `"x" if ok else "y"` or `"lit" "eral"`. A value with no leading literal gives undefined.
 */
function leadingStringLiteral(expr: string): string | undefined {
  const match = expr.trim().match(/^(f?)(["'])((?:\\[\s\S]|(?!\2)[^\\])*)\2/)
  if (!match) return undefined
  return match[1] ? match[3].replace(/\{[^}]*\}/g, '?') : match[3]
}

let stringConstants = new Map<string, string>()

/**
 * Names assigned one string literal in the file, at module level or inside a function:
 * `REVIEW_OPERATION_NAME = 'review'`, `NAME: str = "x"`. A name assigned different values is left out.
 */
function findStringConstants(source: string): Map<string, string> {
  const found = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const match of source.matchAll(/^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=(?!=)[ \t]*((?:f?(["'])(?:\\[\s\S]|(?!\3)[^\\\n])*\3[ \t]*)+)$/gm)) {
    const value = match[2].trim()
    // One literal only: adjacent literals and f-strings are not plain constants.
    if (value.startsWith('f')) continue
    const text = stringLiteral(value)
    if (text === undefined) continue
    if (found.has(match[1]) && found.get(match[1]) !== text) ambiguous.add(match[1])
    found.set(match[1], text)
  }
  for (const name of ambiguous) found.delete(name)
  return found
}

/**
 * The name an expression gives an operation: a string literal, the leading literal of an expression, or a
 * variable holding a string constant from the file. Undefined when the value is not known from the source.
 */
function operationNameValue(expr: string): string | undefined {
  const literal = stringLiteral(expr) || leadingStringLiteral(expr)
  if (literal) return literal
  const name = expr.trim()
  return /^[A-Za-z_]\w*$/.test(name) ? stringConstants.get(name) : undefined
}

interface PythonDef {
  /** 1-based line of the `def`. */
  line: number
  /** Offset just after the colon that ends the signature. */
  bodyStart: number
  /** name= argument of a decorator such as @durable_parallel_branch(name="x"). */
  decoratorName?: string
}

let defsCache: { source: string; defs: Map<string, PythonDef> } | undefined

/** Every function definition in the file, with its line and any decorator name. */
function findDefinitions(source: string): Map<string, PythonDef> {
  if (defsCache?.source === source) return defsCache.defs
  const defs = new Map<string, PythonDef>()
  const sourceLines = source.split('\n')
  const pattern = /^[ \t]*(?:async\s+)?def\s+(\w+)\s*\(/gm
  let match
  while ((match = pattern.exec(source)) !== null) {
    const parenIdx = match.index + match[0].length - 1
    let depth = 0
    let close = -1
    for (let i = parenIdx; i < source.length; i++) {
      if (source[i] === '(') depth++
      else if (source[i] === ')' && --depth === 0) {
        close = i
        break
      }
    }
    if (close === -1) continue
    const colon = source.indexOf(':', close)
    if (colon === -1) continue
    const line = source.slice(0, match.index).split('\n').length
    let decoratorName: string | undefined
    for (let l = line - 2; l >= 0 && sourceLines[l].trim().startsWith('@'); l--) {
      decoratorName ??= sourceLines[l].match(/name\s*=\s*["']([^"']+)["']/)?.[1]
    }
    if (!defs.has(match[1])) defs.set(match[1], { line, bodyStart: colon + 1, decoratorName })
  }
  defsCache = { source, defs }
  return defs
}

/** 1-based line where the last top-level statement of a block starts. */
function lastStatementLine(body: string, baseLineOffset: number): number {
  const lines = body.split('\n')
  let baseIndent = -1
  for (const line of lines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    baseIndent = line.length - line.trimStart().length
    break
  }
  let last = 0
  lines.forEach((line, index) => {
    const text = line.trim()
    if (text === '' || text.startsWith('#') || /^[)\]}]/.test(text)) return
    if (line.length - line.trimStart().length === baseIndent) last = index
  })
  return baseLineOffset + last
}

/** Count iterations for `for x in range(3)` / `range(1, 4)` with literal bounds. */
function pythonLoopIterations(header: string): number | undefined {
  const range = header.match(/\bin\s+range\(\s*(?:(\d+)\s*,\s*)?(\d+)\s*\)$/)
  if (!range) return undefined
  const count = Number(range[2]) - Number(range[1] ?? 0)
  return count > 0 ? count : undefined
}

/**
 * Extract durable primitive calls from a block of Python code.
 *
 * @param body - the code block to scan
 * @param contextNames - DurableContext parameter names
 * @param helpers - helper functions that use DurableContext
 * @param visited - recursion guard
 * @param source - the full file source (for computing absolute line numbers)
 * @param baseLineOffset - 1-based line offset of body within source
 * @param microvm - imported MicroVM operations and named handlers
 * @param microvmHandles - session handle names in scope (MicroVM or AgentCore), with their family
 * @param loopScope - set when the code is the body of a loop, so `continue` and `break` can point at it
 * @param flat - the code runs inside a step function or another function that the workflow only
 *   calls: its durable calls are drawn, but its if/except checks decide its result, not the path
 * @param noInline - the code is a function that takes a DurableContext of its own and is drawn where
 *   it runs (a branch, a child context, a call): the helpers it calls are drawn there, not here
 */
function extractNodes(
  body: string,
  contextNames: string[],
  helpers: Map<string, PythonHelper>,
  visited: Set<string>,
  source: string,
  baseLineOffset: number,
  microvm: PythonMicrovmInfo,
  microvmHandles: Map<string, ComputeFamily>,
  flat = false,
  loopScope?: LoopScope,
  noInline = false,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []
  const lines = body.split('\n')
  const suppressedHelpers = new Set<string>()

  // Character offset of each line within `body`.
  const lineStarts: number[] = []
  let offset = 0
  for (const rawLine of lines) {
    lineStarts.push(offset)
    offset += rawLine.length + 1
  }

  /** Index of the first non-blank line after `index` (where an indented block starts). */
  const blockFirstLine = (index: number): number => {
    let next = index + 1
    while (next < lines.length && lines[next].trim() === '') next++
    return next
  }

  const indentOf = (index: number): number => lines[index].length - lines[index].trimStart().length

  // Header lines of an if or a loop that call a durable operation, rewritten to name the operation
  // where the call was: `if not context.step(check, name='leader'):` reads `if not leader:`.
  const headerRewrites = new Map<number, string>()
  const lineText = (index: number): string => headerRewrites.get(index) ?? lines[index]

  /**
   * The operation called in the header of an `if` or a loop on line `index`, as nodes to draw before
   * the condition (inside the loop, for a loop, since it runs on every pass). Records the header with the
   * call replaced by the operation's name.
   */
  const headerOperations = (index: number): WorkflowNode[] => {
    const text = stripComment(lines[index]).trim()
    const header = /^((?:async\s+)?(?:for|while)\b|if\b)\s*(.+?)\s*:(?:\s*(?:return|raise|continue|break)\b.*)?$/.exec(text)
    if (!header) return []
    const expr = header[2]
    let first: { start: number; end: number } | undefined
    for (const contextName of contextNames) {
      for (const method of Object.keys(PRIMITIVES)) {
        const call = new RegExp(`(^|[^\\w.])(${escapeRegExp(contextName)}\\.${method}\\s*\\()`).exec(expr)
        if (!call) continue
        const start = call.index + call[1].length
        const close = matchingParen(expr, start + call[2].length - 1)
        if (close !== -1 && (!first || start < first.start)) first = { start, end: close + 1 }
      }
    }
    if (!first) return []
    const headerNodes = extractNodes(expr.slice(first.start, first.end), contextNames, helpers, visited, source, baseLineOffset + index, microvm, microvmHandles)
    if (headerNodes.length === 0) return []
    const rewritten = expr.slice(0, first.start) + headerNodes[0].label + expr.slice(first.end)
    headerRewrites.set(index, text.replace(expr, () => rewritten))
    return headerNodes
  }

  type ClauseKind = 'if' | 'elif' | 'else' | 'except'
  interface Clause {
    kind: ClauseKind
    condition?: string
    nodes: WorkflowNode[]
    returns: boolean
    /** The body ends with `continue` or `break`. */
    jump?: 'continue' | 'break'
    /** Absolute source line of the clause header. */
    line: number
    /** Index in `lines` of the last line of the clause body. */
    endIdx: number
    /** The last statement of the body, when it spans lines. */
    lastStatement?: string
  }

  const exceptLabel = (raw: string): string => {
    const types = raw.replace(/\s+as\s+\w+\s*$/, '').replace(/^\(\s*|\s*\)$/g, '').replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim()
    return types ? `on ${types}` : 'on error'
  }

  const clauseHeader = (index: number): { kind: ClauseKind; condition?: string; inline?: boolean; jump?: 'continue' | 'break' } | undefined => {
    const text = stripComment(lineText(index)).trim()
    // One-line guard: `if not event: return {...}` or `if bad: raise ValueError(...)`
    const jumpOf = (word: string) => (word === 'continue' || word === 'break' ? word : undefined)
    let match = text.match(/^(if|elif)\s+(.+?)\s*:\s*(return|raise|continue|break)\b.*$/)
    if (match) return { kind: match[1] as 'if' | 'elif', condition: match[2], inline: true, jump: jumpOf(match[3]) }
    match = text.match(/^else\s*:\s*(return|raise|continue|break)\b.*$/)
    if (match) return { kind: 'else', inline: true, jump: jumpOf(match[1]) }
    match = text.match(/^if\s+(.+?)\s*:$/)
    if (match) return { kind: 'if', condition: match[1] }
    match = text.match(/^elif\s+(.+?)\s*:$/)
    if (match) return { kind: 'elif', condition: match[1] }
    if (/^else\s*:$/.test(text)) return { kind: 'else' }
    match = text.match(/^except\b\s*(.*?)\s*:$/)
    if (match) return { kind: 'except', condition: exceptLabel(match[1]) }
    return undefined
  }

  /** Read an if/elif/else or except/except/else chain that starts at line `start`. */
  const readClauseChain = (start: number): Clause[] | undefined => {
    const first = clauseHeader(start)
    if (!first || (first.kind !== 'if' && first.kind !== 'except')) return undefined
    const indent = indentOf(start)
    const chain: Clause[] = []
    let index = start
    let header: ReturnType<typeof clauseHeader> = first

    while (header) {
      if (header.inline) {
        // The body is on the header line and ends the run.
        const inlineStatement = stripComment(lineText(index)).replace(/^[^:]*?:\s*(?=(?:return|raise|continue|break)\b)/, '')
        const inlineNodes = extractNodes(inlineStatement, contextNames, helpers, visited, source, baseLineOffset + index, microvm, microvmHandles)
        chain.push({
          kind: header.kind,
          condition: header.condition,
          nodes: inlineNodes,
          returns: !header.jump,
          jump: header.jump,
          line: baseLineOffset + index,
          endIdx: index,
        })
        if (header.kind === 'else') break
        let following = index + 1
        while (following < lines.length && (lines[following].trim() === '' || lines[following].trim().startsWith('#'))) following++
        if (following >= lines.length || indentOf(following) !== indent) break
        const nextInline = clauseHeader(following)
        const continuesInline = nextInline && (nextInline.kind === 'else' || nextInline.kind === (first.kind === 'if' ? 'elif' : 'except'))
        if (!continuesInline) break
        index = following
        header = nextInline
        continue
      }
      const clauseBody = extractPythonBlock(body, lineStarts[index] + lines[index].length)
      const firstBodyLine = blockFirstLine(index)
      const bodyLines = clauseBody.split('\n')
      const endIdx = firstBodyLine + bodyLines.length - 1
      const clauseNodes = extractNodes(clauseBody, contextNames, helpers, visited, source, baseLineOffset + firstBodyLine, microvm, microvmHandles)
      // The last statement of the body itself, not of a block nested in it: a return inside an
      // inner `if` does not end this clause.
      const codeLines = bodyLines.filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
      const bodyIndent = codeLines.length > 0 ? codeLines[0].length - codeLines[0].trimStart().length : 0
      const lastCode = [...codeLines].reverse().find((l) =>
        l.length - l.trimStart().length === bodyIndent && !/^\s*[)\]}]/.test(l)
      )?.trim() ?? ''
      chain.push({
        kind: header.kind,
        condition: header.condition,
        nodes: clauseNodes,
        returns: /^(return|raise)\b/.test(lastCode),
        jump: /^(continue|break)\b/.exec(lastCode)?.[1] as 'continue' | 'break' | undefined,
        line: baseLineOffset + index,
        endIdx,
        lastStatement: lastCode,
      })
      if (header.kind === 'else') break

      let next = endIdx + 1
      while (next < lines.length && (lines[next].trim() === '' || lines[next].trim().startsWith('#'))) next++
      if (next >= lines.length || indentOf(next) !== indent) break
      const nextHeader = clauseHeader(next)
      const continues = nextHeader && (
        nextHeader.kind === 'else' || nextHeader.kind === (first.kind === 'if' ? 'elif' : 'except')
      )
      if (!continues) break
      index = next
      header = nextHeader
    }
    return chain
  }

  /**
   * Turn a clause chain into flat nodes. A condition node is followed by its
   * body. A body that does not return skips the later clauses via `thenSkip`.
   */
  const emitClauseChain = (chain: Clause[]): WorkflowNode[] => {
    const guarded = chain.filter((clause) => clause.kind !== 'else')
    // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
    const isGuard = (clause: Clause) => clause.kind !== 'else' && clause.nodes.length === 0 && clause.returns
    const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
    const segments: { cond?: WorkflowNode; nodes: WorkflowNode[]; returns: boolean }[] = []
    let elseReturns = false

    for (const clause of chain) {
      if (isGuard(clause)) {
        const label = clause.condition ?? ''
        segments.push({
          cond: { id: nextId('cond'), kind: 'condition', label, condition: label, thenExits: true, sourceLine: clause.line },
          nodes: [],
          returns: true,
        })
        continue
      }
      if (clause.nodes.length === 0) {
        // An else without durable calls that ends the run sends the "no" path to End.
        if (clause.kind === 'else' && clause.returns) elseReturns = true
        continue
      }
      if (clause.kind === 'else' && (hasCondition || chain[0].kind === 'except')) {
        segments.push({ nodes: clause.nodes, returns: clause.returns })
        continue
      }
      const label = clause.kind === 'else'
        ? `not (${guarded.map((c) => c.condition).join(' or ')})`
        : clause.kind === 'except'
          ? clause.condition ?? 'on error'
          : clause.condition ?? ''
      segments.push({
        cond: {
          id: nextId('cond'),
          kind: 'condition',
          label,
          condition: label,
          thenCount: clause.nodes.length,
          thenReturns: clause.returns,
          sourceLine: clause.line,
        },
        nodes: clause.nodes,
        returns: clause.returns,
      })
    }

    const out: WorkflowNode[] = []
    segments.forEach((segment, index) => {
      if (segment.cond && !segment.returns) {
        const skip = segments.slice(index + 1).reduce((sum, later) => sum + (later.cond ? 1 : 0) + later.nodes.length, 0)
        if (skip > 0) segment.cond.thenSkip = skip
      }
      if (segment.cond) out.push(segment.cond)
      out.push(...segment.nodes)
      if (!segment.cond && segment.returns) {
        const last = segment.nodes[segment.nodes.length - 1]
        if (last.kind !== 'condition') last.exits = true
      }
    })
    if (elseReturns) {
      const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
      if (lastCond) lastCond.elseReturns = true
    }
    return out
  }

  /** Names that hold a callback, so `name.result()` in a try is a durable wait. */
  const callbackNames = new Set([...source.matchAll(/(\w+)\s*=\s*\w+\.create_callback\s*\(/g)].map((match) => match[1]))

  /** The last statement of a block, at the block's own indent ('' when it has none). */
  const lastStatementOf = (block: string): string => {
    const codeLines = block.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    const bodyIndent = codeLines.length > 0 ? codeLines[0].length - codeLines[0].trimStart().length : 0
    return [...codeLines].reverse().find((l) => l.length - l.trimStart().length === bodyIndent && !/^\s*[)\]}]/.test(l))?.trim() ?? ''
  }

  /**
   * The last node of a flat node list when it is a plain operation at the top level of the list:
   * not inside a loop body, a branch or a try, and not a condition. A `return` after one of those
   * cannot be put on a single node.
   */
  const lastPlainNode = (list: WorkflowNode[]): WorkflowNode | undefined => {
    let last: WorkflowNode | undefined
    let index = 0
    while (index < list.length) {
      const node = list[index]
      let span = 1
      if (node.kind === 'condition') span = node.thenExits ? 1 : 1 + (node.thenCount ?? 1) + (node.thenSkip ?? 0)
      else if (node.kind === 'loop') span = 1 + Math.max(node.bodyCount ?? 1, 1)
      else if (node.kind === 'try') span = 1 + Math.max(node.bodyCount ?? 1, 1) + catchCount(node)
      last = span === 1 ? node : undefined
      index += span
    }
    return last
  }

  /** Mark the last operation of `list` as ending the run, or as a `continue` or `break` of the loop around the try. */
  const markEnd = (list: WorkflowNode[], end: 'exit' | 'continue' | 'break' | undefined): void => {
    const last = end ? lastPlainNode(list) : undefined
    if (!last) return
    last.exits = true
    if (end !== 'exit') markLoopJump(last, end as 'continue' | 'break')
  }

  /**
   * Read a try block and the except clauses after it that start at line `start`. Returns the nodes
   * to draw for it, or undefined to leave it to the line-by-line scan.
   *
   * - A try with operations: a try node, the block, then the nodes of each except clause (DV-38).
   *   Any operation in the block can fail into a clause, so `buildEdges` draws one error edge per
   *   clause from the try node. The nodes of an `else` clause go at the end of the block.
   * - A try with no durable work and except clauses with none: drawn as nothing.
   * - A try with no durable work and except clauses with some: left to the line-by-line scan, which
   *   draws each clause as an "on error" condition.
   * - A try that only waits on a callback, with except clauses that neither do durable work nor
   *   return: a decision on the error, with both paths going on.
   */
  const readTry = (start: number): { nodes: WorkflowNode[]; endIdx: number } | undefined => {
    const indent = indentOf(start)
    const tryBody = extractPythonBlock(body, lineStarts[start] + lines[start].length)
    const firstBodyLine = blockFirstLine(start)
    const tryEnd = firstBodyLine + tryBody.split('\n').length - 1
    let next = tryEnd + 1
    while (next < lines.length && lines[next].trim() === '') next++
    if (next >= lines.length || indentOf(next) !== indent || clauseHeader(next)?.kind !== 'except') return undefined

    const savedCounter = nodeCounter
    const giveUp = (): undefined => {
      nodeCounter = savedCounter
      return undefined
    }
    const tryNodes = extractNodes(tryBody, contextNames, helpers, new Set(visited), source, baseLineOffset + firstBodyLine, microvm, microvmHandles, flat, loopScope)
    const chain = readClauseChain(next)
    if (!chain) return giveUp()
    const endIdx = chain[chain.length - 1].endIdx
    const handlers = chain.filter((clause) => clause.kind === 'except')
    const handlerHasNodes = chain.some((clause) => clause.nodes.length > 0)
    const waitsOnCallback = [...callbackNames].some((name) => new RegExp(`(^|[^\\w.])${escapeRegExp(name)}\\.result\\s*\\(`).test(tryBody))

    // A try with no durable work in its block or its clauses draws nothing, as in the other languages,
    // even when the block waits on a callback created before it (DV-38). A clause that returns still
    // ends the run, so that one is read as a guard.
    if (tryNodes.length === 0 && !handlerHasNodes) {
      if (waitsOnCallback && chain.some((clause) => clause.returns)) return giveUp()
      nodeCounter = savedCounter
      return { nodes: [], endIdx }
    }

    if (tryNodes.length === 0) return giveUp()

    // The block ends the run when its last statement is a return, and continues or breaks a loop
    // when it is one of those. A raise is caught by the clauses, so it ends nothing.
    const elseClause = chain.find((clause) => clause.kind === 'else')
    const blockNodes = [...tryNodes, ...(elseClause?.nodes ?? [])]
    const tail = elseClause && elseClause.nodes.length > 0 ? elseClause.lastStatement ?? '' : lastStatementOf(tryBody)
    markEnd(blockNodes, /^return\b/.test(tail) ? 'exit' : (/^(continue|break)\b/.exec(tail)?.[1] as 'continue' | 'break' | undefined))

    const catches: TryCatch[] = []
    const clauseNodes: WorkflowNode[] = []
    for (const clause of handlers) {
      const label = (clause.condition ?? 'on error').replace(/^on /, '')
      const catchEnd = clause.jump ?? (clause.returns ? 'exit' : undefined)
      markEnd(clause.nodes, catchEnd)
      catches.push({
        label,
        count: clause.nodes.length,
        ...(clause.nodes.length === 0 && catchEnd === 'exit' ? { exits: true } : {}),
        ...(clause.nodes.length === 0 && clause.jump ? { loopJump: clause.jump } : {}),
        sourceLine: clause.line,
      })
      clauseNodes.push(...clause.nodes)
    }
    const tryNode: WorkflowNode = {
      id: nextId('try'),
      kind: 'try',
      label: 'try',
      bodyCount: blockNodes.length,
      catches,
      sourceLine: baseLineOffset + start,
    }
    return { nodes: [tryNode, ...blockNodes, ...clauseNodes], endIdx }
  }

  /** Build one branch from a parallel/map branch expression: a call, a function name, a lambda or ParallelBranch(...). */
  const branchFromExpression = (expr: string, exprLine: number, dynamic: boolean): WorkflowBranch | undefined => {
    let target = expr
    let targetLine = exprLine
    let explicitName: string | undefined

    const wrapper = expr.match(/^(?:[\w.]*\.)?ParallelBranch\s*\(/)
    if (wrapper) {
      const args = parseArgsAt(expr, wrapper[0].length - 1)
      const func = args.find((arg) => arg.keyword === 'func') ?? args.find((arg) => !arg.keyword)
      const nameArg = args.find((arg) => arg.keyword === 'name')
      if (nameArg) explicitName = stringLiteral(nameArg.value)
      if (!func) return undefined
      target = func.value
      targetLine = exprLine + expr.slice(0, func.start).split('\n').length - 1
    }

    const lambda = target.match(/^lambda\b([^:]*):([\s\S]*)$/)
    if (lambda) {
      const params = lambda[1].split(',').map((param) => param.trim().split(/[\s=:]/)[0]).filter(Boolean)
      const bodyText = lambda[2]
      const bodyLine = targetLine + target.slice(0, target.length - bodyText.length).split('\n').length - 1
      const names = [...new Set([...(params[0] ? [params[0]] : []), ...contextNames])]
      const lambdaNodes = extractNodes(bodyText, names, helpers, new Set(), source, bodyLine, microvm, microvmHandles)
      const name = explicitName ?? lambdaNodes[0]?.label ?? 'branch'
      // A map item function with no durable operation has nothing to draw inside the map (DV-40).
      if (!hasOperation(lambdaNodes) && dynamic) return undefined
      return {
        name,
        dynamic,
        nodes: lambdaNodes.length > 0
          ? lambdaNodes
          : [{ id: nextId('step'), kind: 'step', label: name, sourceLine: targetLine }],
      }
    }

    const ref = target.match(/^[\w.]*?(\w+)\s*(?:\(|$)/)
    if (!ref) return undefined
    const fnName = ref[1]
    const def = findDefinitions(source).get(fnName)
    let helper = helpers.get(fnName)
    if (!helper && def) {
      // A factory such as enrich_branch(run) returns the nested function that holds the durable calls.
      const factoryBody = extractPythonBlock(source, def.bodyStart)
      const returned = [...factoryBody.matchAll(/^\s*return\s+(\w+)\s*$/gm)].pop()?.[1]
      if (returned) helper = helpers.get(returned)
    }
    const branchNodes = helper
      ? extractNodes(helper.body, [helper.contextParam], helpers, new Set(), source, helper.offset, microvm, microvmHandles)
      : []
    const name = dynamic
      ? explicitName ?? branchNodes[0]?.label ?? fnName
      : explicitName ?? def?.decoratorName ?? fnName
    if (!hasOperation(branchNodes) && dynamic) return undefined
    return {
      name,
      dynamic,
      nodes: branchNodes.length > 0
        ? branchNodes
        : [{ id: nextId('step'), kind: 'step', label: fnName, sourceLine: def?.line ?? targetLine }],
    }
  }

  /** Branches of a context.parallel([...]) or context.map(inputs, func) call that starts on line `callLineIdx`. */
  const buildBranches = (
    kind: 'parallel' | 'map',
    callText: string,
    callArgs: CallArg[],
    callLineIdx: number,
  ): WorkflowBranch[] => {
    const lineOf = (offset: number): number => baseLineOffset + callLineIdx + callText.slice(0, offset).split('\n').length - 1
    let candidates: { expr: string; offset: number }[] = []

    if (kind === 'parallel') {
      const list = callArgs.find((arg) => arg.keyword === 'functions') ?? callArgs.find((arg) => !arg.keyword)
      if (list?.value.startsWith('[')) {
        const inner = list.value.slice(1, list.value.lastIndexOf(']'))
        candidates = splitTopLevel(inner).map((part) => ({
          expr: part.text.trim(),
          offset: list.start + 1 + part.start + (part.text.length - part.text.trimStart().length),
        }))
      }
    } else {
      const positional = callArgs.filter((arg) => !arg.keyword)
      const funcArg = callArgs.find((arg) => arg.keyword === 'func')
        ?? positional[callArgs.some((arg) => arg.keyword === 'inputs') ? 0 : 1]
      if (funcArg) candidates = [{ expr: funcArg.value, offset: funcArg.start }]
    }

    const branches: WorkflowBranch[] = []
    for (const { expr, offset } of candidates) {
      const branch = branchFromExpression(expr, lineOf(offset), kind === 'map')
      if (branch) branches.push(branch)
    }
    return branches
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const absLine = baseLineOffset + i

    // Skip comments and empty lines
    if (line.startsWith('#') || line === '') continue

    // A nested function: its durable calls are drawn where it is defined, its checks are not
    // conditions of the workflow (they run inside a step, a strategy or a callback).
    const nestedDef = /^(?:async\s+)?def\s+\w+\s*\(/.exec(line)
    if (nestedDef) {
      const signatureEnd = skipSignature(body, lineStarts[i] + lines[i].length - lines[i].trimStart().length + nestedDef[0].length - 1)
      if (signatureEnd !== -1) {
        const colonLine = body.slice(0, signatureEnd).split('\n').length - 1
        const sameLine = body.slice(signatureEnd, lineStarts[colonLine] + lines[colonLine].length).trim() !== ''
        if (sameLine) {
          i = colonLine
        } else {
          const defBody = extractPythonBlock(body, signatureEnd)
          const first = blockFirstLine(colonLine)
          // A function with a DurableContext of its own is drawn where it runs, with the helpers it calls.
          const ownContext = helpers.has(/def\s+(\w+)/.exec(line)![1])
          nodes.push(...extractNodes(defBody, contextNames, helpers, visited, source, baseLineOffset + first, microvm, microvmHandles, true, undefined, noInline || ownContext))
          i = first + defBody.split('\n').length - 1
        }
        continue
      }
    }

    // try / except: a try that ends the run is drawn as a decision before it, and a try with no durable work is left out
    if (!flat && /^try\s*:$/.test(line)) {
      const tried = readTry(i)
      if (tried) {
        nodes.push(...tried.nodes)
        i = tried.endIdx
        continue
      }
    }

    // An operation called in the header of an if or a loop is drawn before the condition
    const headerNodes = flat ? [] : headerOperations(i)

    // if / elif / else and try / except chains
    const chain = flat ? undefined : readClauseChain(i)
    if (chain) {
      nodes.push(...headerNodes)
      // `if x: continue` and `if x: break` in a loop body: the branch goes back to the loop or out of it
      const only = chain[0]
      if (loopScope && chain.length === 1 && only.kind === 'if' && only.jump && only.condition !== undefined) {
        const cond: WorkflowNode = { id: nextId('cond'), kind: 'condition', label: only.condition, condition: only.condition, sourceLine: only.line }
        const last = only.nodes[only.nodes.length - 1]
        if (only.nodes.length === 0) {
          // A guard: "yes" goes to the loop or out of it.
          cond.thenExits = true
          markLoopJump(cond, only.jump)
        } else {
          cond.thenCount = only.nodes.length
          cond.thenReturns = true
          if (last.kind !== 'condition') markLoopJump(last, only.jump)
        }
        nodes.push(cond, ...only.nodes)
        i = only.endIdx
        continue
      }
      nodes.push(...emitClauseChain(chain))
      // Land on the last body line; the for loop's i++ moves past it.
      i = chain[chain.length - 1].endIdx
      continue
    }

    // for / while / async for → loop node followed by the loop body
    const loopMatch = lineText(i).trim().replace(/\s+#.*$/, '').match(/^(?:async\s+)?(for|while)\s+(.+?)\s*:$/)
    if (loopMatch) {
      const header = loopMatch[2].trim()
      const loopBody = extractPythonBlock(body, lineStarts[i] + lines[i].length)
      const bodyFirstLine = blockFirstLine(i)
      const scope: LoopScope = {}
      const bodyNodes = extractNodes(loopBody, contextNames, helpers, visited, source, baseLineOffset + bodyFirstLine, microvm, microvmHandles, flat, scope, noInline)

      // A while header runs on every pass, so its operation is the first of the body. A for
      // header's iterable is read once, before the loop.
      if (loopMatch[1] === 'while') bodyNodes.unshift(...headerNodes)
      else nodes.push(...headerNodes)

      if (bodyNodes.length > 0) {
        const iterations = loopMatch[1] === 'for' ? pythonLoopIterations(header) : undefined
        const loopNode: WorkflowNode = {
          id: nextId('loop'),
          kind: 'loop',
          label: loopLabel(header, iterations),
          loopHeader: header,
          bodyCount: bodyNodes.length,
          iterations,
          sourceLine: absLine,
        }
        scope.loop = loopNode
        nodes.push(loopNode, ...bodyNodes)
        // Land on the last body line; the for loop's i++ moves past it.
        i = bodyFirstLine + loopBody.split('\n').length - 1
        continue
      }
    }

    // MicroVM and AgentCore extension calls
    let matched = false
    const families: { kind: ComputeFamily; subType: string; one: Set<string>; session: Set<string> }[] = [
      { kind: 'microvm', subType: 'Microvm', one: microvm.microvmNames, session: microvm.sessionNames },
      { kind: 'agentcore', subType: 'Agentcore', one: microvm.agentcoreNames, session: microvm.agentcoreSessionNames },
    ]
    for (const family of families) {
      if (matched) break
      const sessionCall = matchMicrovmCall(line, family.session)
      if (sessionCall) {
        matched = true
        const callText = extractCallText(lines, i)
        const handlerName = callText.match(/\bhandler\s*=\s*(\w+)/)?.[1]
        const handler = handlerName ? microvm.handlers.get(handlerName) : undefined
        const children = handler
          ? extractNodes(
              handler.body,
              [handler.contextParam],
              helpers,
              new Set(),
              source,
              handler.offset,
              microvm,
              new Map([[handler.vmParam, family.kind]]),
            )
          : []
        nodes.push({
          id: nextId(family.kind),
          kind: family.kind,
          label: extractMicrovmCallName(callText, sessionCall) ?? `${family.kind} session`,
          subType: `${family.subType}Session`,
          sourceLine: absLine,
          ...(children.length > 0 ? { children } : {}),
        })
        break
      }
      const oneCall = matchMicrovmCall(line, family.one)
      if (oneCall) {
        matched = true
        const callText = extractCallText(lines, i)
        nodes.push({
          id: nextId(family.kind),
          kind: family.kind,
          label: extractMicrovmCallName(callText, oneCall) ?? family.kind,
          subType: family.subType,
          sourceLine: absLine,
        })
      }
    }

    if (!matched && microvmHandles.size > 0) {
      const handle = [...microvmHandles.keys()].find((name) =>
        new RegExp(`(^|[^\\w.])${escapeRegExp(name)}\\.invoke\\s*\\(`).test(line)
      )
      if (handle) {
        matched = true
        const family = microvmHandles.get(handle)!
        const callText = extractCallText(lines, i)
        nodes.push({
          id: nextId(family),
          kind: family,
          label: extractMicrovmJobName(callText) ?? `${family} job`,
          subType: `${family === 'agentcore' ? 'Agentcore' : 'Microvm'}SessionJob`,
          sourceLine: absLine,
        })
      }
    }

    // decide.check(context, ...) and model.ask(context, ...): one step each
    if (!matched && microvm.aiHandles.size > 0) {
      for (const [handle, factory] of microvm.aiHandles) {
        if (!line.includes(`${handle}.`)) continue
        const call = new RegExp(`(^|[^\\w.])${escapeRegExp(handle)}\\.(\\w+)\\s*\\(\\s*(\\w+)\\s*[,)]`).exec(extractCallText(lines, i))
        if (!call || !contextNames.includes(call[3])) continue
        const operation = AI_OPERATIONS[call[2]]
        if (!operation || operation.subType.startsWith(factory === 'llm' ? 'Decider' : 'Llm')) continue
        matched = true
        nodes.push({
          id: nextId('step'),
          kind: 'step',
          label: aiStepName(lines, i, `${handle}.${call[2]}`) ?? operation.defaultName,
          subType: operation.subType,
          sourceLine: absLine,
        })
        break
      }
    }

    // Check for durable primitive calls
    for (const contextName of contextNames) {
      if (matched) break
      for (const [method, info] of Object.entries(PRIMITIVES)) {
        const callPattern = new RegExp(`(^|[^\\w.])${escapeRegExp(contextName)}\\.${method}\\s*\\(`)
        if (!callPattern.test(line)) continue

        matched = true
        const nameArg = extractNameArg(lines, i, contextName, method)

        const node: WorkflowNode = {
          id: nextId(info.idPrefix),
          kind: info.kind,
          label: nameArg ?? method.replace(/_/g, ' '),
          sourceLine: absLine,
        }

        if (info.kind === 'invoke') {
          // invoke(function_name, payload, name=None, config=None): The label is the
          // operation name, the target is the function. Arguments can span lines.
          const span = callSpan(lines, i)
          const openIdx = span.text.search(/\.invoke\s*\(/)
          const callArgs = openIdx === -1 ? [] : parseArgsAt(span.text, span.text.indexOf('(', openIdx))
          const positional = callArgs.filter((arg) => arg.keyword === undefined)
          const functionArg = callArgs.find((arg) => arg.keyword === 'function_name') ?? positional[0]
          const nameValue = callArgs.find((arg) => arg.keyword === 'name') ?? positional[2]
          const target = functionArg && operationNameValue(functionArg.value)
          const operationName = nameValue && operationNameValue(nameValue.value)
          if (target) node.target = target
          if (operationName) node.label = operationName
          else if (target) node.label = target
          const tenantMatch = extractPythonConfig(lines, i).tenantId
          if (tenantMatch) node.tenantId = tenantMatch
        }

        let skipToIdx = -1
        if (info.kind === 'parallel' || info.kind === 'map') {
          const span = callSpan(lines, i)
          const openIdx = span.text.search(new RegExp(`\\.${method}\\s*\\(`))
          const callArgs = openIdx === -1 ? [] : parseArgsAt(span.text, span.text.indexOf('(', openIdx))
          const ownName = operationNameArg(callArgs, method)
          node.label = (ownName && operationNameValue(ownName.value)) || method
          node.branches = buildBranches(info.kind, span.text, callArgs, i)
          // The arguments were read as branches, so do not scan them again line by line.
          skipToIdx = span.endIdx
          const config = extractPythonConfig(lines, i)
          if (config.nestingType) node.nestingType = config.nestingType
          if (config.completionConfig) node.completionConfig = config.completionConfig
          if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
        }

        if (info.kind === 'runInChildContext') {
          const config = extractPythonConfig(lines, i)
          if (config.nestingType) node.nestingType = config.nestingType
          if (config.subType) node.subType = config.subType
          const callText = lines.slice(i, i + 10).join('\n')
          const childName = callText.match(/run_in_child_context\s*\(\s*(\w+)/)?.[1]
            ?? callText.match(/run_in_child_context\s*\(\s*func\s*=\s*(\w+)/)?.[1]
          if (childName) suppressedHelpers.add(childName)
          const childHelper = childName ? helpers.get(childName) ?? defAsHelper(source, childName) : undefined
          if (childHelper) {
            node.children = extractNodes(
              childHelper.body,
              [childHelper.contextParam],
              helpers,
              new Set(),
              source,
              childHelper.offset,
              microvm,
              microvmHandles,
            )
          } else {
            // run_in_child_context(lambda child: ..., name="x")
            const span = callSpan(lines, i)
            const openIdx = span.text.search(/\.run_in_child_context\s*\(/)
            const callArgs = openIdx === -1 ? [] : parseArgsAt(span.text, span.text.indexOf('(', openIdx))
            const fn = callArgs.find((arg) => arg.keyword === 'func') ?? callArgs.find((arg) => arg.keyword === undefined)
            const lambda = fn?.value.match(/^lambda\b([^:]*):([\s\S]*)$/)
            if (fn && lambda) {
              const param = lambda[1].split(',')[0].trim().split(/[\s=:]/)[0]
              const bodyText = lambda[2]
              const bodyLine = baseLineOffset + i + span.text.slice(0, fn.start + fn.value.length - bodyText.length).split('\n').length - 1
              const lambdaNodes = extractNodes(bodyText, [...new Set([...(param ? [param] : []), ...contextNames])], helpers, new Set(), source, bodyLine, microvm, microvmHandles)
              if (lambdaNodes.length > 0) node.children = lambdaNodes
            }
          }
        }

        if (info.kind === 'step') {
          const config = extractPythonConfig(lines, i)
          if (config.stepSemantics) node.stepSemantics = config.stepSemantics
          if (config.semanticsExplicit || config.opaqueConfig) node.semanticsExplicit = true
          if (config.retryExplicit || config.opaqueConfig) node.retryExplicit = true
          if (config.subType) node.subType = config.subType
          if (callCanPause(lines, i, source)) node.pauses = true
        }

        if (info.kind === 'createCallback' || info.kind === 'waitForCallback') {
          const config = extractPythonConfig(lines, i)
          if (config.subType) node.subType = config.subType
          if (info.kind === 'waitForCallback' && callCanPause(lines, i, source)) node.pauses = true
        }

        nodes.push(node)
        if (skipToIdx > i) i = skipToIdx
        break
      }
    }

    // Check for helper function calls (only if no primitive matched)
    if (!matched) {
      // with_retry(context, func, name=..., config=...), on its own or as `x = with_retry(...)`
      const startsRetry = /(^|[^\w.])with_retry\s*\(/.test(stripComment(lines[i])) && !/^\s*(?:async\s+)?def\s/.test(lines[i])
      const retryCall = startsRetry && contextNames.some((contextName) =>
        new RegExp(`(^|[^\\w.])with_retry\\s*\\(\\s*(?:\\w+\\s*=\\s*)?${escapeRegExp(contextName)}\\b`).test(callSpan(lines, i).text))
      if (retryCall) {
        matched = true
        const span = callSpan(lines, i)
        const openIdx = span.text.search(/with_retry\s*\(/)
        const callArgs = parseArgsAt(span.text, span.text.indexOf('(', openIdx))
        const positional = callArgs.filter((arg) => arg.keyword === undefined)
        const funcArg = callArgs.find((arg) => arg.keyword === 'func') ?? positional[1]
        const nameArg = callArgs.find((arg) => arg.keyword === 'name')
        const config = extractPythonConfig(lines, i)
        const retryName = funcArg?.value.match(/^(\w+)$/)?.[1]
        if (retryName) suppressedHelpers.add(retryName)
        const retryHelper = retryName ? helpers.get(retryName) ?? defAsHelper(source, retryName) : undefined
        const retryId = nextId('retry')
        const children = retryHelper
          ? extractNodes(retryHelper.body, [retryHelper.contextParam], helpers, new Set(), source, retryHelper.offset, microvm, microvmHandles)
          : []
        nodes.push({
          id: retryId,
          kind: 'withRetry',
          label: (nameArg && operationNameValue(nameArg.value)) || 'retry',
          nestingType: config.nestingType,
          sourceLine: absLine,
          ...(children.length > 0 ? { children } : {}),
        })
        i = Math.max(i, span.endIdx)
      }
    }

    if (!matched) {
      for (const [funcName, helper] of helpers) {
        if (noInline || suppressedHelpers.has(funcName)) continue
        if (line.includes(`${funcName}(`) && !/^(?:async\s+)?def\s+/.test(line) && !visited.has(funcName)) {
          visited.add(funcName)
          const inlined = extractNodes(
            helper.body,
            [helper.contextParam],
            helpers,
            visited,
            source,
            helper.offset,
            microvm,
            microvmHandles,
            flat,
          )
          nodes.push(...inlined)
          visited.delete(funcName)
        }
      }
    }
  }

  return nodes
}

/** The argument that names an operation: `name=`, or the positional argument at the name's place in the SDK signature. */
function operationNameArg(args: CallArg[], method: string): CallArg | undefined {
  const keyword = args.find((arg) => arg.keyword === 'name')
  if (keyword) return keyword
  const position = NAME_POSITION[method]
  if (position === undefined) return undefined
  return args.filter((arg) => arg.keyword === undefined)[position]
}

/**
 * Extract the name (the `name=` keyword or the positional argument) of the `contextName.method(...)` call, ignoring
 * name= arguments of calls nested inside it, such as one in a lambda body.
 * Priority: string name= > function reference > variable name=.
 */
function extractNameArg(lines: string[], lineIdx: number, contextName: string, method: string): string | undefined {
  const { text } = callSpan(lines, lineIdx)
  const call = new RegExp(`${escapeRegExp(contextName)}\\.${method}\\s*\\(`).exec(text)
  if (!call) return undefined
  const args = parseArgsAt(text, call.index + call[0].length - 1)
  const nameArg = operationNameArg(args, method)
  // Explicit name= string literal is most reliable
  const literal = nameArg && operationNameValue(nameArg.value)
  if (literal) return literal
  // Function reference from first positional arg (more descriptive than unresolved variable).
  // Only where the first argument is the function the operation runs: not the duration of a wait
  // or the config of a callback.
  const fnRef = FUNCTION_FIRST.has(method) ? args.find((arg) => arg.keyword === undefined)?.value.match(/^(\w+)\s*\(/) : null
  if (fnRef) return fnRef[1]
  // Variable-based name= as last resort (name=comp_name)
  if (nameArg && /^\w+$/.test(nameArg.value)) return nameArg.value
  return undefined
}

/**
 * Read a call that starts on line `lineIdx` and may span several lines. Comments
 * are removed, parentheses inside strings are ignored, and `endIdx` is the line
 * that closes the call.
 */
function callSpan(lines: string[], lineIdx: number): { text: string; endIdx: number } {
  let depth = 0
  let started = false
  let endIdx = lineIdx
  const parts: string[] = []
  for (let i = lineIdx; i < lines.length; i++) {
    const code = stripComment(lines[i])
    parts.push(code)
    endIdx = i
    let quote: string | null = null
    for (let c = 0; c < code.length; c++) {
      const ch = code[c]
      if (quote) {
        if (ch === '\\') c++
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '(') {
        started = true
        depth++
      } else if (ch === ')') {
        depth--
      }
    }
    if (started && depth <= 0) break
  }
  return { text: parts.join('\n'), endIdx }
}

/** The full call text from lines starting at lineIdx, joined on one line. */
function extractCallText(lines: string[], lineIdx: number): string {
  return callSpan(lines, lineIdx).text.replace(/\n/g, ' ')
}

/**
 * Extract config-level flags from a Python durable call's surrounding lines.
 */
interface PythonConfigFlags {
  nestingType?: string
  completionConfig?: string
  stepSemantics?: string
  /** The call names a step semantics that is the default. */
  semanticsExplicit?: boolean
  /** The call sets its own `retry_strategy`. */
  retryExplicit?: boolean
  /** The call takes a config the parser cannot read (a variable, `**kwargs`), so handler defaults must not apply. */
  opaqueConfig?: boolean
  tenantId?: string
  subType?: string
  maxConcurrency?: number
}

/** The text of a call's own arguments, so the options of a later call are never read. Lambda and list arguments are left out. */
function ownCallText(lines: string[], lineIdx: number): string {
  const text = callSpan(lines, lineIdx).text
  const open = text.indexOf('(')
  if (open === -1) return text.replace(/\n/g, ' ')
  // Lambdas and list literals (the branches of a parallel) hold other calls, whose options are not this call's.
  const args = parseArgsAt(text, open).filter((arg) => !/^(?:lambda\b|\[)/.test(arg.value))
  return args.map((arg) => (arg.keyword ? `${arg.keyword}=${arg.value}` : arg.value)).join(', ').replace(/\n/g, ' ')
}

/** Format a `CompletionConfig(...)` constructor the way the Rust parser formats its builder. */
function completionFromConstructor(args: string): string {
  const parts: string[] = []
  const min = args.match(/\bmin_successful\s*=\s*(\d+)/)
  if (min) parts.push(`minSuccessful:${min[1]}`)
  const count = args.match(/\btolerated_failure_count\s*=\s*(\d+)/)
  if (count) parts.push(`toleratedFailures:${count[1]}`)
  const pct = args.match(/\btolerated_failure_percentage\s*=\s*(\d+(?:\.\d+)?)/)
  if (pct) parts.push(`toleratedPct:${pct[1]}%`)
  return parts.length > 0 ? parts.join(' ') : 'completion'
}

function extractPythonConfig(lines: string[], lineIdx: number): PythonConfigFlags {
  const flags: PythonConfigFlags = {}
  const searchText = ownCallText(lines, lineIdx)

  const nesting = searchText.match(/["']?\s*nesting_type\s*["']?\s*[=:]\s*NestingType\.(\w+)/)
  if (nesting) flags.nestingType = nesting[1]

  const completion = searchText.match(/["']?\s*completion_config\s*["']?\s*[=:]\s*CompletionConfig\.(\w+)\(/)
  if (completion) flags.completionConfig = completion[1].replace(/_/g, ' ')
  else {
    const constructed = searchText.match(/["']?\s*completion_config\s*["']?\s*[=:]\s*CompletionConfig\s*\(([^)]*)\)/)
    if (constructed) flags.completionConfig = completionFromConstructor(constructed[1])
  }

  const semantics = searchText.match(/["']?\s*step_semantics\s*["']?\s*[=:]\s*StepSemantics\.(\w+)/)
  if (semantics) {
    flags.stepSemantics = normalizeStepSemantics(semantics[1])
    if (!flags.stepSemantics) flags.semanticsExplicit = true
  }

  if (/["']?\bretry_strategy["']?\s*[=:]/.test(searchText)) flags.retryExplicit = true
  if (/\*\*\w/.test(searchText) || /\bconfig\s*=\s*(?!None\b)(?!\{)(?![A-Za-z_][\w.]*\s*\()/.test(searchText)) flags.opaqueConfig = true

  const tenant = searchText.match(/["']?\s*tenant_id\s*["']?\s*[=:]\s*["']([^"']+)["']/)
  if (tenant) flags.tenantId = tenant[1]

  const subType = searchText.match(/["']?\s*sub_type\s*["']?\s*[=:]\s*["']([^"']+)["']/)
  if (subType) flags.subType = subType[1]

  const concurrency = searchText.match(/["']?\s*max_concurrency\s*["']?\s*[=:]\s*(\d+)/)
  if (concurrency) flags.maxConcurrency = Number(concurrency[1])

  return flags
}

/**
 * Handler-level `default_step_semantics` and `default_retry_strategy`, read from
 * `@durable_execution(...)` or `durable_execution(fn, ...)`.
 */
function findHandlerDefaults(source: string): HandlerDefaults {
  const code = blankComments(source)
  for (const match of code.matchAll(/(?<![\w])durable_execution\s*\(/g)) {
    const args = parseArgsAt(code, match.index! + match[0].length - 1)
    const semantics = args.find((arg) => arg.keyword === 'default_step_semantics')?.value
    const retry = args.find((arg) => arg.keyword === 'default_retry_strategy')?.value
    if (!semantics && !retry) continue
    return {
      ...(semantics ? { stepSemantics: semantics.replace(/\s+/g, '') } : {}),
      // A label, not the expression: RetryPresets.none() shows as RetryPresets.none.
      ...(retry && retry !== 'None' ? { retryStrategy: retry.match(/^[\w.]+/)?.[0] ?? retry } : {}),
    }
  }
  return {}
}

/**
 * Whether a step or callback call can pause the execution: an `on_pause=` hook, or a retry
 * strategy with `pause_every` or `RetryDecision.retry(..., pause=True)`. The call can name its
 * config or strategy through a variable or function, which is read from the file (a few levels).
 */
function callCanPause(lines: string[], lineIdx: number, source: string): boolean {
  const seen = new Set<string>()
  const check = (text: string, depth: number): boolean => {
    if (/\bon_pause\s*=\s*(?!None\b)\S/.test(text)) return true
    if (/\bpause_every\s*=\s*(?!None\b|0\b)\S/.test(text)) return true
    if (/\bRetryDecision\.retry\s*\([\s\S]*?\bpause\s*=\s*(?!False\b)[^\s,)]/.test(text)) return true
    if (depth === 0) return false
    for (const ref of text.matchAll(/\b(?:config|retry_strategy)\s*=\s*([A-Za-z_]\w*)\s*(?:[,)]|$)/g)) {
      if (seen.has(ref[1])) continue
      seen.add(ref[1])
      const name = escapeRegExp(ref[1])
      const sourceLines = source.split('\n')
      const assign = sourceLines.findIndex((l) => new RegExp(`^\\s*${name}\\s*(?::[^=]+)?=(?!=)`).test(l))
      const def = sourceLines.findIndex((l) => new RegExp(`^\\s*(?:async\\s+)?def\\s+${name}\\s*\\(`).test(l))
      let referenced = ''
      if (assign !== -1) referenced = callSpan(sourceLines, assign).text
      else if (def !== -1) referenced = extractPythonBlock(source, source.split('\n').slice(0, def + 1).join('\n').length)
      if (referenced && check(referenced, depth - 1)) return true
    }
    return false
  }
  return check(ownCallText(lines, lineIdx), 3)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class PythonParser implements Parser {
  extensions = ['.py']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    const source = maskPython(readFileSync(filePath, 'utf-8'))
    stringConstants = findStringConstants(source)
    const fileName = basename(filePath, '.py')
    const name = options?.name ?? fileName

    const handlerBody = extractHandlerBody(source)
    if (!handlerBody) {
      throw new Error(`No @durable_execution handler found in ${filePath}`)
    }

    const contextNames = findContextParam(source, handlerBody)
    const helpers = findHelperFunctions(source)
    const microvm = findMicrovmInfo(source)

    const handlerOffset = lineOfSubstring(source, handlerBody)
    const workflowNodes = extractNodes(handlerBody, contextNames, helpers, new Set(), source, handlerOffset, microvm, new Map())

    const startNode: WorkflowNode = {
      id: 'node_start',
      kind: 'start',
      label: 'Start',
      sourceLine: handlerOffset,
    }
    const endNode: WorkflowNode = {
      id: 'node_end',
      kind: 'end',
      label: 'End',
      sourceLine: lastStatementLine(handlerBody, handlerOffset),
    }
    const allNodes = [startNode, ...workflowNodes, endNode]
    applyHandlerDefaults(allNodes, findHandlerDefaults(source))
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)
    const otel = detectPythonOtel(source, filePath)

    return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
  }
}
