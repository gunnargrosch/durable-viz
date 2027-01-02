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
import { applyHandlerDefaults, buildEdges, hasOperation, loopLabel, markRangeEnd, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { detectPythonOtel } from '../otel.js'
import { applyFlowPatches, type LoopScope } from './flow-patches.js'
import { basename } from 'node:path'

let nodeCounter = 0
/** Expressions being read as plain code, so they are not split at their operators again. */
const conditionalLeaves = new Set<string>()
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

/** The offset of the colon that ends a compound statement's header (`if x:`, `for a in b:`, `except E as e:`), or -1. Colons inside brackets, strings, lambdas and `:=` don't count. */
function headerColon(text: string): number {
  let depth = 0
  let quote: string | null = null
  let lambdas = 0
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
    } else if (depth === 0 && ch === 'l' && /^lambda\b/.test(text.slice(i)) && !/[\w.]/.test(text[i - 1] ?? '')) {
      lambdas++
      i += 'lambda'.length - 1
    } else if (depth === 0 && ch === ':') {
      if (text[i + 1] === '=') i++
      else if (lambdas > 0) lambdas--
      else return i
    }
  }
  return -1
}

/** The words `and`, `or`, `if`, `else`, `for` and `lambda` of an expression that sit outside brackets and strings. */
function topLevelWords(text: string): { word: string; start: number; end: number }[] {
  const found: { word: string; start: number; end: number }[] = []
  let depth = 0
  let quote: string | null = null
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
    } else if (depth === 0 && /[a-z]/.test(ch) && !/[\w.]/.test(text[i - 1] ?? '')) {
      const word = /^(?:and|or|if|else|lambda|for)(?!\w)/.exec(text.slice(i, i + 7))?.[0]
      if (word) {
        found.push({ word, start: i, end: i + word.length })
        i += word.length - 1
      }
    }
  }
  return found
}

/** The bracket groups of `text` that aren't inside another: the offsets of each opening and closing bracket. */
function bracketGroups(text: string): { open: number; close: number }[] {
  const groups: { open: number; close: number }[] = []
  let depth = 0
  let open = -1
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(' || ch === '[' || ch === '{') {
      if (depth++ === 0) open = i
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (--depth === 0 && open >= 0) groups.push({ open, close: i })
    }
  }
  return groups
}

/** The pieces of `text` between its top-level commas, with the offset each starts at. */
function splitArguments(text: string): { text: string; offset: number }[] {
  const pieces: { text: string; offset: number }[] = []
  let depth = 0
  let quote: string | null = null
  let from = 0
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
    } else if (ch === ',' && depth === 0) {
      pieces.push({ text: text.slice(from, i), offset: from })
      from = i + 1
    }
  }
  pieces.push({ text: text.slice(from), offset: from })
  return pieces
}

/**
 * Whether `text` has an `and`, `or` or `a if c else b` that decides whether an operation runs: at its
 * top level, or inside a bracket group that isn't a comprehension or a lambda (DV-53).
 */
function hasShortCircuit(text: string): boolean {
  const words = topLevelWords(text).map((found) => found.word)
  if (words.some((word) => word === 'and' || word === 'or' || word === 'if')) return true
  return bracketGroups(text).some((group) => {
    const inner = text.slice(group.open + 1, group.close)
    const innerWords = topLevelWords(inner).map((found) => found.word)
    return !innerWords.includes('for') && !innerWords.includes('lambda') && hasShortCircuit(inner)
  })
}

/** The last line of the statement that starts on line `index` of `lines`: open brackets and a trailing backslash carry it over lines. */
function statementEndIn(lines: string[], index: number): number {
  let depth = 0
  for (let k = index; k < lines.length; k++) {
    const code = stripComment(lines[k])
    let quote: string | null = null
    for (let c = 0; c < code.length; c++) {
      const ch = code[c]
      if (quote) {
        if (ch === '\\') c++
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth++
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth--
      }
    }
    if (depth <= 0 && !/\\\s*$/.test(code)) return k
  }
  return index
}

/** The offset of the bracket that closes the one at `open`, skipping strings, or -1. */
function matchingBracket(text: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote || ch === '\n') quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if ((ch === ')' || ch === ']' || ch === '}') && --depth === 0) {
      return i
    }
  }
  return -1
}

/**
 * The parts of a statement that is, on the right of its assignment or `return`, one comprehension or
 * generator: `results = [f(x) for x in xs]`, `return list(f(x) for x in xs)`. The element runs once per item.
 */
function comprehensionOf(statement: string): { element: string; elementStart: number; header: string } | undefined {
  const prefix = /^\s*(?:return\s+|[A-Za-z_][\w.]*(?:\[[^\]\n]*\])*\s*(?::[^=\n]+)?=(?!=)\s*)/.exec(statement)
  const start = prefix?.[0].length ?? statement.length - statement.trimStart().length
  const expr = statement.slice(start).trimEnd()
  const wrapper = /^(?:list|tuple|set|sorted)?[[({]/.exec(expr)
  if (!wrapper) return undefined
  const open = wrapper[0].length - 1
  if (matchingBracket(expr, open) !== expr.length - 1) return undefined
  const inner = expr.slice(open + 1, -1)
  const loop = topLevelWords(inner).find((found) => found.word === 'for')
  if (!loop) return undefined
  const rest = inner.slice(loop.end)
  const filter = topLevelWords(rest).find((found) => found.word === 'if')
  const header = (filter ? rest.slice(0, filter.start) : rest).trim()
  return { element: inner.slice(0, loop.start), elementStart: start + open + 1, header }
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
function findHelperFunctions(source: string, contextNames: string[] = []): Map<string, PythonHelper> {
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

  // A function with no annotation whose first parameter is passed the context where it is called:
  // `charge(context, order)`. Its own first parameter then holds the context, so a function it passes
  // that parameter to is found too.
  const known = new Set([...contextNames, ...[...helpers.values()].map((helper) => helper.contextParam)])
  for (let changed = true; changed;) {
    changed = false
    for (const found of source.matchAll(/(?:^|\n)[ \t]*(?:async\s+)?def\s+(\w+)\s*\(\s*(\w+)\s*(?::[^,)=]*)?(?=[,)=])/g)) {
      const [, funcName, first] = found
      if (helpers.has(funcName) || first === 'self' || first === 'cls') continue
      const passed = new RegExp(`(?<![\\w.])(?<!def\\s+)${escapeRegExp(funcName)}\\s*\\(\\s*(?:${[...known].map(escapeRegExp).join('|')})\\s*[,)]`)
      if (known.size === 0 || !passed.test(source)) continue
      const open = found.index! + found[0].indexOf('(', found[0].indexOf(funcName))
      const signatureEnd = skipSignature(source, open)
      if (signatureEnd === -1) continue
      const body = extractPythonBlock(source, signatureEnd)
      const usesContext = Object.keys(PRIMITIVES).some((method) => body.includes(`${first}.${method}(`))
        || new RegExp(`[\\w.]\\s*\\(\\s*${escapeRegExp(first)}\\s*[,)]`).test(body)
      if (!usesContext) continue
      helpers.set(funcName, { body, contextParam: first, offset: lineOfSubstring(source, body) })
      known.add(first)
      changed = true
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

/**
 * The condition a `case` pattern draws: `subject == "a"` for a literal, `subject matches pattern` for any
 * other pattern, alternatives joined with `or`, and the guard added with `and`. Undefined for a pattern
 * that always matches (`_`, or a capture name) and has no guard: that case is the else.
 */
function caseCondition(subject: string, pattern: string, guard: string | undefined): string | undefined {
  const alternatives: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
    } else if (ch === '|' && depth === 0) {
      alternatives.push(pattern.slice(start, i).trim())
      start = i + 1
    }
  }
  alternatives.push(pattern.slice(start).trim())
  const bare = alternatives.map((alternative) => alternative.replace(/\s+as\s+\w+$/, ''))
  const always = bare.some((alternative) => /^[A-Za-z_]\w*$/.test(alternative) && !['None', 'True', 'False'].includes(alternative))
  if (always) return guard
  const tests = bare.map((alternative) => {
    if (/^(?:None|True|False)$/.test(alternative)) return `${subject} is ${alternative}`
    if (/^(?:-?\d[\w.]*|f?(["']).*\1|[A-Za-z_]\w*(?:\.\w+)+)$/.test(alternative)) return `${subject} == ${alternative}`
    return `${subject} matches ${alternative}`
  })
  const test = tests.join(' or ')
  return guard ? `${tests.length > 1 ? `(${test})` : test} and ${guard}` : test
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

  /** Starts a compound statement: its header can span lines and can hold its body. */
  const COMPOUND = /^(?:async\s+)?(?:if|elif|while|for|match)\b|^(?:else|except)\b/

  const statementEnd = (index: number): number => statementEndIn(lines, index)

  /** A compound statement's header: its lines as they are (`raw`), on one line (`text`), and the line it ends on. */
  const headerOf = (index: number): { raw: string; text: string; endIdx: number } => {
    const endIdx = COMPOUND.test(lines[index].trim()) ? statementEnd(index) : index
    const raw = lines.slice(index, endIdx + 1).map((line) => stripComment(line)).join('\n')
    return { raw, text: raw.replace(/\s*\n\s*/g, ' ').trim(), endIdx }
  }

  // Header lines of an if or a loop that call a durable operation, rewritten to name the operation
  // where the call was: `if not context.step(check, name='leader'):` reads `if not leader:`.
  const headerRewrites = new Map<number, string>()
  const lineText = (index: number): string => headerRewrites.get(index) ?? headerOf(index).text

  /** The durable operation calls in an expression, outermost first: a call in another call's arguments belongs to it. */
  const callsIn = (expr: string): { start: number; end: number }[] => {
    const found: { start: number; end: number }[] = []
    for (const contextName of contextNames) {
      for (const method of Object.keys(PRIMITIVES)) {
        const pattern = new RegExp(`(^|[^\\w.])(${escapeRegExp(contextName)}\\.${method}\\s*\\()`, 'g')
        for (const call of expr.matchAll(pattern)) {
          const start = call.index! + call[1].length
          const close = matchingParen(expr, start + call[2].length - 1)
          if (close !== -1) found.push({ start, end: close + 1 })
        }
      }
    }
    found.sort((a, b) => a.start - b.start)
    const outer: { start: number; end: number }[] = []
    for (const call of found) {
      if (!outer.some((other) => call.start >= other.start && call.end <= other.end)) outer.push(call)
    }
    return outer
  }

  /** The number of line breaks in `text` before `offset`. */
  const breaksBefore = (text: string, offset: number): number => text.slice(0, offset).split('\n').length - 1

  const nodesOfText = (text: string, line: number): WorkflowNode[] =>
    extractNodes(text, contextNames, helpers, visited, source, line, microvm, microvmHandles, flat, undefined, noInline)

  /** The label the first operation of a call gets, without keeping its nodes. */
  const labelOfCall = (text: string): string | undefined => {
    const saved = nodeCounter
    const drawn = nodesOfText(text, 0)
    nodeCounter = saved
    return drawn[0]?.label
  }

  /** An expression with each durable call replaced by the label of its operation, on one line. */
  const withLabels = (expr: string): string => {
    let out = expr
    for (const call of callsIn(expr).reverse()) {
      const label = labelOfCall(expr.slice(call.start, call.end))
      if (label !== undefined) out = out.slice(0, call.start) + label + out.slice(call.end)
    }
    return out.replace(/\s*\n\s*/g, ' ').trim()
  }

  /**
   * The operations of an expression whose right side may not run: the right of `and` and `or`, and
   * the branches of `a if c else b` (DV-53). Each is drawn behind a condition. Returns undefined when
   * the expression has no such operand with an operation in it.
   */
  const conditionalNodes = (expr: string, firstLine: number): WorkflowNode[] | undefined => {
    if (conditionalLeaves.has(expr.trim()) || !hasShortCircuit(expr)) return undefined
    const savedCounter = nodeCounter
    let conditional = false

    const unwrap = (text: string): string => {
      let inner = text.trim()
      while (inner.startsWith('(') && matchingParen(inner, 0) === inner.length - 1) inner = inner.slice(1, -1).trim()
      return inner
    }

    const build = (text: string, line: number): WorkflowNode[] => {
      const lead = text.length - text.trimStart().length
      const startLine = line + breaksBefore(text, lead)
      const inner = text.trim()
      const stripped = unwrap(inner)
      if (stripped !== inner) return build(stripped, startLine + breaksBefore(inner, inner.indexOf(stripped)))
      const words = topLevelWords(inner)
      const lineAt = (offset: number) => startLine + breaksBefore(inner, offset)
      if (words.every((found) => found.word !== 'lambda')) {
        const ifWord = words.find((found) => found.word === 'if')
        const elseWord = ifWord && words.find((found) => found.word === 'else' && found.start > ifWord.end)
        if (ifWord && elseWord) {
          const test = inner.slice(ifWord.end, elseWord.start)
          const testNodes = build(test, lineAt(ifWord.end))
          const thenNodes = build(inner.slice(0, ifWord.start), lineAt(0))
          const otherNodes = build(inner.slice(elseWord.end), lineAt(elseWord.end))
          if (thenNodes.length === 0 && otherNodes.length === 0) return testNodes
          conditional = true
          const text = withLabels(unwrap(test))
          if (thenNodes.length === 0) {
            const label = `not (${text})`
            return [...testNodes, { id: nextId('cond'), kind: 'condition', label, condition: label, thenCount: otherNodes.length, sourceLine: lineAt(ifWord.end) }, ...otherNodes]
          }
          return [
            ...testNodes,
            {
              id: nextId('cond'),
              kind: 'condition',
              label: text,
              condition: text,
              thenCount: thenNodes.length,
              ...(otherNodes.length > 0 ? { thenSkip: otherNodes.length } : {}),
              sourceLine: lineAt(ifWord.end),
            },
            ...thenNodes,
            ...otherNodes,
          ]
        }
        for (const operator of ['or', 'and']) {
          const found = words.find((word) => word.word === operator)
          if (!found) continue
          const left = inner.slice(0, found.start)
          const leftNodes = build(left, lineAt(0))
          const rightNodes = build(inner.slice(found.end), lineAt(found.end))
          if (rightNodes.length === 0) return leftNodes
          conditional = true
          const text = withLabels(unwrap(left))
          const label = operator === 'and' ? text : `not (${text})`
          return [...leftNodes, { id: nextId('cond'), kind: 'condition', label, condition: label, thenCount: rightNodes.length, sourceLine: lineAt(found.end) }, ...rightNodes]
        }
      }
      // Operations in brackets (call arguments, a list, a dict) that hold an `and`, `or` or conditional
      // expression of their own are drawn behind its condition (DV-53). A lambda or comprehension keeps its own.
      const calls = callsIn(inner)
      const groups = calls.length === 0 ? [] : bracketGroups(inner).filter((group) => {
        if (calls.some((call) => call.start <= group.open && group.close < call.end)) return false
        const text = inner.slice(group.open + 1, group.close)
        const innerWords = topLevelWords(text).map((found) => found.word)
        return callsIn(text).length > 0 && !innerWords.includes('for') && !innerWords.includes('lambda') && hasShortCircuit(text)
      })
      if (groups.length > 0) {
        const parts: { start: number; end: number; nodes: () => WorkflowNode[] }[] = []
        for (const call of calls) {
          if (groups.some((group) => group.open <= call.start && call.end <= group.close)) continue
          parts.push({ start: call.start, end: call.end, nodes: () => nodesOfText(inner.slice(call.start, call.end), lineAt(call.start)) })
        }
        for (const group of groups) {
          parts.push({
            start: group.open,
            end: group.close + 1,
            nodes: () => splitArguments(inner.slice(group.open + 1, group.close)).flatMap((piece) => build(piece.text, lineAt(group.open + 1 + piece.offset))),
          })
        }
        // A helper called in the expression is drawn where it's called, in source order with the rest (DV-53).
        if (!noInline) {
          for (const [name] of helpers) {
            if (suppressedHelpers.has(name) || visited.has(name)) continue
            for (const found of inner.matchAll(new RegExp(`(?<![\\w])${escapeRegExp(name)}\\(`, 'g'))) {
              const end = matchingParen(inner, found.index + found[0].length - 1)
              if (end < 0) continue
              const taken = (span: { start: number; end: number }) => span.start <= found.index && found.index < span.end
              if (parts.some(taken) || groups.some((group) => group.open < found.index && found.index <= group.close)) continue
              if (calls.some((call) => call.start <= found.index && found.index < call.end)) continue
              parts.push({ start: found.index, end: end + 1, nodes: () => nodesOfText(inner.slice(found.index, end + 1), lineAt(found.index)) })
            }
          }
        }
        parts.sort((a, b) => a.start - b.start)
        const drawn = parts.flatMap((part) => part.nodes())
        // What is left once the operations and groups are taken out can still call a helper.
        let rest = inner
        for (const part of [...parts].reverse()) rest = rest.slice(0, part.start) + rest.slice(part.end)
        return [...drawn, ...(rest.trim() === '' ? [] : nodesOfText(rest, startLine))]
      }
      // A leaf: read it as plain code, and don't look for operators in it again.
      conditionalLeaves.add(inner)
      try {
        return nodesOfText(inner, startLine)
      } finally {
        conditionalLeaves.delete(inner)
      }
    }

    const built = build(expr, firstLine)
    if (!conditional) {
      nodeCounter = savedCounter
      return undefined
    }
    return built
  }

  /**
   * The operations called in the header of an `if`, `elif`, loop or `match` on line `index`, as nodes to
   * draw before the condition (inside the loop, for a loop, since it runs on every pass). Several calls
   * are read, and an operation on the right of `and` or `or` is drawn behind a condition. Records the
   * header with each call replaced by its operation's name.
   */
  const headerOperations = (index: number): WorkflowNode[] => {
    if (!COMPOUND.test(lines[index].trim())) return []
    const { raw } = headerOf(index)
    const head = /^\s*(?:async\s+)?(?:for|while|if|elif|match)\b\s*/.exec(raw)
    if (!head) return []
    const colon = headerColon(raw.slice(head[0].length))
    if (colon < 0) return []
    const expr = raw.slice(head[0].length, head[0].length + colon)
    const calls = callsIn(expr)
    if (calls.length === 0) return []
    const firstLine = baseLineOffset + index + breaksBefore(raw, head[0].length)
    const headerNodes = conditionalNodes(expr, firstLine)
      ?? calls.flatMap((call) => nodesOfText(expr.slice(call.start, call.end), firstLine + breaksBefore(expr, call.start)))
    if (headerNodes.length === 0) return []
    const keyword = head[0].trim()
    headerRewrites.set(index, `${keyword} ${withLabels(expr)}${raw.slice(head[0].length + colon).replace(/\s*\n\s*/g, ' ')}`.trim())
    return headerNodes
  }

  type ClauseKind = 'if' | 'elif' | 'else' | 'except'
  interface Clause {
    kind: ClauseKind
    condition?: string
    nodes: WorkflowNode[]
    /** Operations called in an `elif` header, which run before its condition. */
    pre: WorkflowNode[]
    /** The body ends with `return` or `raise`. */
    returns: boolean
    /** The body ends with `raise`. */
    throws?: boolean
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

  interface ClauseHeader {
    kind: ClauseKind
    condition?: string
    /** The body is on the header line. */
    inline?: boolean
    body?: string
    word?: string
    jump?: 'continue' | 'break'
  }

  const clauseHeader = (index: number): ClauseHeader | undefined => {
    const parts = /^(if|elif|except|else)\b\s*([\s\S]*)$/.exec(lineText(index))
    if (!parts) return undefined
    const kind = parts[1] as ClauseKind
    const colon = headerColon(parts[2])
    if (colon < 0) return undefined
    const before = parts[2].slice(0, colon).trim()
    const rest = parts[2].slice(colon + 1).trim()
    if (kind === 'else' ? before !== '' : kind !== 'except' && before === '') return undefined
    const condition = kind === 'else' ? undefined : kind === 'except' ? exceptLabel(before) : before
    if (rest === '') return { kind, condition }
    // One-line body: `if bad: raise ValueError()`, `else: continue`, `if ok: context.step(...)`.
    const word = /^(return|raise|continue|break)\b/.exec(rest)?.[1]
    return { kind, condition, inline: true, body: rest, word, jump: word === 'continue' || word === 'break' ? word : undefined }
  }

  /** Read the body of a clause or case whose header ends on line `headerEnd`. */
  const readClauseBody = (headerEnd: number, inline?: ClauseHeader): Pick<Clause, 'nodes' | 'returns' | 'throws' | 'jump' | 'endIdx' | 'lastStatement'> => {
    if (inline?.inline) {
      const nodesOfBody = extractNodes(inline.body!, contextNames, helpers, visited, source, baseLineOffset + headerEnd, microvm, microvmHandles)
      return {
        nodes: nodesOfBody,
        returns: inline.word === 'return' || inline.word === 'raise',
        throws: inline.word === 'raise',
        jump: inline.jump,
        endIdx: headerEnd,
      }
    }
    const clauseBody = extractPythonBlock(body, lineStarts[headerEnd] + lines[headerEnd].length)
    const firstBodyLine = blockFirstLine(headerEnd)
    const bodyLines = clauseBody.split('\n')
    const nodesOfBody = extractNodes(clauseBody, contextNames, helpers, visited, source, baseLineOffset + firstBodyLine, microvm, microvmHandles)
    // The last statement of the body itself, not of a block nested in it: a return inside an
    // inner `if` does not end this clause.
    const codeLines = bodyLines.filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    const bodyIndent = codeLines.length > 0 ? codeLines[0].length - codeLines[0].trimStart().length : 0
    const lastCode = [...codeLines].reverse().find((l) =>
      l.length - l.trimStart().length === bodyIndent && !/^\s*[)\]}]/.test(l)
    )?.trim() ?? ''
    return {
      nodes: nodesOfBody,
      returns: /^(return|raise)\b/.test(lastCode),
      throws: /^raise\b/.test(lastCode),
      jump: /^(continue|break)\b/.exec(lastCode)?.[1] as 'continue' | 'break' | undefined,
      endIdx: firstBodyLine + bodyLines.length - 1,
      lastStatement: lastCode,
    }
  }

  /** The line after `index` that holds code, skipping blank lines and comments. */
  const nextCodeLine = (index: number): number => {
    let next = index + 1
    while (next < lines.length && (lines[next].trim() === '' || lines[next].trim().startsWith('#'))) next++
    return next
  }

  /** Read an if/elif/else or except/except/else chain that starts at line `start`. */
  const readClauseChain = (start: number): Clause[] | undefined => {
    const first = clauseHeader(start)
    if (!first || (first.kind !== 'if' && first.kind !== 'except')) return undefined
    const indent = indentOf(start)
    const chain: Clause[] = []
    let index = start
    let header: ClauseHeader = first
    let pre: WorkflowNode[] = []

    for (;;) {
      const headerEnd = headerOf(index).endIdx
      const read = readClauseBody(headerEnd, header)
      chain.push({ kind: header.kind, condition: header.condition, pre, line: baseLineOffset + index, ...read })
      if (header.kind === 'else') break

      const next = nextCodeLine(read.endIdx)
      if (next >= lines.length || indentOf(next) !== indent) break
      // The operations in an elif header run after the earlier conditions failed, before its own.
      const nextPre = first.kind === 'if' && /^elif\b/.test(lines[next].trim()) ? headerOperations(next) : []
      const nextHeader = clauseHeader(next)
      const continues = nextHeader && (
        nextHeader.kind === 'else' || nextHeader.kind === (first.kind === 'if' ? 'elif' : 'except')
      )
      if (!continues) break
      index = next
      header = nextHeader
      pre = nextPre
    }
    return chain
  }

  /**
   * Mark how a list of nodes ends (see `markRangeEnd`). A `raise` after a try inside the list is outside that
   * try, so the nodes of its block don't get `throws`: the error isn't caught by it (DV-47).
   */
  const markEnd = (list: WorkflowNode[], end: 'exit' | 'continue' | 'break', throws = false): void => {
    const thrown = new Set(list.filter((node) => node.throws))
    markRangeEnd(list, end, throws)
    if (!throws) return
    list.forEach((node, index) => {
      if (node.kind !== 'try') return
      const last = index + Math.max(node.bodyCount ?? 1, 1) - (node.elseCount ?? 0)
      for (let k = index + 1; k <= last && k < list.length; k++) {
        if (list[k].throws && !thrown.has(list[k])) delete list[k].throws
      }
    })
  }

  /**
   * Turn a clause chain into flat nodes. A condition node is followed by its
   * body. A body that does not end the branch skips the later clauses via `thenSkip`.
   */
  const emitClauseChain = (chain: Clause[]): WorkflowNode[] => {
    const guarded = chain.filter((clause) => clause.kind !== 'else')
    const endOf = (clause: Clause): 'exit' | 'continue' | 'break' | undefined => (clause.returns ? 'exit' : clause.jump)
    // A clause with no durable calls that ends the run, or jumps in a loop, still becomes a condition (a guard clause).
    const isGuard = (clause: Clause) => clause.kind !== 'else' && clause.nodes.length === 0 && endOf(clause) !== undefined
    const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
    const segments: { cond?: WorkflowNode; pre: WorkflowNode[]; nodes: WorkflowNode[]; end?: 'exit' | 'continue' | 'break'; throws?: boolean }[] = []
    let elseEnd: 'exit' | 'continue' | 'break' | undefined
    let elseThrown = false

    for (const clause of chain) {
      const end = endOf(clause)
      if (isGuard(clause)) {
        const label = clause.condition ?? ''
        segments.push({
          cond: {
            id: nextId('cond'),
            kind: 'condition',
            label,
            condition: label,
            thenExits: true,
            ...(clause.throws ? { throws: true } : {}),
            ...(clause.jump ? { loopJump: clause.jump } : {}),
            sourceLine: clause.line,
          },
          pre: clause.pre,
          nodes: [],
          end,
        })
        continue
      }
      if (clause.nodes.length === 0) {
        // An else without durable calls that ends the run sends the "no" path to End, or back to the loop.
        if (clause.kind === 'else') {
          elseEnd = end
          elseThrown = clause.throws === true
        } else if (clause.pre.length > 0) segments.push({ pre: clause.pre, nodes: [] })
        continue
      }
      if (clause.kind === 'else' && (hasCondition || chain[0].kind === 'except')) {
        segments.push({ pre: [], nodes: clause.nodes, end, throws: clause.throws })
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
          thenReturns: end !== undefined,
          sourceLine: clause.line,
        },
        pre: clause.pre,
        nodes: clause.nodes,
        end,
        throws: clause.throws,
      })
    }

    const out: WorkflowNode[] = []
    segments.forEach((segment, index) => {
      if (segment.cond && !segment.end) {
        const skip = segments.slice(index + 1).reduce((sum, later) => sum + later.pre.length + (later.cond ? 1 : 0) + later.nodes.length, 0)
        if (skip > 0) segment.cond.thenSkip = skip
      }
      out.push(...segment.pre)
      if (segment.cond) out.push(segment.cond)
      out.push(...segment.nodes)
      if (segment.end && segment.nodes.length > 0) markEnd(segment.nodes, segment.end, segment.throws)
    })
    if (elseEnd) {
      const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
      if (lastCond) {
        if (elseEnd === 'exit') lastCond.elseReturns = true
        else lastCond.elseJump = elseEnd
        // An `else: raise` goes to the catch clauses of the try it is in, not to End (DV-47).
        if (elseThrown && elseEnd === 'exit') lastCond.elseThrows = true
      }
    }
    return out
  }

  /**
   * Read a `match` statement that starts at line `start` as a condition per `case`, like an if chain.
   * A `case _:` or a bare capture name with no guard is the else. Returns undefined when the line
   * isn't a match statement (`match` is also a name).
   */
  const readMatch = (start: number): { chain: Clause[]; endIdx: number } | undefined => {
    const headerEnd = headerOf(start).endIdx
    const head = /^match\s+([\s\S]*)$/.exec(lineText(start))
    if (!head) return undefined
    const colon = headerColon(head[1])
    if (colon < 0 || head[1].slice(colon + 1).trim() !== '') return undefined
    const subject = head[1].slice(0, colon).trim()
    const firstCase = blockFirstLine(headerEnd)
    if (firstCase >= lines.length || !/^case\b/.test(lines[firstCase].trim())) return undefined
    const caseIndent = indentOf(firstCase)
    const block = extractPythonBlock(body, lineStarts[headerEnd] + lines[headerEnd].length)
    const lastLine = firstCase + block.split('\n').length - 1

    const chain: Clause[] = []
    for (let k = firstCase; k <= lastLine && k < lines.length; k++) {
      if (indentOf(k) !== caseIndent || !/^case\b/.test(lines[k].trim())) continue
      const caseHead = headerOf(k)
      const parts = /^case\s+([\s\S]*)$/.exec(caseHead.text)
      const caseColon = parts ? headerColon(parts[1]) : -1
      if (!parts || caseColon < 0) continue
      const patternText = parts[1].slice(0, caseColon).trim()
      const guardAt = topLevelWords(patternText).find((found) => found.word === 'if')
      const pattern = (guardAt ? patternText.slice(0, guardAt.start) : patternText).trim()
      const guard = guardAt ? patternText.slice(guardAt.end).trim() : undefined
      const rest = parts[1].slice(caseColon + 1).trim()
      const inline: ClauseHeader | undefined = rest === ''
        ? undefined
        : { kind: 'if', inline: true, body: rest, word: /^(return|raise|continue|break)\b/.exec(rest)?.[1] }
      if (inline?.word === 'continue' || inline?.word === 'break') inline.jump = inline.word
      const read = readClauseBody(caseHead.endIdx, inline)
      const condition = caseCondition(subject, pattern, guard)
      chain.push({
        kind: condition === undefined ? 'else' : chain.length === 0 ? 'if' : 'elif',
        condition,
        pre: [],
        line: baseLineOffset + k,
        ...read,
      })
      k = Math.max(k, read.endIdx)
    }
    return chain.length > 0 ? { chain, endIdx: lastLine } : undefined
  }

  /** Names that hold a callback, so `name.result()` in a try is a durable wait. */
  const callbackNames = new Set([...source.matchAll(/(\w+)\s*=\s*\w+\.create_callback\s*\(/g)].map((match) => match[1]))

  /** The last statement of a block, at the block's own indent ('' when it has none). */
  const lastStatementOf = (block: string): string => {
    const codeLines = block.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    const bodyIndent = codeLines.length > 0 ? codeLines[0].length - codeLines[0].trimStart().length : 0
    return [...codeLines].reverse().find((l) => l.length - l.trimStart().length === bodyIndent && !/^\s*[)\]}]/.test(l))?.trim() ?? ''
  }

  /** Mark the nodes of a clause as ending the run, or continuing or breaking a loop, when its body ends that way (DV-48). */
  const markClauseEnd = (list: WorkflowNode[], clause: Clause): void => {
    const end = clause.returns ? 'exit' : clause.jump
    if (end && list.length > 0) markEnd(list, end, clause.throws)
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
    const isFinally = (index: number): boolean => index < lines.length && indentOf(index) === indent && /^finally\s*:/.test(lineText(index))
    const hasExcept = next < lines.length && indentOf(next) === indent && clauseHeader(next)?.kind === 'except'
    // A try with only a finally has no clause: its block runs into the finally block.
    if (!hasExcept && !isFinally(next)) return undefined

    const savedCounter = nodeCounter
    const giveUp = (): undefined => {
      nodeCounter = savedCounter
      return undefined
    }
    const tryNodes = extractNodes(tryBody, contextNames, helpers, new Set(visited), source, baseLineOffset + firstBodyLine, microvm, microvmHandles, flat, loopScope)
    const chain = hasExcept ? readClauseChain(next) : []
    if (!chain) return giveUp()
    let endIdx = chain.length > 0 ? chain[chain.length - 1].endIdx : tryEnd
    // The finally block after the clauses: drawn once, after them (DV-60).
    let finallyNodes: WorkflowNode[] = []
    // How the finally block itself ends: a return, raise, continue or break in it overrides the way the paths leave.
    let finallyEnd: 'exit' | 'continue' | 'break' | undefined
    let finallyThrows = false
    const finallyAt = hasExcept ? nextCodeLine(endIdx) : next
    if (isFinally(finallyAt)) {
      const headerEnd = headerOf(finallyAt).endIdx
      const rest = lineText(finallyAt).replace(/^finally\s*:/, '').trim()
      const read = readClauseBody(headerEnd, rest === '' ? undefined : { kind: 'else', inline: true, body: rest })
      finallyNodes = read.nodes
      finallyEnd = read.returns ? 'exit' : read.jump
      finallyThrows = read.throws === true
      endIdx = read.endIdx
    }
    const hasFinally = finallyNodes.length > 0
    // A finally with no durable work can't carry the mark.
    const markFinally = (): void => {
      if (hasFinally && finallyEnd) markEnd(finallyNodes, finallyEnd, finallyThrows)
    }
    const handlers = chain.filter((clause) => clause.kind === 'except')
    const handlerHasNodes = chain.some((clause) => clause.nodes.length > 0)
    const waitsOnCallback = [...callbackNames].some((name) => new RegExp(`(^|[^\\w.])${escapeRegExp(name)}\\.result\\s*\\(`).test(tryBody))

    // A try with no durable work in its block or its clauses draws nothing, as in the other languages,
    // even when the block waits on a callback created before it (DV-38). A clause that returns still
    // ends the run, so that one is read as a guard.
    if (tryNodes.length === 0 && !handlerHasNodes) {
      if (waitsOnCallback && chain.some((clause) => clause.returns)) return giveUp()
      if (!hasExcept) return giveUp()
      if (!hasFinally) nodeCounter = savedCounter
      return { nodes: finallyNodes, endIdx }
    }

    if (tryNodes.length === 0) return giveUp()
    // A try with only a finally that does no durable work draws nothing of its own: the scan reads its block.
    if (!hasExcept && !hasFinally) return giveUp()

    // The block ends the run when its last statement is a return or a raise, and continues or breaks a
    // loop when it is one of those. A raise in the block goes to the clauses (DV-47, DV-48).
    const elseClause = chain.find((clause) => clause.kind === 'else')
    const elseNodes = elseClause?.nodes ?? []
    const blockNodes = [...tryNodes, ...elseNodes]
    // A try with no clause gets a try node only to send a return or raise before the end of its block
    // through the finally block; otherwise its block and the finally block just follow.
    const leaves = hasExcept || blockNodes.some((node) => node.exits || node.thenExits || node.elseReturns)
    const tail = lastStatementOf(tryBody)
    const tailEnd = /^(?:return|raise)\b/.test(tail) ? 'exit' : (/^(continue|break)\b/.exec(tail)?.[1] as 'continue' | 'break' | undefined)
    if (!leaves) {
      // The block runs on into the finally block: an end at the very end of the block ends the run after it.
      const flat = [...blockNodes, ...finallyNodes]
      if (hasFinally && finallyEnd) markFinally()
      else if (tailEnd) markEnd(flat, tailEnd, /^raise\b/.test(tail))
      return { nodes: flat, endIdx }
    }
    if (elseNodes.length > 0) {
      markClauseEnd(blockNodes, elseClause!)
    } else if (tailEnd) {
      markEnd(blockNodes, tailEnd, /^raise\b/.test(tail))
    }

    const catches: TryCatch[] = []
    const clauseNodes: WorkflowNode[] = []
    for (const clause of handlers) {
      const label = (clause.condition ?? 'on error').replace(/^on /, '')
      const catchEnd = clause.jump ?? (clause.returns ? 'exit' : undefined)
      markClauseEnd(clause.nodes, clause)
      catches.push({
        label,
        count: clause.nodes.length,
        ...(clause.nodes.length === 0 && catchEnd === 'exit' ? { exits: true } : {}),
        ...(clause.nodes.length === 0 && catchEnd === 'exit' && clause.throws ? { throws: true } : {}),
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
      ...(elseNodes.length > 0 ? { elseCount: elseNodes.length } : {}),
      catches,
      ...(hasFinally ? { finallyCount: finallyNodes.length } : {}),
      sourceLine: baseLineOffset + start,
    }
    markFinally()
    return { nodes: [tryNode, ...blockNodes, ...clauseNodes, ...finallyNodes], endIdx }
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
    let candidates: { expr: string; line: number; dynamic: boolean }[] = []

    if (kind === 'parallel') {
      const list = callArgs.find((arg) => arg.keyword === 'functions') ?? callArgs.find((arg) => !arg.keyword)
      if (list?.value.startsWith('[')) {
        candidates = listElements(list.value.slice(1, list.value.lastIndexOf(']')), lineOf(list.start + 1), false)
      } else if (list && /^[A-Za-z_]\w*$/.test(list.value)) {
        // A list built before the call: `branches = [...]`, `branches.append(...)` in a loop, a comprehension (DV-58).
        candidates = listVariableElements(list.value, baseLineOffset + callLineIdx)
      }
    } else {
      const positional = callArgs.filter((arg) => !arg.keyword)
      const funcArg = callArgs.find((arg) => arg.keyword === 'func')
        ?? positional[callArgs.some((arg) => arg.keyword === 'inputs') ? 0 : 1]
      if (funcArg) candidates = [{ expr: funcArg.value, line: lineOf(funcArg.start), dynamic: true }]
    }

    const branches: WorkflowBranch[] = []
    for (const { expr, line, dynamic } of candidates) {
      const branch = branchFromExpression(expr, line, dynamic)
      if (branch) branches.push(branch)
    }
    return branches
  }

  /**
   * The branch expressions of the text inside a list's brackets: its elements, or the one element of a
   * comprehension (`[make(x) for x in xs]`), which is drawn once for the items it runs over.
   */
  const listElements = (inner: string, firstLine: number, inLoop: boolean): { expr: string; line: number; dynamic: boolean }[] => {
    const comprehension = topLevelWords(inner).find((found) => found.word === 'for')
    if (comprehension) {
      const element = inner.slice(0, comprehension.start)
      const lead = element.length - element.trimStart().length
      return [{ expr: element.trim(), line: firstLine + breaksBefore(inner, lead), dynamic: true }]
    }
    return splitTopLevel(inner).map((part) => ({
      expr: part.text.trim(),
      line: firstLine + breaksBefore(inner, part.start + (part.text.length - part.text.trimStart().length)),
      dynamic: inLoop,
    }))
  }

  /**
   * The branches a list variable holds where it's used: the list it's assigned, and every `append`,
   * `extend` and `+=` on it in the same function before the call. Items added in a loop are dynamic.
   */
  const listVariableElements = (name: string, callLine: number): { expr: string; line: number; dynamic: boolean }[] => {
    const sourceLines = source.split('\n')
    const callIdx = callLine - 1
    const indentIn = (text: string) => text.length - text.trimStart().length
    const callIndent = indentIn(sourceLines[callIdx] ?? '')
    let fnStart = 0
    for (let k = callIdx - 1; k >= 0; k--) {
      if (/^\s*(?:async\s+)?def\s/.test(sourceLines[k]) && indentIn(sourceLines[k]) < callIndent) {
        fnStart = k
        break
      }
    }
    const inLoop = (from: number): boolean => {
      let level = indentIn(sourceLines[from])
      for (let k = from - 1; k >= fnStart && level > 0; k--) {
        if (sourceLines[k].trim() === '' || indentIn(sourceLines[k]) >= level) continue
        if (/^\s*(?:async\s+)?(?:for|while)\b/.test(sourceLines[k])) return true
        level = indentIn(sourceLines[k])
      }
      return false
    }
    const escaped = escapeRegExp(name)
    const found: { expr: string; line: number; dynamic: boolean }[] = []
    for (let k = fnStart; k < callIdx; k++) {
      const end = statementEndIn(sourceLines, k)
      const text = sourceLines.slice(k, end + 1).map((l) => stripComment(l)).join('\n')
      const firstLine = k + 1
      const assigned = new RegExp(`^\\s*${escaped}\\s*(?::[^=\\n]+)?=\\s*\\[([\\s\\S]*)\\]\\s*$`).exec(text)
      const extended = new RegExp(`^\\s*${escaped}\\s*(?:\\+=\\s*|\\.extend\\(\\s*)\\[([\\s\\S]*)\\]\\s*\\)?\\s*$`).exec(text)
      const appended = new RegExp(`^\\s*${escaped}\\.(?:append|insert)\\(`).exec(text)
      if (assigned ?? extended) {
        const inner = (assigned ?? extended)![1]
        found.push(...listElements(inner, firstLine + breaksBefore(text, text.indexOf('[') + 1), inLoop(k)))
      } else if (appended) {
        const open = appended[0].length - 1
        const args = parseArgsAt(text, open)
        const item = args[args.length - 1]
        if (item) found.push({ expr: item.value, line: firstLine + breaksBefore(text, item.start), dynamic: inLoop(k) })
      }
      k = Math.max(k, end)
    }
    return found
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
          if (!ownContext) nodes.push(...extractNodes(defBody, contextNames, helpers, visited, source, baseLineOffset + first, microvm, microvmHandles, true, undefined, noInline))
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

    // match / case: a condition per case, like an if chain
    const matchStatement = flat || !/^match\b/.test(line) ? undefined : readMatch(i)
    if (matchStatement) {
      nodes.push(...headerNodes, ...emitClauseChain(matchStatement.chain))
      i = matchStatement.endIdx
      continue
    }

    // if / elif / else and try / except chains
    const chain = flat ? undefined : readClauseChain(i)
    if (chain) {
      nodes.push(...headerNodes, ...emitClauseChain(chain))
      // Land on the last body line; the for loop's i++ moves past it.
      i = chain[chain.length - 1].endIdx
      continue
    }

    // for / while / async for → loop node followed by the loop body, which can sit on the header line
    const loopHead = /^(?:async\s+)?(for|while)\b\s*([\s\S]*)$/.exec(lineText(i))
    const loopColon = loopHead ? headerColon(loopHead[2]) : -1
    if (loopHead && loopColon >= 0) {
      const header = loopHead[2].slice(0, loopColon).trim()
      const inlineBody = loopHead[2].slice(loopColon + 1).trim()
      const headerEnd = headerOf(i).endIdx
      const loopBody = inlineBody || extractPythonBlock(body, lineStarts[headerEnd] + lines[headerEnd].length)
      const bodyFirstLine = inlineBody ? headerEnd : blockFirstLine(headerEnd)
      const lastLine = inlineBody ? headerEnd : bodyFirstLine + loopBody.split('\n').length - 1
      const scope: LoopScope = {}
      const bodyNodes = extractNodes(loopBody, contextNames, helpers, visited, source, baseLineOffset + bodyFirstLine, microvm, microvmHandles, flat, scope, noInline)

      // A while header runs on every pass, so its operation is the first of the body. A for
      // header's iterable is read once, before the loop.
      if (loopHead[1] === 'while') bodyNodes.unshift(...headerNodes)
      else nodes.push(...headerNodes)

      if (bodyNodes.length > 0) {
        const iterations = loopHead[1] === 'for' ? pythonLoopIterations(header) : undefined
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
        i = lastLine
        continue
      }
    }

    // A comprehension whose element calls an operation is a loop: `[context.step(fn, name="x") for x in items]`
    if (!/^(?:async\s+)?(?:if|elif|else|while|for|match|with|try|except|finally|def|class|lambda|@)\b/.test(line)) {
      const end = statementEnd(i)
      const text = lines.slice(i, end + 1).map((l) => stripComment(l)).join('\n')
      const comprehension = comprehensionOf(text)
      if (comprehension && callsIn(comprehension.element).length > 0) {
        const line0 = absLine + breaksBefore(text, comprehension.elementStart)
        const bodyNodes = nodesOfText(comprehension.element, line0)
        if (bodyNodes.length > 0) {
          const header = comprehension.header.replace(/\s+/g, ' ')
          const iterations = pythonLoopIterations(header)
          nodes.push({
            id: nextId('loop'),
            kind: 'loop',
            label: loopLabel(header, iterations),
            loopHeader: header,
            bodyCount: bodyNodes.length,
            iterations,
            sourceLine: absLine,
          }, ...bodyNodes)
          i = end
          continue
        }
      }
    }

    // An operation on the right of `and` or `or`, or in a branch of `a if c else b`, runs only sometimes (DV-53)
    if (!flat && !/^(?:async\s+)?(?:if|elif|else|while|for|match|with|try|except|finally|def|class|lambda|@)\b/.test(line)) {
      const end = statementEnd(i)
      const text = lines.slice(i, end + 1).map((l) => stripComment(l)).join('\n')
      const expr = text.replace(/^\s*(?:return\s+|[A-Za-z_][\w.]*(?:\[[^\]\n]*\])*\s*(?::[^=\n]+)?=(?!=)\s*)/, '')
      const conditional = conditionalNodes(expr, absLine + breaksBefore(text, text.length - expr.length))
      if (conditional) {
        // `return a and context.step(...)` ends the run after either side
        if (/^\s*return\b/.test(text)) markEnd(conditional, 'exit')
        nodes.push(...conditional)
        i = end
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

    // Several durable calls on one line, none of them behind `and`, `or` or `if`/`else`: every one is drawn,
    // in source order (`a, b = context.step(...), context.step(...)`, `x = context.step(...) + context.step(...)`,
    // `context.step(...); context.step(...)`).
    if (!matched && !/^(?:async\s+)?(?:if|elif|else|while|for|match|with|try|except|finally|def|class|lambda|@)\b/.test(line)) {
      const end = statementEnd(i)
      const text = lines.slice(i, end + 1).map((l) => stripComment(l)).join('\n')
      const here = callsIn(text).filter((call) => call.start <= lines[i].length)
      if (here.length > 1) {
        for (const call of here) {
          nodes.push(...nodesOfText(text.slice(call.start, call.end), absLine + breaksBefore(text, call.start)))
        }
        i += breaksBefore(text, here[here.length - 1].end)
        continue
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
          if (config.retryStrategy) node.retryStrategy = config.retryStrategy
          if (config.subType) node.subType = config.subType
          if (callCanPause(lines, i, source)) node.pauses = true
        }

        if (info.kind === 'createCallback' || info.kind === 'waitForCallback') {
          const config = extractPythonConfig(lines, i)
          if (config.subType) node.subType = config.subType
          if (info.kind === 'waitForCallback') {
            if (callCanPause(lines, i, source)) node.pauses = true
            // The submitter step takes the handler's default retry strategy unless the config sets its own.
            if (config.retryExplicit || config.opaqueConfig) node.retryExplicit = true
          }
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
        // The strategy's function name, like a handler default's label (DV-75).
        const retryStrategy = span.text.match(/\bretry_strategy\s*=\s*([A-Za-z_][\w.]*)/)?.[1]
        const children = retryHelper
          ? extractNodes(retryHelper.body, [retryHelper.contextParam], helpers, new Set(), source, retryHelper.offset, microvm, microvmHandles)
          : []
        nodes.push({
          id: retryId,
          kind: 'withRetry',
          label: (nameArg && operationNameValue(nameArg.value)) || 'retry',
          nestingType: config.nestingType,
          ...(retryStrategy ? { retryStrategy } : {}),
          sourceLine: absLine,
          ...(children.length > 0 ? { children } : {}),
        })
        i = Math.max(i, span.endIdx)
      }
    }

    if (!matched) {
      for (const [funcName, helper] of helpers) {
        if (noInline || suppressedHelpers.has(funcName)) continue
        if (new RegExp(`(?<![\\w])${escapeRegExp(funcName)}\\(`).test(line) && !/^(?:async\s+)?def\s+/.test(line) && !visited.has(funcName)) {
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
        // A `)` before the call's own `(` closes an earlier call on a multi-line statement.
        if (started) depth--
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
  /** The label of the call's own `retry_strategy`: a name, or `custom` for a lambda (DV-78). */
  retryStrategy?: string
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
  // A child context that writes no record is the child-context form of NestingType.FLAT (DV-73).
  else if (/["']?\s*is_virtual\s*["']?\s*[=:]\s*True\b/.test(searchText)) flags.nestingType = 'FLAT'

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
  const retry = searchText.match(/["']?\bretry_strategy["']?\s*[=:]\s*([A-Za-z_][\w.]*)/)?.[1]
  if (retry) flags.retryStrategy = retry === 'lambda' ? 'custom' : retry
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
  return textCanPause(ownCallText(lines, lineIdx), source)
}

/** Whether config or strategy text can pause the execution, following a variable or function it names through the file. */
function textCanPause(text: string, source: string): boolean {
  const seen = new Set<string>()
  const check = (text: string, depth: number): boolean => {
    if (/\bon_pause\s*=\s*(?!None\b)\S/.test(text)) return true
    if (/\bpause_every\s*=\s*(?!None\b|0\b)\S/.test(text)) return true
    if (/\bRetryDecision\.retry\s*\([\s\S]*?\bpause\s*=\s*(?!False\b)[^\s,)]/.test(text)) return true
    if (depth === 0) return false
    for (const ref of text.matchAll(/(?<![\w.])(?:config|retry_strategy|default_retry_strategy)\s*=\s*([A-Za-z_]\w*)\s*(?:[,)]|$)/g)) {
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
  return check(text, 3)
}

/**
 * Whether the handler's `default_retry_strategy` can pause the execution (`pause_every`, or a decision with
 * `pause=True`), read from `@durable_execution(...)` or `durable_execution(fn, ...)`. A step that sets no
 * retry strategy of its own inherits it, and so does the submitter step of `wait_for_callback` (DV-61).
 */
function defaultRetryPauses(source: string): boolean {
  const code = blankComments(source)
  for (const match of code.matchAll(/(?<![\w])durable_execution\s*\(/g)) {
    const retry = parseArgsAt(code, match.index! + match[0].length - 1).find((arg) => arg.keyword === 'default_retry_strategy')?.value
    if (retry && textCanPause(`default_retry_strategy=${retry}`, source)) return true
  }
  return false
}

/** Mark the steps and callbacks that inherit a pausing default retry strategy, at any depth. */
function markInheritedPauses(nodes: WorkflowNode[]): void {
  for (const node of nodes) {
    if ((node.kind === 'step' || node.kind === 'waitForCallback') && node.retryStrategy === undefined && !node.retryExplicit) node.pauses = true
    if (node.children) markInheritedPauses(node.children)
    for (const branch of node.branches ?? []) markInheritedPauses(branch.nodes)
  }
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
    const helpers = findHelperFunctions(source, contextNames)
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
    if (defaultRetryPauses(source)) markInheritedPauses(allNodes)
    applyHandlerDefaults(allNodes, findHandlerDefaults(source))
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)
    const otel = detectPythonOtel(source, filePath)

    return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
  }
}
