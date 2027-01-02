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
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, markRangeEnd, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { lastContentLine } from '../source-lines.js'
import { applyFlowPatches, markLoopJump } from './flow-patches.js'
import { basename } from 'node:path'

let nodeCounter = 0
function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}
function resetIds(): void {
  nodeCounter = 0
  appendedFutures.clear()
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

/**
 * Index of the `{` that opens the block of an `if` whose condition starts at `from`: the first brace
 * outside parentheses and brackets. A function literal in the condition has a body of its own, which
 * is skipped. The header can span lines. Returns -1 when there is none.
 */
function findIfBlockOpen(mask: string, from: number): number {
  let depth = 0
  for (let i = from; i < mask.length; i++) {
    const ch = mask[i]
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && ch === 'f' && /^func\b/.test(mask.slice(i, i + 5)) && !/[\w.]/.test(mask[i - 1] ?? ' ')) {
      const open = findSignatureBrace(mask, i + 4)
      const close = open === -1 ? -1 : matchingClose(mask, open)
      if (close === -1) return -1
      i = close
    } else if (ch === '{' && depth <= 0) return i
    else if (ch === '}' && depth <= 0) return -1
  }
  return -1
}

/** Index of the last `;` outside parentheses, brackets and braces in a header, or -1. */
function lastTopLevelSemicolon(maskHeader: string): number {
  let depth = 0
  let last = -1
  for (let i = 0; i < maskHeader.length; i++) {
    const ch = maskHeader[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ';' && depth === 0) last = i
  }
  return last
}

/**
 * The condition under which a call runs, when it is an operand of `&&` or `||` that follows another
 * operand (DV-53): `ok && must(durable.Step(...))` runs the step only when `ok` is true, and `a || step`
 * only when `a` is false. `mask` and `code` are the text before the call, with and without strings.
 *
 * The condition is read level by level, from the outermost group of brackets to the one the call is
 * in, as in the other parsers. At each level `&&` binds tighter than `||`: the call runs when every
 * earlier `||` term of its level is false and every earlier `&&` operand of its own term is true.
 * `a && b || X` gives `not (a && b)`, `a || b && X` gives `not (a) && b`, and `a && (b || X)` gives
 * `a && not (b)`. A group that closed before the call adds nothing, and a comma or `;` starts a new
 * operand list (`f(a && b, X)` gives no condition).
 */
function conditionalLead(mask: string, code: string, statement: boolean): string | undefined {
  let from = 0
  if (statement) {
    const lead = /^(?:return\s+|(?:var\s+)?[\w\s,.*]+?\s*:?=(?!=)\s*)/.exec(mask)
    if (lead) from = lead[0].length
  }
  // One entry per group of brackets still open at the call: where its operand list starts, and its operators.
  const levels: Array<{ start: number; ops: Array<{ at: number; op: '&&' | '||' }> }> = [{ start: from, ops: [] }]
  for (let i = from; i < mask.length; i++) {
    const ch = mask[i]
    const level = levels[levels.length - 1]
    if (ch === '(' || ch === '[' || ch === '{') {
      levels.push({ start: i + 1, ops: [] })
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (levels.length > 1) levels.pop()
    } else if (ch === ',' || ch === ';') {
      level.start = i + 1
      level.ops = []
    } else if ((ch === '&' || ch === '|') && mask[i + 1] === ch) {
      level.ops.push({ at: i, op: (ch + ch) as '&&' | '||' })
      i++
    }
  }
  const text = (a: number, b: number): string => code.slice(a, b).replace(/\s+/g, ' ').trim()
  const parts: string[] = []
  for (const level of levels) {
    if (level.ops.length === 0) continue
    // The operands before the call, and the operator that follows each.
    const operands: Array<{ text: string; next: '&&' | '||' }> = []
    let cursor = level.start
    for (const { at, op } of level.ops) {
      operands.push({ text: text(cursor, at), next: op })
      cursor = at + 2
    }
    // Split at `||`: every term before the call's own must be false.
    let term: string[] = []
    for (const operand of operands) {
      term.push(operand.text)
      if (operand.next === '||') {
        parts.push(`not (${term.join(' && ')})`)
        term = []
      }
    }
    parts.push(...term)
  }
  return parts.length > 0 ? parts.join(' && ') : undefined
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

/**
 * Whether a retry strategy can pause the execution (DV-61): a `RetryConfig` with a `PauseEvery`, or a
 * decision written with `Pause: true`. A name is read from the code that defines it in the file: a
 * variable assigned a strategy, or a function that returns a decision.
 */
function strategyPauses(text: string, source: string, seen = new Set<string>()): boolean {
  if (/\bPauseEvery\s*:\s*(?!0\b)[\w(]/.test(text) || /\bPause\s*:\s*(?!false\b)[\w(!]/.test(text)) return true
  const ident = text.trim().match(/^(?:\w+\.)*([A-Za-z_]\w*)$/)?.[1]
  if (!ident || seen.has(ident)) return false
  seen.add(ident)
  const { mask, code } = sourceViews(source)
  const assigned = new RegExp(`\\b${ident}\\s*:?=\\s*(?=\\S)`).exec(mask)
  const declared = new RegExp(`\\bfunc\\s+(?:\\([^)]*\\)\\s*)?${ident}\\s*(?:\\[[^\\]]*\\])?\\s*\\(`).exec(mask)
  let definition: string | undefined
  if (declared) {
    const open = findSignatureBrace(mask, declared.index + declared[0].length)
    const close = open === -1 ? -1 : matchingClose(mask, open)
    if (close !== -1) definition = code.slice(open, close + 1)
  } else if (assigned) {
    const from = assigned.index + assigned[0].length
    const open = mask.slice(from).search(/[({]/)
    const close = open === -1 ? -1 : matchingClose(mask, from + open)
    definition = code.slice(from, close === -1 ? mask.indexOf('\n', from) : close + 1)
    // `strategy := other`: follow the name.
    const alias = definition.match(/^(?:\w+\.)*([A-Za-z_]\w*)$/)?.[1]
    if (alias) return strategyPauses(alias, source, seen)
  }
  return definition !== undefined && strategyPauses(definition, source, seen)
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
function extractHandlerDefaults(source: string, alias: string): { stepSemantics?: string; retryStrategy?: string; pauses?: boolean } {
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

  const defaults: { stepSemantics?: string; retryStrategy?: string; pauses?: boolean } = {}
  const semantics = callArgumentText(text, 'WithDefaultStepSemantics')?.match(/^(?:\w+\.)?(\w+)/)
  if (semantics) defaults.stepSemantics = semantics[1]
  const retry = callArgumentText(text, 'WithDefaultRetryStrategy')
  if (retry) {
    defaults.retryStrategy = retryStrategyLabel(retry, alias)
    // A default strategy that pauses makes the steps that use it pause (DV-61).
    if (strategyPauses(retry, source)) defaults.pauses = true
  }
  return defaults
}

/**
 * The 1-based line that declares the variable `name` that `line` sees (DV-58): the nearest earlier
 * `name := ...`, `var name ...` or `for name := ...` in a block that still encloses `line`, so a
 * name declared again in another block or function is a different variable. Without one (a parameter,
 * or a name declared elsewhere) it is the line of the function.
 */
function declarationLine(source: string, name: string, line: number): number {
  const lines = sourceViews(source).mask.split('\n')
  const declares = new RegExp(`^(?:(?:for|if|switch)\\s+)?(?:(?:\\w+\\s*,\\s*)*${name}\\b(?:\\s*,\\s*\\w+)*\\s*:=|var\\s+(?:\\w+\\s*,\\s*)*${name}\\b)`)
  const from = enclosingFunctionLine(source, line)
  let depth = 0
  let floor = 0
  for (let k = Math.min(line, lines.length) - 1; k >= from - 1; k--) {
    const text = lines[k]
    let after = depth
    // The braces of the line that holds the use do not count: the use sits inside the ones it opens.
    for (const ch of text) {
      if (ch === '}') after++
      else if (ch === '{') after--
    }
    if (k === line - 1) after = depth
    if (after < floor) floor = after
    if (after <= floor && declares.test(text.trim())) return k + 1
    depth = after
  }
  return from
}

/**
 * Find the `[]T{...}` literal assigned to `ident`, as an index into the source. With `line`, it is
 * the literal of the variable that line sees (DV-58); without one, the first in the file.
 */
function findSliceLiteral(source: string, ident: string, line?: number): number | undefined {
  const { mask } = sourceViews(source)
  const pattern = new RegExp(`\\b${ident}\\b[^=\\n{}]*:?=\\s*\\[\\]`, 'g')
  const wanted = line === undefined ? undefined : declarationLine(source, ident, line)
  for (let match = pattern.exec(mask); match !== null; match = pattern.exec(mask)) {
    const at = lineAtIndex(source, match.index)
    if (wanted === undefined) return match.index + match[0].length - 2
    if (at <= (line as number) && declarationLine(source, ident, at) === wanted) return match.index + match[0].length - 2
  }
  return undefined
}

/** The 1-based line of the top-level `func` that holds `line`, or 1. */
function enclosingFunctionLine(source: string, line: number): number {
  const lines = source.split('\n')
  for (let k = Math.min(line, lines.length) - 1; k >= 0; k--) {
    if (/^func\b/.test(lines[k])) return k + 1
  }
  return 1
}

/** Whether the block that holds `pos` is a `for` body (or inside one), up to the function it sits in. */
function insideLoopBody(mask: string, pos: number): boolean {
  let depth = 0
  for (let k = pos - 1; k >= 0; k--) {
    if (mask[k] === '}') depth++
    else if (mask[k] === '{') {
      if (depth > 0) {
        depth--
        continue
      }
      const lineStart = mask.lastIndexOf('\n', k) + 1
      const head = mask.slice(lineStart, k).trim()
      if (/^for\b/.test(head)) return true
      if (/^func\b/.test(head) || /\bfunc\s*\(/.test(head)) return false
    }
  }
  return false
}

/**
 * The elements `ident = append(ident, ...)` adds to a slice in the function that holds `line`, before
 * that line, as text of the comment-free source (DV-58). `inLoop` says the append sits in a loop body,
 * so it adds one element per iteration.
 */
function appendedElements(source: string, ident: string, line: number): Array<{ element: TextPart; inLoop: boolean }> {
  const { code, mask } = sourceViews(source)
  const found: Array<{ element: TextPart; inLoop: boolean }> = []
  const from = enclosingFunctionLine(source, line)
  const pattern = new RegExp(`\\b${ident}\\s*=\\s*append\\s*\\(\\s*${ident}\\s*,`, 'g')
  const wanted = declarationLine(source, ident, line)
  let match
  while ((match = pattern.exec(mask)) !== null) {
    const at = lineAtIndex(source, match.index)
    if (at < from || at > line) continue
    // A slice of the same name declared in another block or closure is another slice.
    if (declarationLine(source, ident, at) !== wanted) continue
    const open = match.index + match[0].indexOf('(', match[0].indexOf('append'))
    const close = matchingClose(mask, open)
    if (close === -1) continue
    const inLoop = insideLoopBody(mask, match.index)
    for (const element of splitTopLevelParts(code, mask, match.index + match[0].length, close)) {
      found.push({ element: { text: element.text.replace(/\.\.\.$/, ''), start: element.start }, inLoop })
    }
  }
  return found
}

/**
 * Take a node out of a flat node list and shrink the loops and conditions that held it. A loop or
 * condition left with nothing in it goes too. Returns whether the node was in the list.
 */
function removeFromFlat(list: WorkflowNode[], node: WorkflowNode): boolean {
  const at = list.indexOf(node)
  if (at < 0) return false
  const emptied: WorkflowNode[] = []
  for (let k = 0; k < at; k++) {
    const unit = list[k]
    if (unit.kind === 'loop') {
      const count = Math.max(unit.bodyCount ?? 1, 1)
      if (at <= k + count) {
        unit.bodyCount = count - 1
        if (unit.bodyCount === 0) emptied.push(unit)
      }
    } else if (unit.kind === 'condition' && !unit.thenExits) {
      const thenEnd = k + (unit.thenCount ?? 1)
      if (at <= thenEnd) {
        unit.thenCount = (unit.thenCount ?? 1) - 1
        if (unit.thenCount === 0 && !unit.thenSkip) emptied.push(unit)
      } else if (at <= thenEnd + (unit.thenSkip ?? 0)) {
        unit.thenSkip = (unit.thenSkip ?? 0) - 1
      }
    }
  }
  list.splice(at, 1)
  for (const unit of emptied) removeFromFlat(list, unit)
  return true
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
      const literalAt = findSliceLiteral(source, argument.text, callLine)
      if (literalAt !== undefined) {
        const views = sourceViews(source)
        addFromLiteral(views.code, views.mask, literalAt, lineOfSourceOffset)
      }
      // Branches added with `append`, one per iteration when the append sits in a loop (DV-58).
      const views = sourceViews(source)
      for (const { element, inLoop } of appendedElements(source, argument.text, callLine)) {
        const spec = readBranchElement(element, views.code, views.mask, lineOfSourceOffset, source)
        if (spec) branches.push({ ...buildBranch(spec, helpers, source, alias), dynamic: inLoop })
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
  return [{ name: nodes[0].label, dynamic: true, nodes }]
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

/** A `continue` or `break` of a loop, with how many loops out it goes (0 for the innermost, DV-52). */
interface GoJump {
  kind: 'continue' | 'break'
  /** Loops out for a jump of a loop; switches or selects out, beyond the innermost, when `leavesSwitch`. */
  depth: number
  /** A `break` that leaves a `switch` or `select` (the innermost, or the one a label names), not a loop (DV-55). */
  leavesSwitch?: boolean
}

/** One `if`, `else if` or `else` clause of a Go if chain. */
interface GoClause {
  kind: 'if' | 'elif' | 'else'
  condition?: string
  nodes: WorkflowNode[]
  returns: boolean
  /** Absolute source line of the clause header. */
  line: number
  /** The clause ends with a `continue` or `break` of a loop around it, or with the `return` of a `ForEach` callback. */
  loopJump?: GoJump
  /** The durable calls in an `else if` condition: drawn before that condition, on the path where the earlier conditions failed (DV-59). */
  pre?: WorkflowNode[]
}

/** A statement a `continue` or `break` can leave or repeat: a loop, the callback of a `ForEach` (a loop of its own), or a `switch` or `select`. */
interface JumpFrame {
  kind: 'loop' | 'callback' | 'switch'
  label?: string
}

/**
 * What a `continue`, `break` or `return` in a block refers to. `frames` are the statements around the
 * block, outermost first, within the function being read: code in a child context or a branch starts
 * with none. A bare `break` leaves the innermost frame, which may be a `switch` or `select`.
 */
interface JumpContext {
  frames: JumpFrame[]
}

/** How many loops lie inside the frame at `index`. */
function loopsAfter(frames: JumpFrame[], index: number): number {
  return frames.slice(index + 1).filter((frame) => frame.kind !== 'switch').length
}

/**
 * Read the `continue` or `break` a clause ends with, given its last statement. A bare `break` in a
 * `switch` or `select` leaves that statement, and so does `break Label` when the label names it. A label
 * that names a loop far out gives the jump the number of loops in between (`depth`, DV-52). In the
 * callback of a `ForEach` a `return` at any depth means the next item (DV-62): a `continue` of the
 * callback's loop.
 */
function jumpOf(lastStatement: string, jump: JumpContext | undefined): GoJump | undefined {
  if (!jump) return undefined
  if (/^return\b/.test(lastStatement)) {
    const callback = jump.frames.map((frame) => frame.kind).lastIndexOf('callback')
    return callback === -1 ? undefined : { kind: 'continue', depth: loopsAfter(jump.frames, callback) }
  }
  const match = /^(continue|break)(?:\s+([A-Za-z_]\w*))?\s*;?$/.exec(lastStatement)
  if (!match) return undefined
  const kind = match[1] as 'continue' | 'break'
  if (match[2]) {
    const at = jump.frames.map((frame) => frame.label).lastIndexOf(match[2])
    if (at === -1) return undefined
    if (jump.frames[at].kind === 'switch') {
      // `break Label` naming a `switch` or `select` leaves it, and every loop in between. The graph counts the
      // switches and selects the jump passes, so a loop between them needs no mark (DV-52, DV-55).
      if (kind !== 'break') return undefined
      return { kind, depth: jump.frames.slice(at + 1).filter((frame) => frame.kind === 'switch').length, leavesSwitch: true }
    }
    return { kind, depth: loopsAfter(jump.frames, at) }
  }
  if (kind === 'continue') return { kind, depth: 0 }
  // A bare `break` leaves the innermost loop, `switch` or `select`.
  const innermost = jump.frames[jump.frames.length - 1]
  if (innermost?.kind === 'switch') return { kind, depth: 0, leavesSwitch: true }
  return innermost?.kind === 'loop' ? { kind, depth: 0 } : undefined
}

/** The key of a slice in `appendedFutures`: its name and the line that declares it, so a name declared again elsewhere is another slice (DV-58). */
function appendedKey(source: string, name: string, line: number): string {
  return `${name}@${declarationLine(source, name, line)}`
}

/**
 * Futures added to a slice with `append`, by the slice and where it is declared, for the combinator that waits on the
 * slice (DV-58). `inLoop` says the future is started once per iteration, so it is drawn as a dynamic branch.
 */
const appendedFutures = new Map<string, Array<{ node: WorkflowNode; inLoop: boolean }>>()

/** A `switch` case that ends with `fallthrough`, and the first node of the case it runs on into (DV-55). */
let fallthroughs: Array<{ from: string; to: string }> = []

/**
 * Mark the region of a `switch` or `select` drawn as a chain as `breakable` when a `break` inside it leaves a
 * `switch` or `select` (DV-55): its first node, covering the rest of the nodes (`breakSpan`). A region that
 * starts at the same node as another one, a case body that is a switch on its own, goes in `outerBreakSpans`.
 */
function markBreakable(flat: WorkflowNode[]): void {
  if (flat.length === 0 || !flat.some((node) => node.breaksSwitch)) return
  const span = flat.length - 1
  const head = flat[0]
  if (!head.breakable) {
    head.breakable = true
    head.breakSpan = span
    return
  }
  head.outerBreakSpans = [...(head.outerBreakSpans ?? []), span].sort((a, b) => a - b)
}

/** The node fields `markRangeEnd` sets, so a way out a branch ended itself keeps its own mark. */
const END_FIELDS = ['exits', 'throws', 'loopJump', 'elseReturns', 'elseJump', 'doneExits', 'doneJump'] as const

/** Mark every node whose way out is a `break` as one that leaves a `switch` or `select` (DV-55), except the ways out it had before. */
function markSwitchBreaks(list: WorkflowNode[], before: Map<WorkflowNode, Record<string, unknown>>): void {
  for (const node of list) {
    const was = before.get(node) ?? {}
    if ((node.loopJump === 'break' && was.loopJump !== 'break') || (node.elseJump === 'break' && was.elseJump !== 'break') || (node.doneJump === 'break' && was.doneJump !== 'break')) {
      node.breaksSwitch = true
    }
  }
}

/**
 * Mark a branch as ending with `return`, `continue` or `break` (DV-48). A `continue` or `break` of an
 * outer loop carries how many loops out it goes (`jumpDepth`, DV-52). A way out the branch ended
 * itself keeps its own mark.
 */
function markBranchEnd(list: WorkflowNode[], jump: GoJump | undefined): void {
  const before = new Map<WorkflowNode, Record<string, unknown>>()
  for (const node of list) before.set(node, Object.fromEntries([...END_FIELDS, 'jumpDepth'].map((field) => [field, (node as unknown as Record<string, unknown>)[field]])))
  markRangeEnd(list, jump?.kind ?? 'exit', false, jump?.depth ?? 0)
  const changed = new Map(before)
  for (const node of list) {
    const was = before.get(node) as Record<string, unknown>
    const fields = node as unknown as Record<string, unknown>
    let kept = false
    for (const field of END_FIELDS) {
      if (was[field] !== undefined && fields[field] !== was[field]) {
        fields[field] = was[field]
        kept = true
      }
    }
    // The depth belongs to the jump it was set for.
    if (kept && node.jumpDepth !== was.jumpDepth) {
      if (was.jumpDepth === undefined) delete node.jumpDepth
      else node.jumpDepth = was.jumpDepth as number
    }
  }
  if (jump?.leavesSwitch) markSwitchBreaks(list, changed)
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
  const segments: { pre: WorkflowNode[]; cond?: WorkflowNode; nodes: WorkflowNode[]; returns: boolean; loopJump?: GoJump; line?: number; condition?: string }[] = []
  let elseEnd: 'exit' | GoJump | undefined

  for (const clause of chain) {
    // A `continue` or `break` with no durable calls before it is a guard of the loop.
    if (isGuard(clause)) {
      const label = clause.condition ?? ''
      segments.push({
        pre: clause.pre ?? [],
        cond: { id: nextId('cond'), kind: 'condition', label, condition: label, thenExits: true, sourceLine: clause.line },
        nodes: [],
        returns: true,
        loopJump: clause.loopJump,
      })
      continue
    }
    if (clause.nodes.length === 0) {
      // The calls in the condition of an `else if` with no durable body still run on that path.
      if (clause.pre && clause.pre.length > 0) segments.push({ pre: clause.pre, nodes: [], returns: false, line: clause.line, condition: clause.condition })
      // An else without durable calls that ends the run sends the "no" path to End.
      if (clause.kind === 'else' && clause.returns) elseEnd = clause.loopJump ?? 'exit'
      continue
    }
    if (clause.kind === 'else' && hasCondition) {
      segments.push({ pre: [], nodes: clause.nodes, returns: clause.returns, loopJump: clause.loopJump })
      continue
    }
    const label = clause.kind === 'else'
      ? `not (${guarded.map((guard) => guard.condition).join(' or ')})`
      : clause.condition ?? ''
    segments.push({
      pre: clause.pre ?? [],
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

  // An `else` that only returns, after an `else if` whose condition has a durable call and no durable body: that
  // condition decides between going on and the end, so it is a guard on its own (DV-59).
  const lastSegment = segments[segments.length - 1]
  if (elseEnd && lastSegment && !lastSegment.cond && lastSegment.nodes.length === 0) {
    const label = `not (${lastSegment.condition ?? ''})`
    lastSegment.cond = { id: nextId('cond'), kind: 'condition', label, condition: label, thenExits: true, sourceLine: lastSegment.line }
    lastSegment.returns = true
    lastSegment.loopJump = elseEnd === 'exit' ? undefined : elseEnd
    elseEnd = undefined
  }

  const out: WorkflowNode[] = []
  segments.forEach((segment, index) => {
    if (segment.cond && !segment.returns) {
      const skip = segments
        .slice(index + 1)
        .reduce((sum, later) => sum + later.pre.length + (later.cond ? 1 : 0) + later.nodes.length, 0)
      if (skip > 0) segment.cond.thenSkip = skip
    }
    out.push(...segment.pre)
    if (segment.cond) out.push(segment.cond)
    out.push(...segment.nodes)
    if (segment.nodes.length > 0) {
      // A branch that ends with return, continue or break: every way out of its last unit ends there (DV-48).
      if (segment.returns) markBranchEnd(segment.nodes, segment.loopJump)
    } else if (segment.cond && segment.loopJump) {
      // A guard that continues or breaks.
      markLoopJump(segment.cond, segment.loopJump.kind)
      if (segment.loopJump.depth > 0) segment.cond.jumpDepth = segment.loopJump.depth
      if (segment.loopJump.leavesSwitch) segment.cond.breaksSwitch = true
    }
  })
  if (elseEnd) {
    const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
    if (lastCond) {
      if (elseEnd === 'exit') {
        lastCond.elseReturns = true
      } else {
        // An else that only continues or breaks sends "no" to the loop, not to End (DV-54).
        lastCond.elseJump = elseEnd.kind
        if (elseEnd.depth > 0) lastCond.jumpDepth = elseEnd.depth
        if (elseEnd.leavesSwitch) lastCond.breaksSwitch = true
      }
    }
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
  let literalStart: number | undefined
  let lineOfOffset = (offset: number) => callLine + newlinesBefore(callText, offset)
  let inPlace = true
  const appended = new Set<WorkflowNode>()
  let registered: Array<{ node: WorkflowNode; inLoop: boolean }> = []
  if (sliceArg.text.startsWith('[]')) {
    literalStart = sliceArg.start
  } else if (/^[A-Za-z_]\w*$/.test(sliceArg.text)) {
    literalStart = findSliceLiteral(source, sliceArg.text, callLine)
    const views = sourceViews(source)
    text = views.code
    mask = views.mask
    lineOfOffset = (offset) => lineAtIndex(source, offset)
    inPlace = false
    // Futures added to the slice with `append`, one per iteration when the append sits in a loop (DV-58).
    registered = (appendedFutures.get(appendedKey(source, sliceArg.text, callLine)) ?? [])
      .filter((entry) => [nodes, ...outer.map((scope) => scope.nodes)].some((list) => list.includes(entry.node)))
    if (literalStart === undefined && registered.length === 0) return []
  } else {
    return []
  }

  const open = literalStart === undefined ? -1 : mask.indexOf('{', literalStart)
  if (open === -1 && registered.length === 0) return []
  const close = open === -1 ? -1 : matchingClose(mask, open)
  const elements = open === -1 ? [] : splitTopLevelParts(text, mask, open + 1, close === -1 ? text.length : close)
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

  for (const entry of registered) {
    take(entry.node)
    if (entry.inLoop) appended.add(entry.node)
  }

  for (const member of members) {
    if (removeFromFlat(nodes, member)) continue
    for (const scope of outer) if (removeFromFlat(scope.nodes, member)) break
  }
  return members.map((member) => ({ name: member.label, dynamic: appended.has(member), nodes: [member] }))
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
   * Read the durable calls in the condition of an `if` that runs from `from` to `to` in the body
   * (DV-53). A call that is the operand of `&&` or `||` after another operand runs only sometimes, so
   * it follows a condition of its own. The label is the condition text with each durable call
   * written as its method and name.
   */
  const readConditionCalls = (from: number, to: number): { nodes: WorkflowNode[]; label: string } => {
    const maskText = bodyMask.slice(from, to)
    const codeText = bodyCode.slice(from, to)
    const names = [...METHOD_NAMES.map((name) => `${alias}\\.${name}`), ...[...helpers.keys()].filter((name) => !visited.has(name))]
    const found: Array<{ start: number; end: number; method: string }> = []
    if (names.length > 0) {
      const pattern = new RegExp(`(?<![\\w.])(?:${names.join('|')})\\b`, 'g')
      let match
      while ((match = pattern.exec(maskText)) !== null) {
        const open = findCallOpen(maskText, match.index + match[0].length)
        const close = open === -1 ? -1 : matchingClose(maskText, open)
        if (close === -1) continue
        found.push({ start: match.index, end: close + 1, method: match[0].replace(`${alias}.`, '') })
        pattern.lastIndex = close + 1
      }
    }
    const nodesRead: WorkflowNode[] = []
    let label = ''
    let cursor = 0
    for (const call of found) {
      label += codeText.slice(cursor, call.start)
      cursor = call.end
      const inner = extractNodes(
        codeText.slice(call.start, call.end),
        contextNames,
        helpers,
        visited,
        source,
        baseLineOffset + lineIndexAt(from + call.start),
        alias,
        scopes,
      )
      // A durable operation is written as its name, as the other parsers do; a helper call keeps its text.
      label += inner.length > 0 && inner[0].label && PRIMITIVES[call.method] ? inner[0].label : codeText.slice(call.start, call.end)
      if (inner.length === 0) continue
      const lead = conditionalLead(maskText.slice(0, call.start), codeText.slice(0, call.start), false)
      if (lead) {
        nodesRead.push({
          id: nextId('cond'),
          kind: 'condition',
          label: lead,
          condition: lead,
          thenCount: inner.length,
          sourceLine: inner[0].sourceLine,
        })
      }
      nodesRead.push(...inner)
    }
    label += codeText.slice(cursor)
    return { nodes: nodesRead, label: label.replace(/\s+/g, ' ').trim() }
  }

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
    let pre: WorkflowNode[] = []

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
      const clauseJump = jumpOf(lastStatement, jump)
      clauses.push({
        kind,
        condition,
        ...(pre.length > 0 ? { pre } : {}),
        nodes: clauseNodes,
        returns: /^return\b/.test(lastStatement) || clauseJump !== undefined,
        line: baseLineOffset + lineIndexAt(clauseHeader),
        ...(clauseJump ? { loopJump: clauseJump } : {}),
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
        const afterInitializer = bodyMask.slice(conditionStart, blockOpen).lastIndexOf(';')
        const read = readConditionCalls(conditionStart + afterInitializer + 1, blockOpen)
        condition = read.label
        pre = read.nodes
        kind = 'elif'
        openIdx = blockOpen
      } else if (bodyMask[cursor] === '{') {
        condition = undefined
        pre = []
        kind = 'else'
        openIdx = cursor
      } else {
        break
      }
    }

    return { clauses, endLineIdx: lineIndexAt(closeIdx) }
  }

  let pendingLabel: string | undefined
  // The last node that came before each line of the block, for placing the awaits of started operations (DV-50).
  const nodeBeforeLine: Array<WorkflowNode | null> = []
  for (let i = 0; i < lines.length; i++) {
    for (let k = nodeBeforeLine.length; k <= i; k++) nodeBeforeLine[k] = nodes[nodes.length - 1] ?? null
    const line = lines[i]
    const maskLine = maskLines[i]
    const trimmed = line.trim()
    const maskTrimmed = maskLine.trim()
    const absLine = baseLineOffset + i
    const indent = line.length - line.trimStart().length

    if (trimmed === '' || maskTrimmed === '') continue

    // `Outer:` on a line of its own labels the loop that follows (DV-52).
    const labelLine = /^([A-Za-z_]\w*)\s*:$/.exec(maskTrimmed)
    if (labelLine && labelLine[1] !== 'default') {
      pendingLabel = labelLine[1]
      continue
    }
    const loopLabelName = pendingLabel
    pendingLabel = undefined

    // if <condition> { ... } [else if ... { ... }] [else { ... }] → condition nodes
    const ifHead = maskTrimmed.match(/^if\s+/)
    if (ifHead) {
      const ifStart = lineStarts[i] + indent
      const braceIdx = findIfBlockOpen(bodyMask, ifStart + ifHead[0].length)
      if (braceIdx > 0) {
        const headerFrom = ifStart + ifHead[0].length
        const maskHeader = bodyMask.slice(headerFrom, braceIdx)
        const semicolon = lastTopLevelSemicolon(maskHeader)
        // Go's initializer form (`if x, err := f(); err != nil {`) is error handling around a call
        // when the initializer makes a durable call (the call is read below, with its own function
        // literal). Without one, the condition is the part after the semicolon.
        const hasInitializer = semicolon !== -1
        const callsHelper = hasInitializer && [...helpers.keys()].some((name) => new RegExp(`\\b${name}\\s*\\(`).test(maskHeader))
        if (!hasInitializer || (!findCallOnLine(maskHeader, alias) && !callsHelper)) {
          const conditionFrom = headerFrom + semicolon + 1
          const read = readConditionCalls(conditionFrom, braceIdx)
          nodes.push(...read.nodes)
          const chain = readIfChain(ifStart, braceIdx, read.label)
          nodes.push(...emitGoClauseChain(chain.clauses))
          // Land on the closing brace line; the for loop's i++ moves past it.
          i = Math.max(i, chain.endLineIdx)
          continue
        }
      }
    }

    // switch [init;] [tag] { case ...: ... default: ... } → one condition per case, like an if chain.
    // select { case <-ch: ... default: ... } reads the same way, with the communication as the condition (DV-55).
    const isSelect = /^select(?=[\s{])/.test(maskTrimmed)
    if ((isSelect || /^switch(?=[\s{])/.test(maskTrimmed)) && maskTrimmed.endsWith('{')) {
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
      // A labeled switch or select can be left with `break Label` (DV-52).
      const falls: boolean[] = []
      const caseClauses: GoClause[] = headers.map((head, h) => {
        // A `break` in a case leaves the switch, at any depth, and `break Label` can name it from a loop inside.
        const caseJump: JumpContext = {
          frames: [...(jump?.frames ?? []), { kind: 'switch', ...(loopLabelName ? { label: loopLabelName } : {}) }],
        }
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
          caseJump,
        )
        const lastStatement = blankComments(caseBody).split('\n').map((statementLine) => statementLine.trim()).filter((statementLine) => statementLine !== '').pop() ?? ''
        // The `break` that ends a case is where it ends anyway. `fallthrough` goes on into the next case.
        const ownEnd = jumpOf(lastStatement, caseJump)
        const endJump = ownEnd?.leavesSwitch && ownEnd.depth === 0 ? undefined : ownEnd
        falls[h] = /^fallthrough\s*;?$/.test(lastStatement)
        const values = head.text.split(',').map((value) => value.trim()).filter((value) => value !== '')
        const condition = head.isDefault
          ? undefined
          : isSelect
            ? head.text
            : typeSwitch
              ? `${tag.replace(/^\w+\s*:=\s*/, '').replace(/\.\(type\)$/, '')} is ${values.join(' or ')}`
              : tag === ''
                ? values.join(' || ')
                : values.map((value) => `${tag} == ${value}`).join(' || ')
        return {
          kind: (head.isDefault ? 'else' : 'if') as GoClause['kind'],
          condition,
          nodes: nodesInCase,
          returns: /^return\b/.test(lastStatement) || endJump !== undefined,
          line: baseLineOffset + head.index,
          ...(endJump ? { loopJump: endJump } : {}),
        }
      })
      // A default can stand anywhere in a switch, but an else ends a chain.
      // A case that ends with `fallthrough` goes to the first node of the next case in the source, skipping its condition.
      const sourceOrder = [...caseClauses]
      sourceOrder.forEach((clause, at) => {
        if (!falls[at]) return
        const last = clause.nodes[clause.nodes.length - 1]
        // A case with a condition, loop or try has more ways off its end: it stays at the switch's end.
        if (!last || last.branches || clause.nodes.some((node) => node.kind === 'condition' || node.kind === 'loop' || node.kind === 'try')) return
        let next = at + 1
        while (next < sourceOrder.length && sourceOrder[next].nodes.length === 0 && falls[next]) next++
        const target = sourceOrder[next]?.nodes[0]
        if (target) fallthroughs.push({ from: last.id, to: target.id })
      })
      caseClauses.sort((a, b) => Number(a.kind === 'else') - Number(b.kind === 'else'))
      caseClauses.forEach((clause, index) => {
        if (clause.kind === 'if' && index > 0) clause.kind = 'elif'
      })
      const chainNodes = emitGoClauseChain(caseClauses)
      markBreakable(chainNodes)
      nodes.push(...chainNodes)
      i = Math.max(i, endLineIdx)
      continue
    }

    // for ... { ... } → loop node followed by the loop body. The block opens at
    // the trailing brace, since range headers can contain composite literals. A loop written on
    // one line closes with the last brace of the line. A `ForEach(items, func(...) { ... })` call
    // is a loop over its items, and a `return` in its callback ends the iteration (DV-62).
    let loopStatement: { header: string; braceIdx: number; forEach: boolean } | undefined
    const lineEnd = lineStarts[i] + indent + maskTrimmed.length - 1
    if (/^for(?=[\s{])/.test(maskTrimmed)) {
      if (maskTrimmed.endsWith('{')) {
        loopStatement = { header: trimmed.slice(3, trimmed.length - 1).trim(), braceIdx: lineEnd, forEach: false }
      } else if (maskTrimmed.endsWith('}')) {
        let depth = 0
        let open = -1
        for (let k = lineEnd; k >= lineStarts[i] + indent; k--) {
          if (bodyMask[k] === '}') depth++
          else if (bodyMask[k] === '{' && --depth === 0) {
            open = k
            break
          }
        }
        if (open !== -1) loopStatement = { header: body.slice(lineStarts[i] + indent + 3, open).trim(), braceIdx: open, forEach: false }
      }
    } else if (/^(?:\w+\.)?ForEach\s*\(/.test(maskTrimmed)) {
      const funcAt = maskTrimmed.search(/\bfunc\s*\(/)
      const open = funcAt === -1 ? -1 : findSignatureBrace(bodyMask, lineStarts[i] + indent + funcAt + 4)
      if (open !== -1) {
        const args = callArgumentParts(body.slice(lineStarts[i] + indent), maskTrimmed.indexOf('('))
        loopStatement = { header: `ForEach ${args[0]?.text ?? ''}`.trim(), braceIdx: open, forEach: true }
      }
    }
    if (loopStatement) {
      const { header, braceIdx, forEach } = loopStatement
      const loopBody = extractBlock(body, bodyMask, braceIdx)
      const loopClose = matchingClose(bodyMask, braceIdx)
      const loopJump: JumpContext = {
        frames: [...(jump?.frames ?? []), { kind: forEach ? 'callback' : 'loop', ...(loopLabelName ? { label: loopLabelName } : {}) }],
      }
      const bodyNodes = extractNodes(
        loopBody, contextNames, helpers, visited, source, baseLineOffset + lineIndexAt(braceIdx), alias, scopes,
        loopJump,
      )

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
        nodes.push(loopNode)
        nodes.push(...bodyNodes)
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = Math.max(i, loopClose === -1 ? lines.length - 1 : lineIndexAt(loopClose))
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

    // `branches = append(branches, durable.Branch[T]{...})` adds a branch for a later Parallel, Select or
    // combinator call, which resolves it (DV-58).
    const appendedBranch = /^\w+\s*=\s*append\s*\(\s*\w+\s*,\s*(?:\w+\.)*Branch\b/.exec(maskTrimmed)
    if (appendedBranch) {
      const { endLine } = collectCallText(lines, maskLines, i, indent + maskTrimmed.indexOf('append'))
      i = Math.max(i, endLine)
      continue
    }

    // `futs = append(futs, f)` adds futures started earlier to a slice a combinator waits on (DV-58).
    const appendedFuture = /^(\w+)\s*=\s*append\s*\(\s*\1\s*,\s*([\w\s,]+)\)$/.exec(maskTrimmed)
    if (appendedFuture) {
      for (const name of appendedFuture[2].split(',').map((part) => part.trim())) {
        const member = scopes.map((scope) => scope.futureVars.get(name)).find((node) => node !== undefined)
        if (!member) continue
        const key = appendedKey(source, appendedFuture[1], absLine)
        const list = appendedFutures.get(key) ?? []
        list.push({ node: member, inLoop: jump !== undefined })
        appendedFutures.set(key, list)
      }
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
      // A retry strategy named by a variable or a function can pause as well (DV-61).
      if (!config.pauses) {
        const strategy = callArgumentText(callText, 'WithRetry') ?? callArgumentText(callText, 'WithSubmitterRetry')
        if (strategy && strategyPauses(strategy, source)) config.pauses = true
      }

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
        if (info.kind === 'waitForCallback' && /\bWithSubmitterRetry\s*\(/.test(callText)) node.retryExplicit = true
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

      // An operation on the right of `&&` or `||` runs only sometimes (DV-53).
      const lead = conditionalLead(maskLine.slice(indent, indent + call.index), line.slice(indent, indent + call.index), true)
      if (lead) {
        nodes.push({ id: nextId('cond'), kind: 'condition', label: lead, condition: lead, thenCount: 1, sourceLine: absLine })
      }
      nodes.push(node)

      if (FUTURE_METHODS.has(call.method)) {
        const assigned = maskTrimmed.slice(0, call.index).match(/^(?:var\s+)?(\w+)(?:\s+[^=]+?)?\s*:?=\s*$/)
        const appendedTo = /^(\w+)\s*=\s*append\s*\(\s*\1\s*,\s*$/.exec(maskTrimmed.slice(0, call.index))
        if (appendedTo) {
          const key = appendedKey(source, appendedTo[1], absLine)
          const list = appendedFutures.get(key) ?? []
          list.push({ node, inLoop: jump !== undefined })
          appendedFutures.set(key, list)
        }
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
      const helperAt = maskLine.search(new RegExp(`\\b${funcName}\\s*\\(`))
      const helperLead = inlined.length > 0 ? conditionalLead(maskLine.slice(0, helperAt), line.slice(0, helperAt), true) : undefined
      if (helperLead) {
        nodes.push({ id: nextId('cond'), kind: 'condition', label: helperLead, condition: helperLead, thenCount: inlined.length, sourceLine: absLine })
      }
      nodes.push(...inlined)
      visited.delete(funcName)
      break
    }
  }

  groupStartedTogether(nodes, futureStarts, bodyMask, lineIndexAt, nodeBeforeLine)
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
 * DV-3, DV-50: operations started one after another and awaited only afterwards run at the same time,
 * so they are drawn like a combinator's branches. A start counts when `f.Result(...)` is the first
 * use of its variable and sits in this block, not in a branch, a loop or a function literal.
 * Operations whose spans (from the start to the await) overlap, directly or through another one of
 * them, make a group, which takes the place of the first start and closes at the last await. A
 * condition, loop or try between two starts ends the group. Durable operations that run between the
 * first start and the last await and are not members make one more branch of the group, named after
 * the first of them. `nodeBeforeLine[k]` is the last node that came before line `k` of the block, or
 * null when none did, and `lineOf` gives the line of an offset.
 */
function groupStartedTogether(
  nodes: WorkflowNode[],
  starts: FutureStart[],
  mask: string,
  lineOf: (offset: number) => number,
  nodeBeforeLine: Array<WorkflowNode | null>,
): void {
  if (starts.length < 1) return
  /** How many nodes came before the statement at `offset`. */
  const positionAt = (offset: number): number => {
    for (let k = lineOf(offset); k >= 0; k--) {
      const before = nodeBeforeLine[k]
      if (!before) return 0
      const at = nodes.indexOf(before)
      if (at !== -1) return at + 1
    }
    return 0
  }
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
    let lastAwait = eligible[from].awaitAt
    for (let next = from + 1; next < eligible.length && eligible[next].start.offset < lastAwait && !controlBetween(nodes, group[group.length - 1].start.node, eligible[next].start.node); next++) {
      group.push(eligible[next])
      lastAwait = Math.max(lastAwait, eligible[next].awaitAt)
    }
    from += group.length

    const members = group.map((entry) => entry.start.node)
    const first = nodes.indexOf(members[0])
    // What runs while the group runs: the nodes from the first start up to the statement of the last await.
    let meanwhile = nodes.slice(first + 1, Math.max(first + 1, positionAt(lastAwait))).filter((node) => !members.includes(node))
    if (group.length < 2) {
      // One start: the work before its await joins it, but not across a condition, loop or try (DV-68).
      const control = meanwhile.findIndex((node) => ['condition', 'loop', 'try'].includes(node.kind))
      if (control >= 0) meanwhile = meanwhile.slice(0, control)
      if (!hasOperation(meanwhile)) continue
    }
    const together: WorkflowNode = {
      id: nextId('all'),
      kind: 'promiseAll',
      label: 'started together',
      noOperation: true,
      startedTogether: true,
      sourceLine: members[0].sourceLine,
      branches: members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] })),
    }
    if (meanwhile.length > 0) {
      const named = meanwhile.find((node) => !['condition', 'loop', 'try'].includes(node.kind)) ?? meanwhile[0]
      together.branches!.push({ name: named.label, dynamic: false, nodes: meanwhile })
    }
    const taken = [...members, ...meanwhile]
    for (const node of taken) nodes.splice(nodes.indexOf(node), 1)
    nodes.splice(first, 0, together)
    // Later positions that pointed at a node now inside the group point at the group.
    nodeBeforeLine.forEach((node, line) => {
      if (node && taken.includes(node)) nodeBeforeLine[line] = together
    })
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
    fallthroughs = []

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
    const defaults = extractHandlerDefaults(source, alias)
    if (defaults.pauses) markInheritedPauses(workflowNodes)
    applyHandlerDefaults(workflowNodes, defaults)
    const allNodes = [startNode, ...workflowNodes, endNode]
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)
    // A `switch` case that runs on into the next one goes to that case's first node (DV-55).
    for (const { from, to } of fallthroughs) {
      const out = edges.filter((edge) => edge.from === from)
      if (out.length === 1) {
        out[0].to = to
        delete out[0].style
        delete out[0].label
      }
    }

    return { name, nodes: allNodes, edges }
  }
}

/**
 * Mark the operations that take the handler's default retry strategy, which pauses (DV-61): steps that
 * set no retry strategy of their own, and the submitter step of a `WaitForCallback` with no
 * `WithSubmitterRetry`. Read before `applyHandlerDefaults`, which removes the `retryExplicit` marker.
 */
function markInheritedPauses(nodes: WorkflowNode[]): void {
  for (const node of nodes) {
    if ((node.kind === 'step' || node.kind === 'waitForCallback') && node.retryStrategy === undefined && !node.retryExplicit) node.pauses = true
    if (node.children) markInheritedPauses(node.children)
    for (const branch of node.branches ?? []) markInheritedPauses(branch.nodes)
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
