/**
 * Go parser for the AWS Durable Execution SDK for Go (GA v1.0).
 *
 * Uses regex-based parsing to find `durable.Start(handler)` entry points and
 * extract the package-level generic primitive functions. The Go SDK uses
 * free functions whose first argument is the durable Context and whose second
 * argument is the operation name:
 *
 *   durable.Step(ctx, "greet", func(sc durable.StepContext) (string, error) { ... })
 *   durable.Wait(ctx, "cooling-off", 5*time.Second)
 *   durable.Invoke[Receipt](ctx, "charge", paymentFnArn, order, durable.WithTenantID("t1"))
 *   durable.Parallel(ctx, "fanout", []durable.Branch[string]{
 *       {Name: "a", Func: func(ctx durable.Context) (string, error) { ... }},
 *   }, durable.WithMaxConcurrency(2))
 *
 * Concurrency combinators `All`, `AllSettled`, `Any`, `Race`, and `Select`
 * map to the promise-combinator kinds. `Go` runs durable work concurrently on
 * a child context and maps to runInChildContext.
 *
 * Structural scanning (brace/paren matching, argument splitting) is done over
 * a length-preserving "mask" of the source in which string, rune, and comment
 * contents are blanked. Positions and line numbers therefore line up with the
 * original text, while delimiters that appear inside strings, runes, or
 * comments cannot confuse the scanner.
 */

import { readFileSync } from 'node:fs'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph } from '../graph.js'
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { lastContentLine } from '../source-lines.js'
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
// Primitive mapping: Go function name → graph NodeKind
// ---------------------------------------------------------------------------

interface PrimitiveInfo {
  kind: WorkflowNode['kind']
  idPrefix: string
}

const PRIMITIVES: Record<string, PrimitiveInfo> = {
  'Step': { kind: 'step', idPrefix: 'step' },
  'StepAsync': { kind: 'step', idPrefix: 'step' },
  'Invoke': { kind: 'invoke', idPrefix: 'invoke' },
  'InvokeAsync': { kind: 'invoke', idPrefix: 'invoke' },
  'Parallel': { kind: 'parallel', idPrefix: 'parallel' },
  'ParallelMixed': { kind: 'parallel', idPrefix: 'parallel' },
  'Map': { kind: 'map', idPrefix: 'map' },
  'Wait': { kind: 'wait', idPrefix: 'wait' },
  'WaitAsync': { kind: 'wait', idPrefix: 'wait' },
  'WaitForCallback': { kind: 'waitForCallback', idPrefix: 'callback' },
  'CreateCallback': { kind: 'createCallback', idPrefix: 'createcb' },
  'WaitForCondition': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'RunInChildContext': { kind: 'runInChildContext', idPrefix: 'child' },
  'RunInChildContextAsync': { kind: 'runInChildContext', idPrefix: 'child' },
  'Go': { kind: 'runInChildContext', idPrefix: 'go' },
  'Retry': { kind: 'withRetry', idPrefix: 'retry' },
  'All': { kind: 'promiseAll', idPrefix: 'all' },
  'Join': { kind: 'promiseAll', idPrefix: 'join' },
  'AllSettled': { kind: 'promiseAllSettled', idPrefix: 'allsettled' },
  'Any': { kind: 'promiseAny', idPrefix: 'any' },
  'Race': { kind: 'promiseRace', idPrefix: 'race' },
  'Select': { kind: 'promiseRace', idPrefix: 'select' },
}

const METHOD_NAMES = Object.keys(PRIMITIVES)

// ---------------------------------------------------------------------------
// Length-preserving masking of strings, runes, and comments
// ---------------------------------------------------------------------------

/**
 * Return a copy of `text` with the contents of string literals, rune
 * literals, and comments replaced by spaces. Newlines and the overall length
 * are preserved, so an index into the mask is also a valid index into the
 * original text.
 */
function maskCode(text: string): string {
  const out = text.split('')
  const len = text.length
  const blank = (i: number) => {
    if (out[i] !== '\n') out[i] = ' '
  }

  let i = 0
  while (i < len) {
    const ch = text[i]
    const next = text[i + 1]

    if (ch === '/' && next === '/') {
      while (i < len && text[i] !== '\n') {
        blank(i)
        i++
      }
      continue
    }

    if (ch === '/' && next === '*') {
      blank(i)
      blank(i + 1)
      i += 2
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) {
        blank(i)
        i++
      }
      if (i < len) {
        blank(i)
        blank(i + 1)
        i += 2
      }
      continue
    }

    if (ch === '"' || ch === '`' || ch === "'") {
      const quote = ch
      blank(i)
      i++
      while (i < len) {
        if (quote !== '`' && text[i] === '\\') {
          blank(i)
          i++
          if (i < len) {
            blank(i)
            i++
          }
          continue
        }
        if (text[i] === quote) {
          blank(i)
          i++
          break
        }
        blank(i)
        i++
      }
      continue
    }

    i++
  }

  return out.join('')
}

/**
 * Return a copy of `text` with comments replaced by spaces. Unlike `maskCode`
 * the contents of strings and runes are kept, so the result can be sliced into
 * labels and arguments without comment text leaking in. Newlines and length are
 * preserved.
 */
function blankComments(text: string): string {
  const out = text.split('')
  const len = text.length
  let i = 0
  while (i < len) {
    const ch = text[i]
    const next = text[i + 1]

    if (ch === '/' && (next === '/' || next === '*')) {
      const start = i
      if (next === '/') {
        while (i < len && text[i] !== '\n') i++
      } else {
        i += 2
        while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i++
        i = Math.min(i + 2, len)
      }
      for (let k = start; k < i; k++) {
        if (out[k] !== '\n') out[k] = ' '
      }
      continue
    }

    if (ch === '"' || ch === '`' || ch === "'") {
      const quote = ch
      i++
      while (i < len) {
        if (quote !== '`' && text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }

    i++
  }
  return out.join('')
}

interface SourceViews {
  /** The source with comments blanked, safe to slice into labels and arguments. */
  code: string
  /** The source with comments, strings and runes blanked, safe for delimiter scanning. */
  mask: string
}

let cachedSource: string | undefined
let cachedViews: SourceViews | undefined

/** Comment-free and fully masked views of a source file, cached for repeated lookups. */
function sourceViews(source: string): SourceViews {
  if (cachedSource !== source || !cachedViews) {
    cachedSource = source
    cachedViews = { code: blankComments(source), mask: maskCode(source) }
  }
  return cachedViews
}

/** The 1-based line number of the character at `index`. */
function lineAtIndex(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') line++
  }
  return line
}

/** The number of line breaks in `text` before `index`. */
function newlinesBefore(text: string, index: number): number {
  return lineAtIndex(text, index) - 1
}

/** Index of the delimiter that closes the one at `openIdx`, or -1 when unbalanced. */
function matchingClose(mask: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < mask.length; i++) {
    const ch = mask[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

interface TextPart {
  text: string
  /** Offset of the trimmed text within the string that was split. */
  start: number
}

/** Split `text` between `from` and `to` at commas that are not nested in brackets. */
function splitTopLevelParts(text: string, mask: string, from: number, to: number): TextPart[] {
  const parts: TextPart[] = []
  let depth = 0
  let partStart = from
  const push = (end: number) => {
    const raw = text.slice(partStart, end)
    const trimmed = raw.trim()
    if (trimmed !== '') parts.push({ text: trimmed, start: partStart + (raw.length - raw.trimStart().length) })
  }
  for (let i = from; i < to; i++) {
    const ch = mask[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      push(i)
      partStart = i + 1
    }
  }
  push(to)
  return parts
}

/** The top-level arguments of the call whose opening parenthesis is at `openIdx` in `callText`. */
function callArgumentParts(callText: string, openIdx: number): TextPart[] {
  const mask = maskCode(callText)
  const close = matchingClose(mask, openIdx)
  return splitTopLevelParts(callText, mask, openIdx + 1, close === -1 ? callText.length : close)
}

/**
 * Skip optional generic type arguments after a function name and return the
 * index of the opening parenthesis of the call, or -1 when there is none.
 */
function findCallOpen(mask: string, afterNameIdx: number): number {
  let k = afterNameIdx
  while (mask[k] === ' ' || mask[k] === '\t') k++
  if (mask[k] === '[') {
    const close = matchingClose(mask, k)
    if (close === -1) return -1
    k = close + 1
    while (mask[k] === ' ' || mask[k] === '\t') k++
  }
  return mask[k] === '(' ? k : -1
}

// ---------------------------------------------------------------------------
// Generic Go parsing helpers
// ---------------------------------------------------------------------------

/** Find the package alias used for the durable SDK import (default "durable"). */
function findPackageAlias(source: string): string {
  const match = source.match(/(\w+)\s+"github\.com\/aws\/aws-durable-execution-sdk-go\/durable"/)
  const alias = match?.[1]
  if (!alias || alias === 'import') return 'durable'
  return alias
}

/**
 * Extract a brace-delimited block whose opening brace is at `openIdx`.
 * `mask` is `maskCode(text)`; braces inside strings/comments are ignored.
 * Returns the block content without the outer braces.
 */
function extractBlock(text: string, mask: string, openIdx: number): string {
  let depth = 1
  let i = openIdx + 1
  while (i < text.length && depth > 0) {
    const ch = mask[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    i++
  }
  return text.slice(openIdx + 1, i - 1)
}

/**
 * Find the handler body: the named function passed to `<alias>.Start()` or
 * `<alias>.Wrap()` (or an inline function literal).
 */
function extractHandlerBody(
  source: string,
  alias: string,
): { name?: string; body: string; offset: number } | null {
  const mask = maskCode(source)
  const entryPattern = new RegExp(`\\b${alias}\\.(?:Start|Wrap)(?:\\[[^\\]]*\\])?\\s*\\(`)
  const entry = entryPattern.exec(mask)
  if (!entry) return null

  const argStart = entry.index + entry[0].length
  const argHead = mask.slice(argStart, argStart + 120)

  // Inline function literal: Start(func(ctx durable.Context, ...) ... { ... })
  if (/^\s*func\s*\(/.test(argHead)) {
    const parenIdx = mask.indexOf('(', argStart)
    const braceIdx = findSignatureBrace(mask, parenIdx + 1)
    if (braceIdx === -1) return null
    const body = extractBlock(source, mask, braceIdx)
    return { body, offset: lineAtIndex(source, braceIdx) }
  }

  // Named function: Start(handler) → func handler(...) { ... }
  const nameMatch = argHead.match(/^\s*(\w+)\s*[,)]/)
  if (!nameMatch) return null
  const fnName = nameMatch[1]
  const fnPattern = new RegExp(`\\bfunc\\s+${fnName}\\s*\\(`)
  const fnMatch = fnPattern.exec(mask)
  if (!fnMatch) return null

  const braceIdx = findSignatureBrace(mask, fnMatch.index + fnMatch[0].length)
  if (braceIdx === -1) return null
  const body = extractBlock(source, mask, braceIdx)
  return { name: fnName, body, offset: lineAtIndex(source, braceIdx) }
}

/**
 * Find the opening brace of a function body, skipping the parameter and
 * result lists. Go result types may themselves contain parentheses (e.g.
 * `(O, error)`), so scan for the first `{` at paren depth zero.
 */
function findSignatureBrace(mask: string, startIdx: number): number {
  // Callers often pass the index just after the opening `(` of the parameter list.
  let depth = startIdx > 0 && mask[startIdx - 1] === '(' ? 1 : 0
  for (let i = startIdx; i < mask.length; i++) {
    const ch = mask[i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === '{') {
      // `struct{}` and `interface{}` in a parameter or result type are not the body.
      if (/\b(?:struct|interface)\s*$/.test(mask.slice(Math.max(0, i - 12), i))) {
        const close = matchingClose(mask, i)
        if (close === -1) return -1
        i = close
      } else if (depth <= 0) {
        return i
      }
    } else if (ch === ';' && depth <= 0) return -1
  }
  return -1
}

/**
 * Find helper functions that accept a durable Context and contain durable
 * operations, so their calls can be inlined at the call site.
 */
function findHelperFunctions(
  source: string,
  alias: string,
  entryHandler?: string,
): Map<string, { body: string; offset: number }> {
  const helpers = new Map<string, { body: string; offset: number }>()
  const mask = maskCode(source)
  const funcPattern = new RegExp(`\\bfunc\\s+(\\w+)\\s*\\(([^)]*${alias}\\.Context[^)]*)\\)`, 'g')
  const callPattern = new RegExp(`\\b${alias}\\.(?:${METHOD_NAMES.join('|')})\\b`)

  let match
  while ((match = funcPattern.exec(mask)) !== null) {
    const funcName = match[1]
    if (funcName === entryHandler) continue

    const bodyStart = match.index + match[0].length
    const braceIdx = findSignatureBrace(mask, bodyStart)
    if (braceIdx === -1) continue
    const body = extractBlock(source, mask, braceIdx)

    if (callPattern.test(body)) {
      helpers.set(funcName, { body, offset: lineAtIndex(source, braceIdx) })
    }
  }

  return helpers
}

/**
 * Collect a call's text by matching parentheses. Parentheses inside strings
 * and comments are ignored via the mask; the returned text is the original.
 */
function collectCallText(
  lines: string[],
  maskLines: string[],
  startLine: number,
  startChar: number,
): { text: string; endLine: number } {
  let depth = 0
  let started = false
  const parts: string[] = []

  for (let i = startLine; i < lines.length; i++) {
    const segment = i === startLine ? lines[i].slice(startChar) : lines[i]
    const maskSegment = i === startLine ? maskLines[i].slice(startChar) : maskLines[i]
    parts.push(segment)
    for (const ch of maskSegment) {
      if (ch === '(') { started = true; depth++ }
      else if (ch === ')') depth--
    }
    if (started && depth <= 0) return { text: parts.join('\n'), endLine: i }
  }
  return { text: parts.join('\n'), endLine: lines.length - 1 }
}

/**
 * Find a durable primitive call on a line. Handles optional generic type
 * arguments (including nested brackets) between the function name and the
 * opening paren, e.g. `durable.Invoke[map[string]int, []Foo](`.
 */
function findCallOnLine(
  maskLine: string,
  alias: string,
): { method: string; index: number; openParen: number } | null {
  const re = new RegExp(`\\b${alias}\\.(\\w+)`, 'g')
  let match
  while ((match = re.exec(maskLine)) !== null) {
    const method = match[1]
    if (!(method in PRIMITIVES)) continue

    let k = match.index + match[0].length
    while (maskLine[k] === ' ' || maskLine[k] === '\t') k++

    if (maskLine[k] === '[') {
      let depth = 0
      do {
        const ch = maskLine[k]
        if (ch === '[') depth++
        else if (ch === ']') depth--
        k++
      } while (k < maskLine.length && depth > 0)
      while (maskLine[k] === ' ' || maskLine[k] === '\t') k++
    }

    if (maskLine[k] === '(') {
      return { method, index: match.index, openParen: k }
    }
  }
  return null
}

/** Resolve a name/string argument to a display label. */
function labelFromArg(arg: string | undefined, source?: string): string | undefined {
  if (!arg) return undefined
  const str = arg.match(/^"((?:[^"\\]|\\.)*)"$/)
  if (str) return str[1] || undefined
  const raw = arg.match(/^`([^`]*)`$/)
  if (raw) return raw[1] || undefined
  // "audit-"+level and fmt.Sprintf("audit-%s", level) become "audit-?".
  const concatenated = arg.match(/^"((?:[^"\\]|\\.)*)"\s*\+/)
  if (concatenated) return `${concatenated[1]}?`
  const formatted = arg.match(/^(?:\w+\.)?Sprintf\s*\(\s*"((?:[^"\\]|\\.)*)"\s*,/)
  if (formatted) return formatted[1].replace(/%[-+# 0-9.]*[a-zA-Z]/g, '?')
  if (/^[A-Za-z_][\w.]*$/.test(arg)) {
    if (source) {
      const resolved = resolveGoStringConst(source, arg)
      if (resolved !== undefined) return resolved || undefined
    }
    return arg
  }
  return undefined
}

/** Resolve `ident := "literal"` (or `=`, or `const ident =`) from the source. */
function resolveGoStringConst(source: string, ident: string): string | undefined {
  const match = source.match(new RegExp(`\\b${ident}\\s*:?=\\s*"((?:[^"\\\\]|\\\\.)*)"`))
  return match?.[1]
}

/** Default label for an unnamed operation, matching the lowercase style of the other parsers. */
function defaultLabel(method: string): string {
  const base = method.replace(/Async$/, '')
  return base.charAt(0).toLowerCase() + base.slice(1)
}

// ---------------------------------------------------------------------------
// Config extraction
// ---------------------------------------------------------------------------

interface GoConfigFlags {
  nestingType?: string
  completionConfig?: string
  stepSemantics?: string
  tenantId?: string
  subType?: string
  maxConcurrency?: number
  retryStrategy?: string
  timeout?: string
  /** The call names its step semantics, and the name is the default (at least once). */
  semanticsExplicit?: boolean
  /** The call has an `onPause` hook or a retry strategy with `PauseEvery`. */
  pauses?: boolean
}

/** Short label of a retry strategy expression such as `durable.ExponentialBackoff()` or `durable.MustNewRetryStrategy(durable.RetryConfig{...})`. */
function retryStrategyLabel(expr: string, alias: string): string {
  const trimmed = expr.trim()
  const named = trimmed.match(new RegExp(`^(?:${alias}\\.)?(\\w+)\\s*(?:\\(|$)`))
  if (!named) return trimmed
  if (/^(?:Must)?NewRetryStrategy$/.test(named[1])) {
    const attempts = trimmed.match(/MaxAttempts\s*:\s*(\d+)/)
    return attempts ? `RetryConfig(maxAttempts:${attempts[1]})` : 'RetryConfig'
  }
  return named[1]
}

/** The argument text of the first `<name>(...)` call in `text`, read with balanced parentheses. */
function callArgumentText(text: string, name: string): string | undefined {
  const mask = maskCode(text)
  const match = new RegExp(`\\b${name}\\s*\\(`).exec(mask)
  if (!match) return undefined
  const open = match.index + match[0].length - 1
  const close = matchingClose(mask, open)
  return text.slice(open + 1, close === -1 ? text.length : close).trim()
}

function extractGoConfig(callText: string, alias: string): GoConfigFlags {
  const flags: GoConfigFlags = {}

  const nesting = callText.match(/WithNesting\s*\(\s*(?:\w+\.)?Nesting(Nested|Flat)/)
  if (nesting) flags.nestingType = nesting[1].toUpperCase()
  if (new RegExp(`WithChildVirtual\\s*\\(`).test(callText)) flags.nestingType = 'FLAT'

  const concurrency = callText.match(/WithMaxConcurrency\s*\(\s*(\d+)/)
  if (concurrency) flags.maxConcurrency = Number(concurrency[1])

  const completion = callText.match(new RegExp(`WithCompletion\\s*\\(\\s*(?:\\w+\\.)?CompletionConfig\\s*\\{([\\s\\S]*?)\\}`))
  if (completion) {
    const parts: string[] = []
    const min = completion[1].match(/MinSuccessful\s*:\s*(\d+)/)
    if (min) parts.push(`minSuccessful:${min[1]}`)
    const count = completion[1].match(/ToleratedFailureCount\s*:\s*(?:\w+\.Int\()?\s*(\d+)/)
    if (count) parts.push(`toleratedFailures:${count[1]}`)
    const pct = completion[1].match(/ToleratedFailurePercentage\s*:\s*(?:\w+\.Int\()?\s*(\d+)/)
    if (pct) parts.push(`toleratedPct:${pct[1]}%`)
    flags.completionConfig = parts.length > 0 ? parts.join(' ') : 'completion'
  }

  const semantics = callText.match(/WithSemantics\s*\(\s*(?:\w+\.)?(\w+)/)
  if (semantics) {
    flags.stepSemantics = normalizeStepSemantics(semantics[1])
    if (flags.stepSemantics === undefined) flags.semanticsExplicit = true
  }

  const tenant = callText.match(/WithTenantID\s*\(\s*"([^"]+)"/)
  if (tenant) flags.tenantId = tenant[1]

  const subType = callText.match(/With(?:Step|Callback|Child)SubType\s*\(\s*"([^"]+)"/)
  if (subType) flags.subType = subType[1]

  const retry = callArgumentText(callText, 'WithRetry')
  if (retry) flags.retryStrategy = retryStrategyLabel(retry, alias)

  if (/\bWith(?:Submitter)?OnPause\s*\(/.test(callText) || /\bPauseEvery\s*:\s*(?!0\b)[\w(]/.test(callText)) flags.pauses = true

  const timeout = callText.match(/With(?:Callback|CallbackHeartbeat)Timeout\s*\(\s*([^)]+?)\s*\)/)
  if (timeout) flags.timeout = timeout[1].trim()

  return flags
}

// ---------------------------------------------------------------------------
// Branch extraction
// ---------------------------------------------------------------------------

type HelperMap = Map<string, { body: string; offset: number }>

interface FunctionBody {
  openBrace: number
  closeBrace: number
  /** 1-based line of the `func` keyword or of the `name := func` assignment. */
  defLine: number
}

/**
 * Find the body of a package-level function, a method, or a closure assigned
 * to a variable (`name := func(...) {`), by name.
 */
function findFunctionBody(source: string, name: string): FunctionBody | undefined {
  const { mask } = sourceViews(source)
  const declared = new RegExp(`\\bfunc\\s+(?:\\([^)]*\\)\\s*)?${name}\\s*(?:\\[[^\\]]*\\])?\\s*\\(`)
  const assigned = new RegExp(`\\b${name}\\s*:?=\\s*func\\s*\\(`)
  const match = declared.exec(mask) ?? assigned.exec(mask)
  if (!match) return undefined
  const openBrace = findSignatureBrace(mask, match.index + match[0].length)
  if (openBrace === -1) return undefined
  const closeBrace = matchingClose(mask, openBrace)
  if (closeBrace === -1) return undefined
  return { openBrace, closeBrace, defLine: lineAtIndex(source, match.index) }
}

/** Function names whose body is being resolved, to stop a branch that refers to itself. */
const resolvingFunctions = new Set<string>()

interface ResolvedFunction {
  name: string
  nodes: WorkflowNode[]
  /** Line of the function definition, when the source defines it. */
  defLine?: number
}

/**
 * Resolve a function-valued expression to the nodes in its body: `stockBranch`,
 * `svc.stockBranch`, `processItem[string]`, or a factory call `makeBranch(id)`
 * that returns a closure.
 */
function resolveFunctionReference(
  expression: string,
  source: string,
  helpers: HelperMap,
  alias: string,
): ResolvedFunction | undefined {
  const ref = expression.match(/^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)\s*(?:\[.*\])?\s*(\(|$)/s)
  if (!ref) return undefined
  const name = ref[1]
  const isFactoryCall = ref[2] === '('
  const definition = findFunctionBody(source, name)
  if (!definition || resolvingFunctions.has(name)) return { name, nodes: [], defLine: definition?.defLine }

  const { mask } = sourceViews(source)
  let openBrace = definition.openBrace
  let closeBrace = definition.closeBrace
  if (isFactoryCall) {
    // A factory returns the closure that holds the durable calls: use the last returned one.
    const returned = [...mask.slice(openBrace, closeBrace).matchAll(/\breturn\s+func\s*\(/g)].pop()
    if (returned) {
      const closureBrace = findSignatureBrace(mask, openBrace + returned.index + returned[0].length)
      const closureClose = closureBrace === -1 ? -1 : matchingClose(mask, closureBrace)
      if (closureClose !== -1) {
        openBrace = closureBrace
        closeBrace = closureClose
      }
    }
  }

  resolvingFunctions.add(name)
  try {
    const body = sourceViews(source).code.slice(openBrace + 1, closeBrace)
    const nodes = extractNodes(body, [], helpers, new Set(), source, lineAtIndex(source, openBrace), alias)
    return { name, nodes, defLine: definition.defLine }
  } finally {
    resolvingFunctions.delete(name)
  }
}

/**
 * Read the handler-level defaults from the options of `<alias>.Start` / `<alias>.Wrap`:
 * `WithDefaultStepSemantics(...)` and `WithDefaultRetryStrategy(...)`, written inline, in a
 * slice literal, or in a slice variable passed as `opts...`.
 */
function extractHandlerDefaults(source: string, alias: string): { stepSemantics?: string; retryStrategy?: string } {
  const { mask } = sourceViews(source)
  const entry = new RegExp(`\\b${alias}\\.(?:Start|Wrap)(?:\\[[^\\]]*\\])?\\s*\\(`).exec(mask)
  if (!entry) return {}
  const open = entry.index + entry[0].length - 1
  const close = matchingClose(mask, open)
  const parts = splitTopLevelParts(source, mask, open + 1, close === -1 ? source.length : close).slice(1)

  const texts: string[] = []
  for (const part of parts) {
    texts.push(part.text)
    const ident = part.text.match(/^(\w+)\s*(?:\.\.\.)?$/)?.[1]
    if (!ident) continue
    const literal = findSliceLiteral(source, ident)
    if (literal === undefined) continue
    const end = mask.indexOf('{', literal)
    const closeLiteral = end === -1 ? -1 : matchingClose(mask, end)
    if (closeLiteral !== -1) texts.push(source.slice(end, closeLiteral + 1))
  }
  const text = texts.join('\n')

  const defaults: { stepSemantics?: string; retryStrategy?: string } = {}
  const semantics = callArgumentText(text, 'WithDefaultStepSemantics')?.match(/^(?:\w+\.)?(\w+)/)
  if (semantics) defaults.stepSemantics = semantics[1]
  const retry = callArgumentText(text, 'WithDefaultRetryStrategy')
  if (retry) defaults.retryStrategy = retryStrategyLabel(retry, alias)
  return defaults
}

/** Find the `[]T{...}` literal assigned to `ident`, as an index into the source. */
function findSliceLiteral(source: string, ident: string): number | undefined {
  const { mask } = sourceViews(source)
  const match = new RegExp(`\\b${ident}\\b[^=\\n{}]*:?=\\s*\\[\\]`).exec(mask)
  return match ? match.index + match[0].length - 2 : undefined
}

/** Find the `NewTypedBranch(...)` call assigned to `ident`, as an index into the source. */
function findTypedBranchAssignment(source: string, ident: string): number | undefined {
  const { mask } = sourceViews(source)
  const match = new RegExp(`\\b${ident}\\s*:?=\\s*(?=(?:\\w+\\.)*NewTypedBranch\\b)`).exec(mask)
  return match ? match.index + match[0].length : undefined
}

interface BranchSpec {
  nameText?: string
  funcText?: string
  /** 1-based line where the branch's function (or the branch itself) is written. */
  line: number
}

/** Read `NewTypedBranch[T]("name", fn)` starting at `from` in `text`. */
function readTypedBranch(text: string, mask: string, from: number, lineOfOffset: (offset: number) => number): BranchSpec | undefined {
  const head = /^(?:\w+\.)*NewTypedBranch/.exec(mask.slice(from))
  if (!head) return undefined
  const open = findCallOpen(mask, from + head[0].length)
  if (open === -1) return undefined
  const close = matchingClose(mask, open)
  const parts = splitTopLevelParts(text, mask, open + 1, close === -1 ? text.length : close)
  return {
    nameText: parts[0]?.text,
    funcText: parts[1]?.text,
    line: lineOfOffset(parts[1]?.start ?? open),
  }
}

/**
 * Read a branch built by a function in the same file, `branch := func(name, fill string) durable.Branch[T]
 * { return durable.Branch[T]{Name: name, Func: ...} }` or `func branch(...) durable.Branch[T] {...}`,
 * called as `branch("branch-0", "a")`. A parameter given a string literal is replaced by it in the
 * branch's name and function, so each call gets its own name.
 */
function readBranchFactory(name: string, element: TextPart, text: string, mask: string, source: string): BranchSpec | undefined {
  const views = sourceViews(source)
  const definition = new RegExp(`(?:\\b${name}\\s*:?=\\s*func|\\bfunc\\s+${name})\\s*\\(`).exec(views.mask)
  if (!definition) return undefined
  const paramsOpen = definition.index + definition[0].length - 1
  const paramsClose = matchingClose(views.mask, paramsOpen)
  if (paramsClose === -1) return undefined
  const params = splitTopLevelParts(views.code, views.mask, paramsOpen + 1, paramsClose)
    .map((part) => part.text.trim().split(/\s+/)[0])
  // Go groups parameters of one type: `name, fill string` lists `name` with no type of its own.
  const bodyOpen = findSignatureBrace(views.mask, paramsClose + 1)
  if (bodyOpen === -1) return undefined
  const bodyClose = matchingClose(views.mask, bodyOpen)
  if (!/Branch\b/.test(views.mask.slice(paramsClose, bodyOpen))) return undefined
  const ret = /\breturn\s+(?:\w+\.)*Branch\s*\[[^\]]*\]\s*\{/.exec(views.mask.slice(bodyOpen, bodyClose === -1 ? undefined : bodyClose))
  if (!ret) return undefined
  // The literal starts after `return` and its spaces, and ends at the brace that closes it.
  const literalFrom = bodyOpen + ret.index + ret[0].search(/(?:\w+\.)*Branch/)
  const literalEnd = matchingClose(views.mask, bodyOpen + ret.index + ret[0].length - 1)
  const literal: TextPart = { text: views.code.slice(literalFrom, literalEnd + 1), start: literalFrom }
  const spec = readBranchElement(literal, views.code, views.mask, (offset) => lineAtIndex(source, offset), source)
  if (!spec) return undefined

  const callOpen = mask.indexOf('(', element.start)
  const callClose = matchingClose(mask, callOpen)
  const args = splitTopLevelParts(text, mask, callOpen + 1, callClose === -1 ? text.length : callClose)
  const substitute = (value: string | undefined) => {
    if (value === undefined) return value
    let result = value
    params.forEach((param, index) => {
      const arg = args[index]?.text.trim()
      if (param && arg && /^"(?:[^"\\]|\\.)*"$/.test(arg)) result = result.replace(new RegExp(`(?<![\\w."])${param}(?![\\w"])`, 'g'), arg)
    })
    return result
  }
  return { ...spec, nameText: substitute(spec.nameText), funcText: substitute(spec.funcText) }
}

/** Read one element of a branch list: `{Name: ..., Func: ...}`, `NewTypedBranch(...)` or a variable holding one. */
function readBranchElement(
  element: TextPart,
  text: string,
  mask: string,
  lineOfOffset: (offset: number) => number,
  source: string,
): BranchSpec | undefined {
  if (/^(?:\w+\.)*NewTypedBranch\b/.test(element.text)) {
    return readTypedBranch(text, mask, element.start, lineOfOffset)
  }

  // A call to a function that returns a branch, such as `branch("branch-0", "a")` (DV-45).
  const factoryCall = element.text.match(/^([A-Za-z_]\w*)\s*\(/)
  if (factoryCall && !/^(?:\w+\.)*NewTypedBranch$/.test(factoryCall[1])) {
    const spec = readBranchFactory(factoryCall[1], element, text, mask, source)
    if (spec) return spec
  }

  if (/^[A-Za-z_]\w*$/.test(element.text)) {
    const assignedAt = findTypedBranchAssignment(source, element.text)
    if (assignedAt === undefined) return undefined
    const views = sourceViews(source)
    return readTypedBranch(views.code, views.mask, assignedAt, (offset) => lineAtIndex(source, offset))
  }

  const open = mask.indexOf('{', element.start)
  if (open === -1 || open >= element.start + element.text.length) return undefined
  const close = matchingClose(mask, open)
  const fields = splitTopLevelParts(text, mask, open + 1, close === -1 ? text.length : close)
  const keyed = new Map<string, TextPart>()
  const positional: TextPart[] = []
  for (const field of fields) {
    const keyMatch = field.text.match(/^([A-Za-z_]\w*)\s*:(?!=)\s*([\s\S]*)$/)
    if (keyMatch) {
      keyed.set(keyMatch[1], { text: keyMatch[2].trim(), start: field.start + field.text.length - keyMatch[2].length })
    } else {
      positional.push(field)
    }
  }
  const nameField = keyed.get('Name') ?? positional[0]
  const funcField = keyed.get('Func') ?? (keyed.has('Name') ? undefined : positional[1])
  return {
    nameText: nameField?.text,
    funcText: funcField?.text,
    line: lineOfOffset(funcField?.start ?? element.start),
  }
}

/** Turn a branch specification into a branch with its own nodes. */
function buildBranch(
  spec: BranchSpec,
  helpers: HelperMap,
  source: string,
  alias: string,
): WorkflowBranch {
  const explicitName = labelFromArg(spec.nameText, source)
  const placeholder = (label: string, sourceLine: number): WorkflowBranch => ({
    name: label,
    dynamic: false,
    nodes: [{ id: nextId('step'), kind: 'step', label, sourceLine }],
  })

  if (!spec.funcText) {
    return placeholder(explicitName ?? 'branch', spec.line)
  }

  if (/^func\b/.test(spec.funcText)) {
    // Inline closure: its own durable calls are the branch's steps.
    const mask = maskCode(spec.funcText)
    const braceIdx = findSignatureBrace(mask, 4)
    const closureNodes = braceIdx === -1
      ? []
      : extractNodes(
        extractBlock(spec.funcText, mask, braceIdx),
        [],
        helpers,
        new Set(),
        source,
        spec.line + newlinesBefore(spec.funcText, braceIdx),
        alias,
      )
    const closureName = explicitName ?? 'branch'
    return closureNodes.length > 0
      ? { name: closureName, dynamic: false, nodes: closureNodes }
      : placeholder(closureName, spec.line)
  }

  const resolved = resolveFunctionReference(spec.funcText, source, helpers, alias)
  const name = explicitName ?? resolved?.name ?? 'branch'
  if (resolved && resolved.nodes.length > 0) {
    return { name, dynamic: false, nodes: resolved.nodes }
  }
  return placeholder(name, resolved?.defLine ?? spec.line)
}

/**
 * Extract parallel branches from the call's own arguments: a `[]durable.Branch[T]{...}`
 * literal (written inline or assigned to a variable earlier), or the typed branches
 * given to `ParallelMixed`. A branch given by function name or inline closure
 * resolves to its steps; a closure with no durable calls stays one placeholder node.
 */
function extractBranches(
  callText: string,
  openRel: number,
  callLine: number,
  helpers: HelperMap,
  source: string,
  alias: string,
): WorkflowBranch[] {
  const branches: WorkflowBranch[] = []
  const callMask = maskCode(callText)
  const lineOfCallOffset = (offset: number) => callLine + newlinesBefore(callText, offset)
  const lineOfSourceOffset = (offset: number) => lineAtIndex(source, offset)

  const addFromLiteral = (
    text: string,
    mask: string,
    literalStart: number,
    lineOfOffset: (offset: number) => number,
  ) => {
    const open = mask.indexOf('{', literalStart)
    if (open === -1) return
    const close = matchingClose(mask, open)
    const elements = splitTopLevelParts(text, mask, open + 1, close === -1 ? text.length : close)
    for (const element of elements) {
      const spec = readBranchElement(element, text, mask, lineOfOffset, source)
      if (spec) branches.push(buildBranch(spec, helpers, source, alias))
    }
  }

  for (const argument of callArgumentParts(callText, openRel).slice(2)) {
    if (argument.text.startsWith('[]')) {
      addFromLiteral(callText, callMask, argument.start, lineOfCallOffset)
    } else if (/^[A-Za-z_]\w*$/.test(argument.text)) {
      const literalAt = findSliceLiteral(source, argument.text)
      if (literalAt !== undefined) {
        const views = sourceViews(source)
        addFromLiteral(views.code, views.mask, literalAt, lineOfSourceOffset)
      }
    }
  }
  if (branches.length > 0) return branches

  // Unrecognized shapes (branches built by a helper): fall back to named literals.
  const names = new Set<string>()
  const namePattern = /Name\s*:\s*"([^"]*)"/g
  const typedPattern = /NewTypedBranch\s*(?:\[[^\]]*\])?\s*\(\s*"([^"]*)"/g
  for (const pattern of [namePattern, typedPattern]) {
    for (const match of callText.matchAll(pattern)) {
      if (callMask[match.index] === ' ') continue
      names.add(match[1] || 'branch')
    }
  }
  for (const name of names) {
    branches.push({ name, dynamic: false, nodes: [{ id: nextId('step'), kind: 'step', label: name, sourceLine: callLine }] })
  }
  return branches
}

/**
 * Map has no named branches; extract the durable operations inside its
 * per-item callback (a closure, a named function or a factory call) into a
 * single representative branch, or none when it has no durable operations.
 */
function extractMapBranch(
  callText: string,
  openRel: number,
  callLine: number,
  helpers: HelperMap,
  source: string,
  alias: string,
): WorkflowBranch[] {
  const parts = callArgumentParts(callText, openRel)
  const callback = parts.slice(2).find((part) => /^func\b/.test(part.text)) ?? parts[3]
  if (!callback) return []
  let nodes: WorkflowNode[] = []
  if (/^func\b/.test(callback.text)) {
    const mask = maskCode(callText)
    const braceIdx = findSignatureBrace(mask, callback.start + 4)
    if (braceIdx === -1) return []
    const body = extractBlock(callText, mask, braceIdx)
    nodes = extractNodes(body, [], helpers, new Set(), source, callLine + newlinesBefore(callText, braceIdx), alias)
  } else {
    const resolved = resolveFunctionReference(callback.text, source, helpers, alias)
    nodes = resolved?.nodes ?? []
  }

  // An item function with no durable operation has nothing to draw inside the map (DV-40).
  if (!hasOperation(nodes)) return []
  return [{ name: 'each item', dynamic: false, nodes }]
}

// ---------------------------------------------------------------------------
// Core extraction logic
// ---------------------------------------------------------------------------

/**
 * Count iterations for Go loops with literal bounds:
 * `for i := 0; i < 3; i++`, `for range 3` and `for i := range 3`.
 */
function goLoopIterations(header: string): number | undefined {
  const counted = header.match(/^(\w+)\s*:?=\s*(\d+)\s*;\s*(\w+)\s*(<=|<)\s*(\d+)\s*;\s*(?:(\w+)\+\+|(\w+)\s*\+=\s*1)$/)
  if (counted) {
    const [, variable, start, conditionVariable, operator, limit, incrementA, incrementB] = counted
    if (conditionVariable !== variable || (incrementA ?? incrementB) !== variable) return undefined
    const count = Number(limit) - Number(start) + (operator === '<=' ? 1 : 0)
    return count > 0 ? count : undefined
  }
  const ranged = header.match(/^(?:\w+\s*:?=\s*)?range\s+(\d+)$/)
  if (ranged) {
    const count = Number(ranged[1])
    return count > 0 ? count : undefined
  }
  return undefined
}

/** Extract operations inside a Go child-context or retry function literal. */
function extractNestedFunctionNodes(
  fnArg: TextPart | undefined,
  callText: string,
  callLine: number,
  helpers: HelperMap,
  source: string,
  alias: string,
): WorkflowNode[] {
  if (!fnArg) return []
  const mask = maskCode(callText)
  const braceIdx = mask.indexOf('{', fnArg.start)
  if (braceIdx === -1 || braceIdx >= fnArg.start + fnArg.text.length) return []

  const prefix = callText.slice(fnArg.start, braceIdx)
  const childName = prefix.match(/func\s*\(\s*([A-Za-z_]\w*)/)?.[1]
  if (!childName) return []

  const childBody = extractBlock(callText, mask, braceIdx)
  const childOffset = callLine + newlinesBefore(callText, braceIdx)
  return extractNodes(childBody, [childName], helpers, new Set(), source, childOffset, alias)
}

/** One `if`, `else if` or `else` clause of a Go if chain. */
interface GoClause {
  kind: 'if' | 'elif' | 'else'
  condition?: string
  nodes: WorkflowNode[]
  returns: boolean
  /** Absolute source line of the clause header. */
  line: number
  /** The clause ends with a `continue` or `break` of the loop in `scope`. */
  loopJump?: { kind: 'continue' | 'break'; scope: LoopScope }
}

/**
 * The loop a `continue` or `break` refers to. Inside a `switch` or `select` a bare `break`
 * leaves that statement instead of the loop, so `breaks` is false there.
 */
interface JumpContext {
  scope: LoopScope
  breaks: boolean
}

/**
 * Turn an if / else if / else chain into flat nodes. A condition node is
 * followed by its body, and a body that does not return skips the later
 * clauses through `thenSkip`. An `else` body is plain nodes after the last
 * condition, whose "no" edge reaches it. When no `if` or `else if` body has
 * durable calls, the `else` gets a condition of its own.
 */
function emitGoClauseChain(chain: GoClause[]): WorkflowNode[] {
  const guarded = chain.filter((clause) => clause.kind !== 'else')
  // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
  // Go's `if err != nil { return ... }` follows nearly every call, so it is not drawn as a condition.
  const isGuard = (clause: GoClause) =>
    clause.kind !== 'else' && clause.nodes.length === 0 && clause.returns
    && (clause.loopJump !== undefined || !/\berr\w*\s*!=\s*nil\b/.test(clause.condition ?? ''))
  const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
  const segments: { cond?: WorkflowNode; nodes: WorkflowNode[]; returns: boolean; loopJump?: GoClause['loopJump'] }[] = []
  let elseReturns = false

  for (const clause of chain) {
    // A `continue` or `break` with no durable calls before it is a guard of the loop.
    if (isGuard(clause)) {
      const label = clause.condition ?? ''
      segments.push({
        cond: { id: nextId('cond'), kind: 'condition', label, condition: label, thenExits: true, sourceLine: clause.line },
        nodes: [],
        returns: true,
        loopJump: clause.loopJump,
      })
      continue
    }
    if (clause.nodes.length === 0) {
      // An else without durable calls that ends the run sends the "no" path to End.
      if (clause.kind === 'else' && clause.returns) elseReturns = true
      continue
    }
    if (clause.kind === 'else' && hasCondition) {
      segments.push({ nodes: clause.nodes, returns: clause.returns, loopJump: clause.loopJump })
      continue
    }
    const label = clause.kind === 'else'
      ? `not (${guarded.map((guard) => guard.condition).join(' or ')})`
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
      loopJump: clause.loopJump,
    })
  }

  const out: WorkflowNode[] = []
  segments.forEach((segment, index) => {
    if (segment.cond && !segment.returns) {
      const skip = segments
        .slice(index + 1)
        .reduce((sum, later) => sum + (later.cond ? 1 : 0) + later.nodes.length, 0)
      if (skip > 0) segment.cond.thenSkip = skip
    }
    if (segment.cond) out.push(segment.cond)
    out.push(...segment.nodes)
    if (!segment.cond && segment.returns) {
      const last = segment.nodes[segment.nodes.length - 1]
      if (last.kind !== 'condition') last.exits = true
    }
    if (segment.loopJump) {
      const jumping = segment.nodes.length === 0 ? segment.cond : segment.nodes[segment.nodes.length - 1]
      if (jumping && jumping.kind !== 'loop') markLoopJump(jumping, segment.loopJump.kind)
    }
  })
  if (elseReturns) {
    const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
    if (lastCond) lastCond.elseReturns = true
  }
  return out
}

/**
 * Find the start of the final top-level `return` statement in a function body
 * and return its 1-based line. Falls back to the last content line.
 */
function finalReturnLine(body: string, baseLineOffset: number): number {
  const mask = maskCode(body)
  let depth = 0
  let lastReturn = -1
  for (let i = 0; i < mask.length; i++) {
    const ch = mask[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (depth === 0 && ch === 'r' && /^return\b/.test(mask.slice(i, i + 7)) && !/\w/.test(mask[i - 1] ?? ' ')) {
      lastReturn = i
    }
  }
  if (lastReturn === -1) return lastContentLine(body, baseLineOffset)
  return baseLineOffset + newlinesBefore(body, lastReturn)
}

/** Whether `ident` is passed somewhere as a branch or map function, so its closure is not top-level flow. */
function isUsedAsFunctionValue(source: string, ident: string): boolean {
  const { mask } = sourceViews(source)
  const pattern = new RegExp(
    `\\bFunc\\s*:\\s*${ident}\\b`
    + `|\\b(?:NewTypedBranch|Map)\\b[^\\n]*,\\s*${ident}\\s*[,)]`
    + `|\\{[^{}\\n]*,\\s*${ident}\\s*\\}`,
  )
  return pattern.test(mask)
}

/**
 * An enclosing block of the code being read: the futures it started and its node
 * list so far. The list is still being built, so no condition or loop in it counts
 * over the nodes taken from it.
 */
interface OuterScope {
  futureVars: Map<string, WorkflowNode>
  nodes: WorkflowNode[]
}

/** Combinators that wait on a slice of futures (`Select` runs its own branches). */
const COMBINATOR_METHODS = new Set(['All', 'Join', 'AllSettled', 'Any', 'Race'])

/** Calls that return a future, which starts running at the call. */
const FUTURE_METHODS = new Set(['StepAsync', 'WaitAsync', 'InvokeAsync', 'RunInChildContextAsync', 'Go'])

/**
 * Resolve the futures a combinator waits on into one branch each. `sliceArg` is the
 * slice argument: a literal written in the call, or a variable holding one. An element
 * is a variable assigned earlier in the same function, or an operation call written in
 * place. Members found are removed from `nodes`, so each shows only in its branch.
 * Anything that cannot be resolved (a slice built with `append`, a helper's future) is
 * left out and keeps its place in the sequence.
 */
function resolveCombinatorBranches(
  sliceArg: TextPart | undefined,
  callText: string,
  callLine: number,
  nodes: WorkflowNode[],
  futureVars: Map<string, WorkflowNode>,
  contextNames: string[],
  helpers: HelperMap,
  visited: Set<string>,
  source: string,
  alias: string,
  outer: OuterScope[] = [],
): WorkflowBranch[] {
  if (!sliceArg) return []
  const members: WorkflowNode[] = []
  const take = (member: WorkflowNode | undefined) => {
    if (member && !members.includes(member)) members.push(member)
  }

  let text = callText
  let mask = maskCode(callText)
  let literalStart: number
  let lineOfOffset = (offset: number) => callLine + newlinesBefore(callText, offset)
  let inPlace = true
  if (sliceArg.text.startsWith('[]')) {
    literalStart = sliceArg.start
  } else if (/^[A-Za-z_]\w*$/.test(sliceArg.text)) {
    const at = findSliceLiteral(source, sliceArg.text)
    if (at === undefined) return []
    const views = sourceViews(source)
    text = views.code
    mask = views.mask
    literalStart = at
    lineOfOffset = (offset) => lineAtIndex(source, offset)
    inPlace = false
  } else {
    return []
  }

  const open = mask.indexOf('{', literalStart)
  if (open === -1) return []
  const close = matchingClose(mask, open)
  const elements = splitTopLevelParts(text, mask, open + 1, close === -1 ? text.length : close)
  const callPattern = new RegExp(`^${alias}\\.(\\w+)`)
  for (const element of elements) {
    if (/^[A-Za-z_]\w*$/.test(element.text)) {
      if (futureVars.has(element.text)) {
        take(futureVars.get(element.text))
        continue
      }
      // Not started in this block: the nearest enclosing block that started it wins.
      const scope = outer.find((candidate) => candidate.futureVars.has(element.text))
      const member = scope?.futureVars.get(element.text)
      if (scope && member) {
        take(member)
        const at = scope.nodes.indexOf(member)
        if (at !== -1) scope.nodes.splice(at, 1)
      }
      continue
    }
    const method = callPattern.exec(element.text)?.[1]
    if (!method || !FUTURE_METHODS.has(method)) continue
    const line = lineOfOffset(element.start)
    if (inPlace) {
      const parsed = extractNodes(element.text, contextNames, helpers, visited, source, line, alias)
      take(parsed[0])
      // Anything else the element produced stays in the sequence.
      nodes.push(...parsed.slice(1))
    } else {
      // A slice variable's literal was read as ordinary lines: its operations are already in the sequence.
      take(nodes.find((node) => node.sourceLine === line && !members.includes(node)))
    }
  }

  for (const member of members) {
    const at = nodes.indexOf(member)
    if (at !== -1) nodes.splice(at, 1)
  }
  return members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] }))
}

function extractNodes(
  body: string,
  contextNames: string[],
  inheritedHelpers: HelperMap,
  visited: Set<string>,
  source: string,
  baseLineOffset: number,
  alias = 'durable',
  outer: OuterScope[] = [],
  jump?: JumpContext,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []
  // Futures assigned to a variable (`a := durable.StepAsync(...)`), for combinators that take them by name.
  const futureVars = new Map<string, WorkflowNode>()
  // The same starts in source order, with where each sits in `body`, for operations awaited one at a time (DV-3).
  const futureStarts: FutureStart[] = []
  // Blocks that enclose this one, nearest first, for futures started outside it.
  const scopes: OuterScope[] = [{ futureVars, nodes }, ...outer]
  // Parse from a comment-free copy so brackets in comments cannot confuse
  // argument and condition parsing. Line structure is unchanged.
  const bodyCode = blankComments(body)
  const lines = bodyCode.split('\n')
  const bodyMask = maskCode(body)
  const maskLines = bodyMask.split('\n')

  // Character offset of each line within `body`, for locating braces.
  const lineStarts: number[] = []
  let acc = 0
  for (const line of lines) {
    lineStarts.push(acc)
    acc += line.length + 1
  }

  /** 0-based line index within `body` of the character at `index`. */
  const lineIndexAt = (index: number): number => newlinesBefore(bodyMask, index)

  // Closures declared in this block that hold durable calls and are called by name (`compensate()`).
  // Their operations are drawn where they are called, not where they are declared, so a closure
  // that only an error branch calls is drawn on that branch.
  const localClosures = new Map<string, { body: string; offset: number }>()
  const closureSpans = new Map<number, number>()
  {
    const durableCall = new RegExp(`\\b${alias}\\.(?:${METHOD_NAMES.join('|')})\\b`)
    let braceDepth = 0
    for (let i = 0; i < lines.length; i++) {
      const maskTrimmed = maskLines[i].trim()
      const closure = braceDepth === 0 ? maskTrimmed.match(/^((?:var\s+)?(\w+)\s*:?=\s*)func\s*\(/) : null
      if (closure && !isUsedAsFunctionValue(source, closure[2])) {
        const indent = lines[i].length - lines[i].trimStart().length
        const funcKeyword = lineStarts[i] + indent + closure[1].length
        const braceIdx = findSignatureBrace(bodyMask, funcKeyword + 4)
        const close = braceIdx === -1 ? -1 : matchingClose(bodyMask, braceIdx)
        if (close !== -1) {
          const closureBody = extractBlock(body, bodyMask, braceIdx)
          const called = new RegExp(`(?<![\\w.])${closure[2]}\\s*\\(`)
          const outside = bodyMask.slice(0, funcKeyword) + ' '.repeat(close + 1 - funcKeyword) + bodyMask.slice(close + 1)
          if (durableCall.test(closureBody) && called.test(outside)) {
            localClosures.set(closure[2], { body: closureBody, offset: baseLineOffset + lineIndexAt(braceIdx) })
            closureSpans.set(i, lineIndexAt(close))
          }
        }
      }
      for (const ch of maskLines[i]) {
        if (ch === '{') braceDepth++
        else if (ch === '}') braceDepth--
      }
    }
  }
  const helpers: HelperMap = localClosures.size > 0 ? new Map([...inheritedHelpers, ...localClosures]) : inheritedHelpers

  /**
   * Read the if chain whose first block opens at `firstBrace`: the `if`, any
   * `else if` clauses and a final `else`, each with its nodes.
   */
  const readIfChain = (
    headerIdx: number,
    firstBrace: number,
    firstCondition: string,
  ): { clauses: GoClause[]; endLineIdx: number } => {
    const clauses: GoClause[] = []
    let kind: GoClause['kind'] = 'if'
    let condition: string | undefined = firstCondition
    let clauseHeader = headerIdx
    let openIdx = firstBrace
    let closeIdx = firstBrace

    for (;;) {
      const found = matchingClose(bodyMask, openIdx)
      closeIdx = found === -1 ? body.length - 1 : found
      const clauseBody = body.slice(openIdx + 1, closeIdx)
      const clauseNodes = extractNodes(
        clauseBody,
        contextNames,
        helpers,
        visited,
        source,
        baseLineOffset + lineIndexAt(openIdx),
        alias,
        scopes,
        jump,
      )
      const lastStatement = bodyCode
        .slice(openIdx + 1, closeIdx)
        .split('\n')
        .map((statementLine) => statementLine.trim())
        .filter((statementLine) => statementLine !== '')
        .pop() ?? ''
      const clauseJump = jump && /^continue\s*;?$/.test(lastStatement)
        ? 'continue'
        : jump?.breaks && /^break\s*;?$/.test(lastStatement) ? 'break' : undefined
      clauses.push({
        kind,
        condition,
        nodes: clauseNodes,
        returns: /^return\b/.test(lastStatement) || clauseJump !== undefined,
        line: baseLineOffset + lineIndexAt(clauseHeader),
        ...(clauseJump && jump ? { loopJump: { kind: clauseJump, scope: jump.scope } } : {}),
      })
      if (kind === 'else') break

      let cursor = closeIdx + 1
      while (cursor < bodyMask.length && /\s/.test(bodyMask[cursor])) cursor++
      if (!/^else(?![\w])/.test(bodyMask.slice(cursor, cursor + 5))) break
      clauseHeader = cursor
      cursor += 4
      while (cursor < bodyMask.length && /\s/.test(bodyMask[cursor])) cursor++

      if (/^if(?![\w])/.test(bodyMask.slice(cursor, cursor + 3))) {
        const conditionStart = cursor + 2
        let nesting = 0
        let blockOpen = -1
        for (let k = conditionStart; k < bodyMask.length; k++) {
          const ch = bodyMask[k]
          if (ch === '(' || ch === '[') nesting++
          else if (ch === ')' || ch === ']') nesting--
          else if (ch === '{' && nesting <= 0) {
            blockOpen = k
            break
          }
        }
        if (blockOpen === -1) break
        const header = bodyCode.slice(conditionStart, blockOpen)
        const afterInitializer = bodyMask.slice(conditionStart, blockOpen).lastIndexOf(';')
        condition = (afterInitializer === -1 ? header : header.slice(afterInitializer + 1)).trim()
        kind = 'elif'
        openIdx = blockOpen
      } else if (bodyMask[cursor] === '{') {
        condition = undefined
        kind = 'else'
        openIdx = cursor
      } else {
        break
      }
    }

    return { clauses, endLineIdx: lineIndexAt(closeIdx) }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const maskLine = maskLines[i]
    const trimmed = line.trim()
    const maskTrimmed = maskLine.trim()
    const absLine = baseLineOffset + i
    const indent = line.length - line.trimStart().length

    if (trimmed === '' || maskTrimmed === '') continue

    // if <condition> { ... } [else if ... { ... }] [else { ... }] → condition nodes
    const ifHead = maskTrimmed.match(/^if\s+/)
    const braceInLine = maskTrimmed.indexOf('{')
    if (ifHead && braceInLine > 0) {
      const maskCondition = maskTrimmed.slice(ifHead[0].length, braceInLine)
      // Go's initializer form (`if x, err := f(); err != nil {`) is error handling around a call
      // when the initializer makes a durable call (the call is read below, with its own function
      // literal). Without one, the condition is the part after the semicolon.
      const hasInitializer = maskCondition.includes(':=') || maskCondition.includes(';')
      const callsHelper = hasInitializer && [...helpers.keys()].some((name) => new RegExp(`\\b${name}\\s*\\(`).test(maskTrimmed))
      if (!hasInitializer || (!findCallOnLine(maskTrimmed, alias) && !callsHelper)) {
        const header = trimmed.slice(ifHead[0].length, braceInLine)
        const afterInitializer = maskCondition.lastIndexOf(';')
        const condition = (afterInitializer === -1 ? header : header.slice(afterInitializer + 1)).trim()
        const braceIdx = lineStarts[i] + indent + braceInLine
        const chain = readIfChain(lineStarts[i] + indent, braceIdx, condition)
        nodes.push(...emitGoClauseChain(chain.clauses))
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = Math.max(i, chain.endLineIdx)
        continue
      }
    }

    // switch [init;] [tag] { case ...: ... default: ... } → one condition per case, like an if chain
    if (/^switch(?=[\s{])/.test(maskTrimmed) && maskTrimmed.endsWith('{')) {
      const header = trimmed.slice(6, trimmed.length - 1).trim()
      const maskHeader = maskTrimmed.slice(6, maskTrimmed.length - 1)
      const afterInit = maskHeader.lastIndexOf(';')
      const tag = (afterInit === -1 ? header : header.slice(afterInit + 1)).trim()
      const typeSwitch = /^(?:\w+\s*:=\s*)?.*\.\(type\)$/.test(tag)
      const braceIdx = lineStarts[i] + indent + maskTrimmed.length - 1
      const close = matchingClose(bodyMask, braceIdx)
      const endLineIdx = close === -1 ? lines.length - 1 : lineIndexAt(close)
      const headers: { index: number; text: string; rest: string; isDefault: boolean }[] = []
      let depth = 0
      for (let k = i + 1; k < endLineIdx; k++) {
        const maskK = maskLines[k].trim()
        const caseHead = depth === 0 ? maskK.match(/^case\b(.*?):(?!=)\s*(.*)$/) : null
        const defaultHead = depth === 0 ? maskK.match(/^default\s*:\s*(.*)$/) : null
        if (caseHead) {
          const start = lines[k].indexOf('case') + 4
          const colon = start + caseHead[1].length
          headers.push({ index: k, text: lines[k].slice(start, colon).trim(), rest: caseHead[2], isDefault: false })
        } else if (defaultHead) {
          headers.push({ index: k, text: '', rest: defaultHead[1], isDefault: true })
        }
        for (const ch of maskLines[k]) {
          if (ch === '{') depth++
          else if (ch === '}') depth--
        }
      }
      const caseClauses: GoClause[] = headers.map((head, h) => {
        const bodyFrom = lineStarts[head.index] + (head.rest === '' ? lines[head.index].length + 1 : lines[head.index].indexOf(head.rest, lines[head.index].indexOf(':')))
        const bodyTo = h + 1 < headers.length ? lineStarts[headers[h + 1].index] : (close === -1 ? body.length : lineStarts[endLineIdx])
        const caseBody = body.slice(bodyFrom, Math.max(bodyFrom, bodyTo))
        const nodesInCase = extractNodes(
          caseBody,
          contextNames,
          helpers,
          visited,
          source,
          baseLineOffset + lineIndexAt(bodyFrom),
          alias,
          scopes,
          // A bare `break` in a case leaves the switch. A `continue` still belongs to the loop.
          jump ? { scope: jump.scope, breaks: false } : undefined,
        )
        const lastStatement = blankComments(caseBody).split('\n').map((statementLine) => statementLine.trim()).filter((statementLine) => statementLine !== '').pop() ?? ''
        const caseJump = jump && /^continue\s*;?$/.test(lastStatement) ? 'continue' : undefined
        const values = head.text.split(',').map((value) => value.trim()).filter((value) => value !== '')
        const condition = head.isDefault
          ? undefined
          : typeSwitch
            ? `${tag.replace(/^\w+\s*:=\s*/, '').replace(/\.\(type\)$/, '')} is ${values.join(' or ')}`
            : tag === ''
              ? values.join(' || ')
              : values.map((value) => `${tag} == ${value}`).join(' || ')
        return {
          kind: (head.isDefault ? 'else' : 'if') as GoClause['kind'],
          condition,
          nodes: nodesInCase,
          returns: /^return\b/.test(lastStatement) || caseJump !== undefined,
          line: baseLineOffset + head.index,
          ...(caseJump && jump ? { loopJump: { kind: caseJump as 'continue', scope: jump.scope } } : {}),
        }
      })
      // A default can stand anywhere in a switch, but an else ends a chain.
      caseClauses.sort((a, b) => Number(a.kind === 'else') - Number(b.kind === 'else'))
      caseClauses.forEach((clause, index) => {
        if (clause.kind === 'if' && index > 0) clause.kind = 'elif'
      })
      nodes.push(...emitGoClauseChain(caseClauses))
      i = Math.max(i, endLineIdx)
      continue
    }

    // for ... { ... } → loop node followed by the loop body. The block opens at
    // the trailing brace, since range headers can contain composite literals.
    if (/^for(?=[\s{])/.test(maskTrimmed) && maskTrimmed.endsWith('{')) {
      const header = trimmed.slice(3, trimmed.length - 1).trim()
      const braceIdx = lineStarts[i] + indent + maskTrimmed.length - 1
      const loopBody = extractBlock(body, bodyMask, braceIdx)
      const loopScope: LoopScope = {}
      const bodyNodes = extractNodes(loopBody, contextNames, helpers, visited, source, absLine, alias, scopes, { scope: loopScope, breaks: true })

      if (bodyNodes.length > 0) {
        const iterations = goLoopIterations(header)
        const loopNode: WorkflowNode = {
          id: nextId('loop'),
          kind: 'loop',
          label: loopLabel(header, iterations),
          loopHeader: header,
          bodyCount: bodyNodes.length,
          iterations,
          sourceLine: absLine,
        }
        loopScope.loop = loopNode
        nodes.push(loopNode)
        nodes.push(...bodyNodes)
        // Land on the closing brace line; the for loop's i++ moves past it.
        i += loopBody.split('\n').length - 1
        continue
      }
    }

    // Declarations that only define a branch for a later Parallel, ParallelMixed
    // or Map call: they are resolved there, so their steps are not top-level flow.
    const typedBranch = new RegExp(`\\b${alias}\\.NewTypedBranch\\b`).exec(maskTrimmed)
    const call = findCallOnLine(maskTrimmed, alias)
    if (typedBranch && (!call || typedBranch.index < call.index)) {
      const { endLine } = collectCallText(lines, maskLines, i, indent + typedBranch.index)
      i = Math.max(i, endLine)
      continue
    }

    const branchSlice = maskTrimmed.match(/^(?:var\s+)?\w+[^=({]*:?=\s*\[\][^{}()]*Branch[^{}()]*\{/)
    if (branchSlice) {
      const braceIdx = lineStarts[i] + indent + branchSlice[0].length - 1
      const close = matchingClose(bodyMask, braceIdx)
      if (close !== -1) {
        i = Math.max(i, lineIndexAt(close))
        continue
      }
    }

    if (closureSpans.has(i)) {
      i = Math.max(i, closureSpans.get(i) as number)
      continue
    }

    const closureVar = maskTrimmed.match(/^((?:var\s+)?(\w+)\s*:?=\s*)func\s*\(/)
    if (closureVar && isUsedAsFunctionValue(source, closureVar[2])) {
      const funcKeyword = lineStarts[i] + indent + closureVar[1].length
      const braceIdx = findSignatureBrace(bodyMask, funcKeyword + 4)
      const close = braceIdx === -1 ? -1 : matchingClose(bodyMask, braceIdx)
      if (close !== -1) {
        i = Math.max(i, lineIndexAt(close))
        continue
      }
    }

    // A function literal that is not a durable context function (a retry strategy's ShouldRetry, a
    // wait strategy, a `defer func() {}()`) and makes no durable calls. Its `if` statements decide
    // what the function returns, not the workflow's path.
    if (!call) {
      const literal = maskTrimmed.match(/\bfunc\s*\(([^)]*)\)[^{]*\{$/)
      if (literal && !literal[1].includes(`${alias}.Context`)) {
        const literalOpen = lineStarts[i] + indent + maskTrimmed.length - 1
        const literalClose = matchingClose(bodyMask, literalOpen)
        const literalBody = literalClose === -1 ? '' : body.slice(literalOpen, literalClose)
        if (literalClose !== -1 && !new RegExp(`\\b${alias}\\.(?:${METHOD_NAMES.join('|')})\\b`).test(literalBody)) {
          i = Math.max(i, lineIndexAt(literalClose))
          continue
        }
      }
    }

    // Durable primitive calls
    if (call) {
      const info = PRIMITIVES[call.method]
      const { text: callText, endLine } = collectCallText(lines, maskLines, i, indent + call.index)
      const openRel = call.openParen - call.index
      const argParts = callArgumentParts(callText, openRel)
      const args = argParts.map((part) => part.text)
      const config = extractGoConfig(callText, alias)

      const node: WorkflowNode = {
        id: nextId(info.idPrefix),
        kind: info.kind,
        label: labelFromArg(args[1], source) ?? defaultLabel(call.method),
        sourceLine: absLine,
      }

      if (info.kind === 'invoke') {
        node.target = unquote(args[2])
        if (config.tenantId) node.tenantId = config.tenantId
      }

      if (info.kind === 'wait' && args[2]) {
        node.timeout = args[2]
      }

      if (info.kind === 'waitForCallback' || info.kind === 'createCallback') {
        if (config.timeout) node.timeout = config.timeout
      }

      if (info.kind === 'parallel') {
        node.branches = extractBranches(callText, openRel, absLine, helpers, source, alias)
        if (config.nestingType) node.nestingType = config.nestingType
        if (config.completionConfig) node.completionConfig = config.completionConfig
        if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
      }

      if (info.kind === 'map') {
        node.branches = extractMapBranch(callText, openRel, absLine, helpers, source, alias)
        if (config.nestingType) node.nestingType = config.nestingType
        if (config.completionConfig) node.completionConfig = config.completionConfig
        if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
      }

      if (info.kind === 'runInChildContext') {
        if (config.nestingType) node.nestingType = config.nestingType
        if (config.subType) node.subType = config.subType
        node.children = extractNestedFunctionNodes(argParts[2], callText, absLine, helpers, source, alias)
      }

      if (info.kind === 'step') {
        if (config.stepSemantics) node.stepSemantics = config.stepSemantics
        // Options passed as a slice (`opts...`) are not read, so a handler default must not fill them in.
        const spread = /\.\.\.\s*\)/.test(callText)
        if (config.semanticsExplicit || spread) node.semanticsExplicit = true
        if (spread) node.retryExplicit = true
        if (config.retryStrategy) node.retryStrategy = config.retryStrategy
        if (config.pauses) node.pauses = true
        if (config.subType) node.subType = config.subType
      }

      if (info.kind === 'createCallback' || info.kind === 'waitForCallback') {
        if (config.subType) node.subType = config.subType
        if (info.kind === 'waitForCallback' && config.pauses) node.pauses = true
      }

      if (info.kind === 'withRetry') {
        const strategyExpr = args[3]?.trim()
        if (strategyExpr) {
          const named = strategyExpr.match(new RegExp(`(?:${alias}\\.)?(\\w+)`))
          node.retryStrategy = named?.[1]
        }
        node.children = extractNestedFunctionNodes(argParts[2], callText, absLine, helpers, source, alias)
      }

      if (COMBINATOR_METHODS.has(call.method)) {
        const branches = resolveCombinatorBranches(
          argParts[2], callText, absLine, nodes, futureVars, contextNames, helpers, visited, source, alias, outer,
        )
        if (branches.length > 0) node.branches = branches
      }

      if (call.method === 'Select') {
        const branches = extractBranches(callText, openRel, absLine, helpers, source, alias)
        if (branches.length > 0) node.branches = branches
      }

      nodes.push(node)

      if (FUTURE_METHODS.has(call.method)) {
        const assigned = maskTrimmed.slice(0, call.index).match(/^(?:var\s+)?(\w+)(?:\s+[^=]+?)?\s*:?=\s*$/)
        if (assigned) {
          futureVars.set(assigned[1], node)
          futureStarts.push({
            name: assigned[1],
            node,
            offset: lineStarts[i] + indent + call.index,
            end: endLine + 1 < lineStarts.length ? lineStarts[endLine + 1] : body.length,
          })
        }
      }

      // Skip lines consumed by this (possibly multi-line) call.
      i = Math.max(i, endLine)
      continue
    }

    // Helper function following: inline calls to same-file functions that
    // accept a durable Context and contain durable operations.
    for (const [funcName, helper] of helpers) {
      if (visited.has(funcName)) continue
      if (!new RegExp(`\\b${funcName}\\s*\\(`).test(maskLine)) continue

      visited.add(funcName)
      const inlined = extractNodes(
        helper.body,
        contextNames,
        helpers,
        visited,
        source,
        helper.offset,
        alias,
      )
      nodes.push(...inlined)
      visited.delete(funcName)
      break
    }
  }

  groupStartedTogether(nodes, futureStarts, bodyMask)
  return nodes
}

/** A future assigned to a variable: `offset` is where its call starts in the block, `end` where its statement ends. */
interface FutureStart {
  name: string
  node: WorkflowNode
  offset: number
  end: number
}

/**
 * DV-3: operations started one after another and awaited only afterwards run at the same time,
 * so they are drawn like a combinator's branches. A start counts when `f.Result(...)` is the first
 * use of its variable and sits in this block, not in a branch, a loop or a function literal.
 * Two or more starts before the first await of any of them make a group, which takes the place
 * of the first start. Operations between the starts and the awaits stay in the sequence after it.
 */
function groupStartedTogether(nodes: WorkflowNode[], starts: FutureStart[], mask: string): void {
  if (starts.length < 2) return
  const depth = new Int32Array(mask.length + 1)
  for (let i = 0; i < mask.length; i++) {
    depth[i + 1] = depth[i] + (mask[i] === '{' ? 1 : mask[i] === '}' ? -1 : 0)
  }

  const eligible: Array<{ start: FutureStart; awaitAt: number }> = []
  for (const start of starts) {
    // A combinator already took it, or it sits in another block's sequence.
    if (!nodes.includes(start.node)) continue
    const reassigned = starts.find((other) => other.name === start.name && other.offset > start.offset)
    const limit = reassigned ? reassigned.offset : mask.length
    const use = new RegExp(`(?<![\\w.])${start.name}\\b(\\.Result\\s*\\()?`, 'g')
    use.lastIndex = start.end
    const first = use.exec(mask)
    // The first use must be the await, at the top of this block.
    if (!first || first.index >= limit || !first[1] || depth[first.index] !== 0) continue
    eligible.push({ start, awaitAt: first.index })
  }
  eligible.sort((a, b) => a.start.offset - b.start.offset)

  for (let from = 0; from < eligible.length; ) {
    const group = [eligible[from]]
    let firstAwait = eligible[from].awaitAt
    for (let next = from + 1; next < eligible.length && eligible[next].start.offset < firstAwait && !controlBetween(nodes, group[group.length - 1].start.node, eligible[next].start.node); next++) {
      group.push(eligible[next])
      firstAwait = Math.min(firstAwait, eligible[next].awaitAt)
    }
    from += group.length
    if (group.length < 2) continue

    const members = group.map((entry) => entry.start.node)
    const at = nodes.indexOf(members[0])
    const together: WorkflowNode = {
      id: nextId('all'),
      kind: 'promiseAll',
      label: 'started together',
      noOperation: true,
      startedTogether: true,
      sourceLine: members[0].sourceLine,
      branches: members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] })),
    }
    for (const member of members) nodes.splice(nodes.indexOf(member), 1)
    nodes.splice(at, 0, together)
  }
}

/** Strip surrounding quotes from an argument expression. */
function unquote(arg: string | undefined): string | undefined {
  if (!arg) return undefined
  const match = arg.match(/^"((?:[^"\\]|\\.)*)"$/) ?? arg.match(/^`([^`]*)`$/)
  return match ? match[1] : arg.trim() || undefined
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class GoParser implements Parser {
  extensions = ['.go']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    const source = readFileSync(filePath, 'utf-8')
    const fileName = basename(filePath, '.go')
    const name = options?.name ?? fileName

    const alias = findPackageAlias(source)
    const handler = extractHandlerBody(source, alias)
    if (!handler) {
      throw new Error(`No ${alias}.Start() entry point found in ${filePath}`)
    }

    const contextNames = findContextParams(source, alias)
    const helpers = findHelperFunctions(source, alias, handler.name)
    const workflowNodes = extractNodes(
      handler.body,
      contextNames,
      helpers,
      new Set(),
      source,
      handler.offset,
      alias,
    )

    const startNode: WorkflowNode = {
      id: 'node_start',
      kind: 'start',
      label: 'Start',
      sourceLine: handler.offset,
    }
    const endNode: WorkflowNode = {
      id: 'node_end',
      kind: 'end',
      label: 'End',
      sourceLine: finalReturnLine(handler.body, handler.offset),
    }
    applyHandlerDefaults(workflowNodes, extractHandlerDefaults(source, alias))
    const allNodes = [startNode, ...workflowNodes, endNode]
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)

    return { name, nodes: allNodes, edges }
  }
}

/** Find durable Context parameter names from `<name> durable.Context` signatures. */
function findContextParams(source: string, alias: string): string[] {
  const names = new Set<string>()
  const pattern = new RegExp(`(\\w+)\\s+(?:\\w+\\.)?${alias}\\.Context\\b`, 'g')
  let match
  while ((match = pattern.exec(source)) !== null) {
    names.add(match[1])
  }
  if (names.size === 0) {
    names.add('ctx')
    names.add('context')
  }
  return [...names]
}
