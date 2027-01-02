/**
 * Java parser for durable function handlers.
 *
 * Uses regex-based parsing to find classes extending DurableHandler
 * and extract durable primitives. Java SDK uses camelCase:
 *
 *   ctx.step()              → step
 *   ctx.invoke()            → invoke
 *   ctx.map()               → map
 *   ctx.wait()              → wait
 *   ctx.waitForCallback()   → waitForCallback
 *   ctx.createCallback()    → createCallback
 *   ctx.waitForCondition()  → waitForCondition
 *   ctx.runInChildContext()  → runInChildContext
 *
 * The Java SDK is GA as of April 2026.
 */

import { readFileSync } from 'node:fs'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph, TryCatch } from '../graph.js'
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import { parseCStyleLoopHead, cStyleLoopIterations, doWhileCondition } from './c-style-loops.js'
import { lastContentLine } from '../source-lines.js'
import { detectJavaOtel } from '../otel.js'
import { markLoopJump } from './flow-patches.js'
import type { Parser, ParseOptions } from '../parser.js'
import { basename } from 'node:path'

let nodeCounter = 0
function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}
function resetIds(): void {
  nodeCounter = 0
}

/**
 * Absolute source lines that belong to a `parallel.branch(...)` call already
 * read as a branch. They are not scanned again as top-level statements.
 */
let consumedLines = new Set<number>()

/** Every method declared in the file, by name, to resolve method references and factories. */
let methodIndex = new Map<string, MethodInfo>()

// ---------------------------------------------------------------------------
// Primitive mapping: Java method name → graph NodeKind
// ---------------------------------------------------------------------------

interface PrimitiveInfo {
  kind: WorkflowNode['kind']
  idPrefix: string
}

const PRIMITIVES: Record<string, PrimitiveInfo> = {
  'step': { kind: 'step', idPrefix: 'step' },
  'stepAsync': { kind: 'step', idPrefix: 'step' },
  'invoke': { kind: 'invoke', idPrefix: 'invoke' },
  'invokeAsync': { kind: 'invoke', idPrefix: 'invoke' },
  'map': { kind: 'map', idPrefix: 'map' },
  'mapAsync': { kind: 'map', idPrefix: 'map' },
  'wait': { kind: 'wait', idPrefix: 'wait' },
  'waitAsync': { kind: 'wait', idPrefix: 'wait' },
  'waitForCallback': { kind: 'waitForCallback', idPrefix: 'callback' },
  'waitForCallbackAsync': { kind: 'waitForCallback', idPrefix: 'callback' },
  'createCallback': { kind: 'createCallback', idPrefix: 'createcb' },
  'waitForCondition': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'waitForConditionAsync': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'runInChildContext': { kind: 'runInChildContext', idPrefix: 'child' },
  'runInChildContextAsync': { kind: 'runInChildContext', idPrefix: 'child' },
  'parallel': { kind: 'parallel', idPrefix: 'parallel' },
  'withRetry': { kind: 'withRetry', idPrefix: 'retry' },
  'withRetryAsync': { kind: 'withRetry', idPrefix: 'retry' },
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/**
 * Return the index just past the string, text block or char literal that
 * starts at `index`, or `index` itself when no literal starts there.
 */
function skipLiteral(text: string, index: number): number {
  const quote = text[index]
  if (quote !== '"' && quote !== "'") return index
  if (text.startsWith('"""', index)) {
    const end = text.indexOf('"""', index + 3)
    return end === -1 ? text.length : end + 3
  }
  let cursor = index + 1
  while (cursor < text.length && text[cursor] !== quote && text[cursor] !== '\n') {
    cursor += text[cursor] === '\\' ? 2 : 1
  }
  return Math.min(cursor + 1, text.length)
}

/** `text` with the inside of every string, text block and char literal blanked, keeping every offset. */
function maskLiterals(text: string): string {
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const end = skipLiteral(text, cursor)
    if (end === cursor) {
      out += text[cursor++]
    } else {
      out += text.slice(cursor, end).replace(/[^\n]/g, ' ')
      cursor = end
    }
  }
  return out
}

/**
 * Blank out comments while keeping every character offset and line break, so
 * brackets or parentheses inside a comment never reach the argument parser.
 */
function stripJavaComments(source: string): string {
  let output = ''
  let index = 0
  while (index < source.length) {
    const literalEnd = skipLiteral(source, index)
    if (literalEnd !== index) {
      output += source.slice(index, literalEnd)
      index = literalEnd
      continue
    }
    if (source.startsWith('//', index)) {
      while (index < source.length && source[index] !== '\n') {
        output += ' '
        index++
      }
      continue
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? source.length : end + 2
      output += source.slice(index, stop).replace(/[^\n]/g, ' ')
      index = stop
      continue
    }
    output += source[index]
    index++
  }
  return output
}

/** 1-based line number of a character offset. */
function lineAtOffset(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length
}

interface CallArg {
  /** Trimmed argument text. */
  text: string
  /** Offset of the first character of the argument in the parsed text. */
  start: number
}

interface ParsedCall {
  args: CallArg[]
  /** Offset of the closing parenthesis. */
  closeIdx: number
}

/** Split the arguments of the call whose opening parenthesis is at `openIdx`. */
function parseCallArgs(text: string, openIdx: number): ParsedCall | undefined {
  const args: CallArg[] = []
  let depth = 0
  let argStart = openIdx + 1
  let index = openIdx + 1

  const pushArg = (end: number): void => {
    const raw = text.slice(argStart, end)
    const trimmed = raw.trim()
    if (trimmed !== '') {
      args.push({ text: trimmed, start: argStart + (raw.length - raw.trimStart().length) })
    }
  }

  while (index < text.length) {
    const literalEnd = skipLiteral(text, index)
    if (literalEnd !== index) {
      index = literalEnd
      continue
    }
    const ch = text[index]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) {
        if (ch !== ')') return undefined
        pushArg(index)
        return { args, closeIdx: index }
      }
      depth--
    } else if (ch === ',' && depth === 0) {
      pushArg(index)
      argStart = index + 1
    }
    index++
  }
  return undefined
}

interface ChainedCall {
  name: string
  args: CallArg[]
  /** Offset of the dot that starts the chained call. */
  dotIdx: number
}

/** Read `.name(args)` calls chained after the call that closes at `closeIdx`. */
function readCallChain(text: string, closeIdx: number): { calls: ChainedCall[]; endIdx: number } {
  const calls: ChainedCall[] = []
  let endIdx = closeIdx
  for (;;) {
    const next = /^\s*\.\s*(\w+)\s*\(/.exec(text.slice(endIdx + 1, endIdx + 200))
    if (!next) break
    const dotIdx = endIdx + 1 + next[0].indexOf('.')
    const openIdx = endIdx + next[0].length
    const parsed = parseCallArgs(text, openIdx)
    if (!parsed) break
    calls.push({ name: next[1], args: parsed.args, dotIdx })
    endIdx = parsed.closeIdx
  }
  return { calls, endIdx }
}

/**
 * Offset of the first character of the last statement in a block, or -1.
 * A statement ends at a `;` or at the `}` that closes a block at depth zero.
 */
function lastStatementStart(text: string): number {
  let parenDepth = 0
  let braceDepth = 0
  let atStart = true
  let lastStart = -1
  let index = 0
  while (index < text.length) {
    const ch = text[index]
    if (atStart && ch !== ';' && !/\s/.test(ch)) {
      lastStart = index
      atStart = false
    }
    const literalEnd = skipLiteral(text, index)
    if (literalEnd !== index) {
      index = literalEnd
      continue
    }
    if (ch === '(' || ch === '[') parenDepth++
    else if (ch === ')' || ch === ']') parenDepth--
    else if (ch === '{') braceDepth++
    else if (ch === '}') {
      braceDepth--
      if (braceDepth === 0 && parenDepth === 0) atStart = true
    } else if (ch === ';' && braceDepth === 0 && parenDepth === 0) {
      atStart = true
    }
    index++
  }
  return lastStart
}

/** True when the last statement of a block is a return or a throw. */
function endsWithJump(text: string): boolean {
  const start = lastStatementStart(text)
  return start !== -1 && /^(return|throw)\b/.test(text.slice(start))
}

/** `continue` or `break` when the last statement of a block is an unlabeled one. */
function trailingLoopJump(text: string): 'continue' | 'break' | undefined {
  const start = lastStatementStart(text)
  if (start === -1) return undefined
  const match = /^(continue|break)\s*;?\s*$/.exec(text.slice(start))
  return match ? (match[1] as 'continue' | 'break') : undefined
}

// ---------------------------------------------------------------------------
// Java-specific parsing
// ---------------------------------------------------------------------------

/**
 * Find the DurableContext parameter name from the handleRequest method.
 * Pattern: protected OrderResult handleRequest(Order order, DurableContext ctx)
 */
function findContextParam(source: string): string[] {
  const paramPattern = /DurableContext\s+(\w+)/g
  const names = new Set<string>()
  let match
  while ((match = paramPattern.exec(source)) !== null) {
    names.add(match[1])
  }
  if (names.size === 0) {
    names.add('ctx')
    names.add('context')
  }
  return [...names]
}

/**
 * Find a DurableHandler subclass declaration, handling nested generics.
 * Returns the match index and length, or null.
 */
function findDurableHandlerClass(source: string): { index: number; length: number } | null {
  const pattern = /class\s+(\w+)\s+extends\s+DurableHandler\s*</g
  let match
  while ((match = pattern.exec(source)) !== null) {
    const startIdx = match.index
    let depth = 1
    let i = match.index + match[0].length
    while (i < source.length && depth > 0) {
      if (source[i] === '<') depth++
      else if (source[i] === '>') depth--
      i++
    }
    if (depth === 0) {
      return { index: startIdx, length: i - startIdx }
    }
  }
  return null
}

/**
 * Find a handleRequest method, handling nested generics in return type and params.
 */
function findHandleRequest(source: string): { index: number; length: number } | null {
  const pattern = /(?:protected|public)\s+[\w<>,.\s]+\s+handleRequest\s*\(/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    // Verify the parameter list contains DurableContext and find the opening brace
    let depth = 1
    let i = match.index + match[0].length
    let hasDurableContext = false
    while (i < source.length && depth > 0) {
      if (source[i] === '(') depth++
      else if (source[i] === ')') depth--
      else if (depth === 1 && source.slice(i, i + 14) === 'DurableContext') {
        hasDurableContext = true
      }
      i++
    }
    if (depth !== 0 || !hasDurableContext) continue
    // Find the opening brace after the closing paren
    while (i < source.length && source[i] !== '{') i++
    if (i < source.length) {
      return { index: match.index, length: i + 1 - match.index }
    }
  }
  return null
}

/**
 * Extract the handleRequest method body from a DurableHandler subclass,
 * with the 1-based line its first character sits on.
 */
function extractHandlerBody(source: string): { body: string; line: number } | null {
  const classMatch = findDurableHandlerClass(source)
  if (!classMatch) return null

  const methodMatch = findHandleRequest(source)
  if (!methodMatch) return null

  const startIdx = methodMatch.index + methodMatch.length
  return { body: extractJavaBlock(source, startIdx), line: lineAtOffset(source, startIdx) }
}

/**
 * Extract a Java block (brace-delimited) starting after an opening brace.
 */
function extractJavaBlock(source: string, startIdx: number): string {
  let depth = 1
  let i = startIdx

  while (i < source.length && depth > 0) {
    const literalEnd = skipLiteral(source, i)
    if (literalEnd !== i) {
      i = literalEnd
      continue
    }
    if (source[i] === '{') depth++
    else if (source[i] === '}') depth--
    i++
  }

  return source.slice(startIdx, i - 1)
}

interface HelperMethod {
  body: string
  /** 1-based line of the first character of the body. */
  line: number
  /** Name of the method's own DurableContext parameter. */
  contextParam?: string
}

/**
 * Find helper methods that accept DurableContext and start durable operations, directly or
 * through another such helper. A handler or child context that calls one with its context
 * runs those operations.
 */
function findHelperMethods(source: string, contextNames: string[]): Map<string, HelperMethod> {
  const candidates = new Map<string, HelperMethod>()
  // A method with a DurableContext parameter (not handleRequest). The return type may be generic.
  const methodPattern = /(?:(?:private|protected|public|static|final|synchronized)\s+)*[\w<>\[\],.?\s]+?\s+(\w+)\s*\(([^()]*DurableContext[^()]*)\)\s*(?:throws\s+[\w.,\s]+?)?\s*\{/g
  let match

  while ((match = methodPattern.exec(source)) !== null) {
    const methodName = match[1]
    if (methodName === 'handleRequest' || NON_METHOD_KEYWORDS.has(methodName)) continue
    if (candidates.has(methodName)) continue

    const startIdx = match.index + match[0].length
    candidates.set(methodName, {
      body: extractJavaBlock(source, startIdx),
      line: lineAtOffset(source, startIdx),
      contextParam: match[2].match(/DurableContext\s+(\w+)/)?.[1],
    })
  }

  const helpers = new Map<string, HelperMethod>()
  const startsOperation = (helper: HelperMethod): boolean => {
    const names = [...new Set([...(helper.contextParam ? [helper.contextParam] : []), ...contextNames])]
    return names.some((name) =>
      Object.keys(PRIMITIVES).some((method) => helper.body.includes(`${name}.${method}(`))
    )
  }
  for (const [name, helper] of candidates) {
    if (startsOperation(helper)) helpers.set(name, helper)
  }
  // A helper that only calls another helper with its context.
  for (let changed = true; changed;) {
    changed = false
    for (const [name, helper] of candidates) {
      if (helpers.has(name)) continue
      for (const known of helpers.keys()) {
        if (callsMethod(helper.body, known)) {
          helpers.set(name, helper)
          changed = true
          break
        }
      }
    }
  }

  return helpers
}

/** Whether the text calls the method `name` on this class, as `name(` or `this.name(`. */
function callsMethod(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$.])(?:this\\s*\\.\\s*)?${name}\\s*\\(`).test(text)
}

interface MethodInfo {
  body: string
  /** 1-based line of the first character of the body. */
  bodyLine: number
  /** 1-based line of the method name. */
  defLine: number
  /** Name of the DurableContext parameter, when the method has one. */
  contextParam?: string
}

const NON_METHOD_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'try', 'synchronized', 'return', 'new', 'else'])

/** Index every method declaration in the file by name. */
function indexMethods(source: string): Map<string, MethodInfo> {
  const methods = new Map<string, MethodInfo>()
  const pattern = /\b(\w+)\s*\(([^()]*)\)\s*(?:throws\s+[\w.,\s]+?)?\s*\{/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1]
    if (NON_METHOD_KEYWORDS.has(name)) continue
    // A declaration has a return type or modifier before the name.
    const before = source.slice(Math.max(0, match.index - 40), match.index)
    if (!/[\w>\]]\s+$/.test(before)) continue
    const previousWord = before.match(/(\w+)\s+$/)?.[1]
    if (previousWord && NON_METHOD_KEYWORDS.has(previousWord)) continue
    if (methods.has(name)) continue
    const bodyStart = match.index + match[0].length
    methods.set(name, {
      body: extractJavaBlock(source, bodyStart),
      bodyLine: lineAtOffset(source, bodyStart),
      defLine: lineAtOffset(source, match.index),
      contextParam: match[2].match(/DurableContext\s+(\w+)/)?.[1],
    })
  }
  return methods
}

/** Extract operations inside a Java child-context or retry block lambda. */
function extractNestedLambdaNodes(
  body: string,
  lineStarts: number[],
  methodIdx: number,
  method: string,
  helpers: Map<string, HelperMethod>,
  visited: Set<string>,
  source: string,
  baseLineOffset: number,
): WorkflowNode[] {
  const callStart = lineStarts[methodIdx]
  const methodAt = body.indexOf(method, callStart)
  if (methodAt === -1) return []

  const arrowIdx = body.indexOf('->', methodAt)
  if (arrowIdx === -1) return []

  const prefix = body.slice(callStart, arrowIdx).trimEnd()
  const parenParams = prefix.match(/\(([^()]*)\)\s*$/)
  const singleParam = prefix.match(/([A-Za-z_]\w*)\s*$/)
  const paramText = parenParams?.[1] ?? singleParam?.[1] ?? ''
  const params = paramText.split(',').map((p) => p.trim()).filter(Boolean)
  const paramIndex = /withRetry/i.test(method) ? 1 : 0
  const childContextName = params[paramIndex]
  if (!childContextName) return []

  const bodyStart = arrowIdx + 2 + (body.slice(arrowIdx + 2).length - body.slice(arrowIdx + 2).trimStart().length)
  if (body[bodyStart] !== '{') {
    // An expression body, as in `childCtx -> childCtx.step(...)`, runs to the comma or
    // parenthesis that closes the lambda argument.
    let depth = 0
    let end = bodyStart
    for (; end < body.length; end++) {
      const ch = body[end]
      if (ch === '"') {
        end = body.indexOf('"', end + 1)
        if (end === -1) return []
      } else if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) break
        depth--
      } else if ((ch === ',' || ch === ';') && depth === 0) break
    }
    const expressionLine = baseLineOffset + body.slice(0, bodyStart).split('\n').length - 1
    return extractNodes(body.slice(bodyStart, end), [childContextName], helpers, visited, source, expressionLine)
  }
  const braceIdx = bodyStart

  const childBody = extractJavaBlock(body, braceIdx + 1)
  const braceLine = baseLineOffset + body.slice(0, braceIdx).split('\n').length - 1
  return extractNodes(childBody, [childContextName], helpers, visited, source, braceLine)
}

type ClauseKind = 'if' | 'elif' | 'else' | 'catch'

interface Clause {
  kind: ClauseKind
  condition?: string
  nodes: WorkflowNode[]
  returns: boolean
  /** The clause ends with a `continue` or `break` of the loop around it. */
  loopJump?: 'continue' | 'break'
  /** Absolute source line of the clause header. */
  line: number
}

/** A function argument split into its parameters and body text. */
interface LambdaParts {
  contextParam?: string
  /** Offset of the body text within the lambda text. */
  bodyOffset: number
  bodyText: string
}

function readLambda(text: string): LambdaParts | undefined {
  const head = text.match(/^(?:\(([^()]*)\)|(\w+))\s*->\s*/)
  if (!head) return undefined
  const params = (head[1] ?? head[2]).split(',').map((param) => param.trim().split(/\s+/).pop() ?? '').filter(Boolean)
  const contextParam = params[params.length - 1]
  if (text[head[0].length] === '{') {
    const bodyText = extractJavaBlock(text, head[0].length + 1)
    return { contextParam, bodyOffset: head[0].length + 1, bodyText }
  }
  return { contextParam, bodyOffset: head[0].length, bodyText: text.slice(head[0].length) }
}

const METHOD_REFERENCE = /^[\w.]+::(\w+)$/

/** Label for a call from its first argument: a literal, a function name, a dotted name or a variable. */
function nameFromArgText(argText: string): string | undefined {
  // "enrich-" + index and String.format("enrich-%s", index) show a ? for the runtime part, as in TypeScript.
  const concatenated = argText.match(/^"([^"]+)"\s*\+/)
  if (concatenated) return `${concatenated[1]}?`
  const formatted = argText.match(/^String\.format\(\s*"([^"]+)"/)
  if (formatted) return formatted[1].replace(/%[-+# 0-9.,]*[a-zA-Z]/g, '?')
  const literal = argText.match(/^"([^"]+)"/)
  if (literal) return literal[1]
  const call = argText.match(/^(\w+)\s*\(/)
  if (call) return call[1]
  const dotted = argText.match(/^(\w+\.\w+)/)
  if (dotted) return dotted[1]
  const variable = argText.match(/^(\w+)$/)
  if (variable && !['null', 'true', 'false', 'this'].includes(variable[1])) return variable[1]
  return undefined
}

/** Whether an argument is a lambda or a method reference. */
function isFunctionArg(argText: string): boolean {
  return /^(?:\([^()]*\)|\w+)\s*->/.test(argText) || METHOD_REFERENCE.test(argText)
}

/**
 * The future variables of the blocks around the one being read, so a combinator can wait on
 * operations started before the `try` or `if` it sits in. `take` removes a member from the
 * sequence of the block that holds it.
 */
interface FutureScope {
  future(name: string): WorkflowNode | undefined
  mapped(name: string): WorkflowNode[] | undefined
  listNames(name: string): string[] | undefined
  take(taken: Set<WorkflowNode>): void
}

/**
 * Extract durable primitive calls from a block of Java code.
 */
function extractNodes(
  body: string,
  contextNames: string[],
  helpers: Map<string, HelperMethod>,
  visited: Set<string>,
  source: string,
  baseLineOffset: number,
  outer?: FutureScope,
  inLoop = false,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []
  const lines = body.split('\n')

  // Character offset of each line within `body`, for locating braces.
  const lineStarts: number[] = []
  let offset = 0
  for (const rawLine of lines) {
    lineStarts.push(offset)
    offset += rawLine.length + 1
  }

  /** Index in `lines` of the line holding a character offset. */
  const lineIdxAt = (charOffset: number): number => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (lineStarts[middle] <= charOffset) low = middle
      else high = middle - 1
    }
    return low
  }
  const absLineAt = (charOffset: number): number => baseLineOffset + lineIdxAt(charOffset)
  const skipSpace = (from: number): number => {
    let cursor = from
    while (cursor < body.length && /\s/.test(body[cursor])) cursor++
    return cursor
  }
  const keywordAt = (position: number, keyword: string): boolean =>
    body.startsWith(keyword, position) && !/[\w$]/.test(body[position + keyword.length] ?? '')

  /** Read the `{ ... }` block that starts at or after `from`. `end` is the offset of the closing brace. */
  const readBlockAt = (from: number): { text: string; start: number; end: number } | undefined => {
    const open = skipSpace(from)
    if (body[open] !== '{') return undefined
    const text = extractJavaBlock(body, open + 1)
    return { text, start: open + 1, end: open + 1 + text.length }
  }

  /** Read one statement without braces, as in `if (x) return y;`. `end` is the offset of its `;`. */
  const readStatementAt = (from: number): { text: string; start: number; end: number } | undefined => {
    const open = skipSpace(from)
    if (open >= body.length || body[open] === '{') return undefined
    let depth = 0
    let quote: string | null = null
    for (let cursor = open; cursor < body.length; cursor++) {
      const ch = body[cursor]
      if (quote) {
        if (ch === '\\') cursor++
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth++
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth--
        if (depth < 0) return undefined
      } else if (ch === ';' && depth === 0) {
        return { text: body.slice(open, cursor + 1), start: open, end: cursor }
      }
    }
    return undefined
  }

  const blockNodes = (block: { text: string; start: number }): WorkflowNode[] =>
    extractNodes(block.text, contextNames, helpers, visited, source, absLineAt(block.start), blockScope(), inLoop)

  /** Offset ranges of `switch` blocks in this body: a `break` there leaves the switch, not the loop. */
  let switchRanges: { start: number; end: number }[] | undefined
  const inSwitch = (position: number): boolean => {
    if (!switchRanges) {
      switchRanges = []
      for (const found of body.matchAll(/(?<![\w$.])switch\s*\(/g)) {
        const head = parseCallArgs(body, found.index + found[0].length - 1)
        const block = head ? readBlockAt(head.closeIdx + 1) : undefined
        if (block) switchRanges.push({ start: block.start, end: block.end })
      }
    }
    return switchRanges.some((range) => position >= range.start && position < range.end)
  }

  /** The `continue` or `break` that ends a clause body inside a loop, if it leaves or restarts that loop. */
  const loopJumpOf = (text: string, position: number): 'continue' | 'break' | undefined => {
    if (!inLoop) return undefined
    const jump = trailingLoopJump(text)
    return jump === 'break' && inSwitch(position) ? undefined : jump
  }

  /** Read an if / else if / else chain whose `if` is the first thing on line `start`. */
  const readIfChain = (start: number): { clauses: Clause[]; endOffset: number } | undefined => {
    const clauses: Clause[] = []
    let keywordPos = lineStarts[start] + lines[start].indexOf('if')
    let kind: ClauseKind = 'if'
    let endOffset = -1

    for (;;) {
      const open = skipSpace(keywordPos + 2)
      const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
      const block = head ? (readBlockAt(head.closeIdx + 1) ?? readStatementAt(head.closeIdx + 1)) : undefined
      if (!head || !block) break
      const condition = body.slice(open + 1, head.closeIdx).replace(/\s+/g, ' ').trim()
      const jump = loopJumpOf(block.text, keywordPos)
      clauses.push({
        kind,
        condition,
        nodes: blockNodes(block),
        returns: endsWithJump(block.text) || jump !== undefined,
        ...(jump ? { loopJump: jump } : {}),
        line: absLineAt(keywordPos),
      })
      endOffset = block.end

      const afterBlock = skipSpace(block.end + 1)
      if (!keywordAt(afterBlock, 'else')) break
      const afterElse = skipSpace(afterBlock + 4)
      if (keywordAt(afterElse, 'if')) {
        keywordPos = afterElse
        kind = 'elif'
        continue
      }
      const elseBlock = readBlockAt(afterElse) ?? readStatementAt(afterElse)
      if (elseBlock) {
        const elseJump = loopJumpOf(elseBlock.text, afterBlock)
        clauses.push({
          kind: 'else',
          nodes: blockNodes(elseBlock),
          returns: endsWithJump(elseBlock.text) || elseJump !== undefined,
          ...(elseJump ? { loopJump: elseJump } : {}),
          line: absLineAt(afterBlock),
        })
        endOffset = elseBlock.end
      }
      break
    }
    return clauses.length > 0 ? { clauses, endOffset } : undefined
  }

  const catchLabel = (rawParam: string): string => {
    const types = rawParam
      .replace(/@\w+(?:\([^)]*\))?/g, ' ')
      .replace(/\bfinal\b/g, ' ')
      .trim()
      .replace(/\s+\w+$/, '')
      .split('|')
      .map((type) => type.trim())
      .filter(Boolean)
      .join(', ')
    return types || 'error'
  }

  /** Read a try block with its catch clauses and optional finally block, starting on line `start`. */
  const readTryChain = (start: number): {
    tryNodes: WorkflowNode[]
    tryReturns: boolean
    tryJump?: 'continue' | 'break'
    catches: Clause[]
    finallyNodes: WorkflowNode[]
    endOffset: number
  } | undefined => {
    let cursor = skipSpace(lineStarts[start] + lines[start].indexOf('try') + 3)
    // try-with-resources: `try (var parallel = ctx.parallel("x")) { parallel.branch(...) }`
    let resourceText: string | undefined
    let resourceStart = -1
    if (body[cursor] === '(') {
      const resources = parseCallArgs(body, cursor)
      if (!resources) return undefined
      resourceStart = cursor + 1
      resourceText = body.slice(resourceStart, resources.closeIdx)
      cursor = resources.closeIdx + 1
    }
    const tryBlock = readBlockAt(cursor)
    if (!tryBlock) return undefined

    // The resources are durable calls too, and the block may use the variables they declare.
    // Read them together, blanking the text between them so line numbers stay aligned.
    const tryNodes = resourceText !== undefined
      ? extractNodes(
        `${resourceText};${body.slice(cursor, tryBlock.start).replace(/\S/g, ' ')}${tryBlock.text}`,
        contextNames, helpers, visited, source, absLineAt(resourceStart), blockScope(), inLoop,
      )
      : blockNodes(tryBlock)
    const catches: Clause[] = []
    let finallyNodes: WorkflowNode[] = []
    let endOffset = tryBlock.end
    for (;;) {
      const next = skipSpace(endOffset + 1)
      if (keywordAt(next, 'catch')) {
        const open = skipSpace(next + 5)
        const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
        const block = head ? readBlockAt(head.closeIdx + 1) : undefined
        if (!head || !block) break
        const catchJump = loopJumpOf(block.text, next)
        catches.push({
          kind: 'catch',
          condition: catchLabel(body.slice(open + 1, head.closeIdx)),
          nodes: blockNodes(block),
          returns: endsWithJump(block.text) || catchJump !== undefined,
          ...(catchJump ? { loopJump: catchJump } : {}),
          line: absLineAt(next),
        })
        endOffset = block.end
        continue
      }
      if (keywordAt(next, 'finally')) {
        const block = readBlockAt(next + 7)
        if (block) {
          finallyNodes = blockNodes(block)
          endOffset = block.end
        }
      }
      break
    }
    const tryJump = loopJumpOf(tryBlock.text, cursor)
    return { tryNodes, tryReturns: endsWithJump(tryBlock.text), ...(tryJump ? { tryJump } : {}), catches, finallyNodes, endOffset }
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
    const segments: { cond?: WorkflowNode; nodes: WorkflowNode[]; returns: boolean; loopJump?: 'continue' | 'break' }[] = []
    let elseReturns = false

    for (const clause of chain) {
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
        // The guard itself, or the last node of the branch, is where the loop is restarted or left.
        const jumping = segment.nodes.length === 0 ? segment.cond : segment.nodes[segment.nodes.length - 1]
        if (jumping && jumping.kind !== 'loop') markLoopJump(jumping, segment.loopJump)
      }
    })
    if (elseReturns) {
      const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
      if (lastCond) lastCond.elseReturns = true
    }
    return out
  }

  /** Nodes for a lambda, method reference or factory argument, or the line to point a placeholder at. */
  const resolveFunctionArg = (
    arg: CallArg,
    fallbackLine: number,
  ): { nodes: WorkflowNode[]; placeholderLine: number } => {
    const runBody = (text: string, firstLine: number, contextParam?: string): WorkflowNode[] =>
      extractNodes(
        text,
        [...new Set([...(contextParam ? [contextParam] : []), ...contextNames])],
        helpers,
        new Set(visited),
        source,
        firstLine,
      )

    const lambda = readLambda(arg.text)
    if (lambda) {
      const lambdaLine = absLineAt(arg.start + lambda.bodyOffset)
      return { nodes: runBody(lambda.bodyText, lambdaLine, lambda.contextParam), placeholderLine: fallbackLine }
    }

    const reference = arg.text.match(METHOD_REFERENCE)
    if (reference) {
      const method = methodIndex.get(reference[1])
      if (!method) return { nodes: [], placeholderLine: fallbackLine }
      return {
        nodes: runBody(method.body, method.bodyLine, method.contextParam),
        placeholderLine: method.defLine,
      }
    }

    // A factory such as makeBranch(order) that returns the lambda
    const factory = arg.text.match(/^(?:[\w.]+\.)?(\w+)\s*\(/)
    const factoryMethod = factory ? methodIndex.get(factory[1]) : undefined
    if (factoryMethod) {
      const returned = [...factoryMethod.body.matchAll(/\breturn\s+([^;]+);/g)].pop()
      const returnedLambda = returned ? readLambda(returned[1].trim()) : undefined
      if (returned && returnedLambda) {
        const returnedOffset = (returned.index ?? 0) + returned[0].indexOf(returned[1].trim())
        const lambdaLine = factoryMethod.bodyLine
          + factoryMethod.body.slice(0, returnedOffset + returnedLambda.bodyOffset).split('\n').length - 1
        return {
          nodes: runBody(returnedLambda.bodyText, lambdaLine, returnedLambda.contextParam),
          placeholderLine: factoryMethod.defLine,
        }
      }
      return { nodes: [], placeholderLine: factoryMethod.defLine }
    }
    return { nodes: [], placeholderLine: fallbackLine }
  }

  /** Find the function argument of a `branch(...)` or `map(...)` call. */
  const findFunctionArg = (args: CallArg[]): CallArg | undefined =>
    args.slice(1).find((arg) => isFunctionArg(arg.text))
    ?? args.slice(2).find((arg) =>
      /^(?:[\w.]+\.)?\w+\s*\(/.test(arg.text) && !/Config\b|\.builder\s*\(|TypeToken/.test(arg.text)
    )

  const buildParallelBranch = (args: CallArg[], callOffset: number): WorkflowBranch => {
    const callLine = absLineAt(callOffset)
    const name = (args[0] && nameFromArgText(args[0].text)) || 'branch'
    const functionArg = findFunctionArg(args)
    const resolved = functionArg ? resolveFunctionArg(functionArg, callLine) : undefined
    const branchNodes = resolved?.nodes ?? []
    return {
      name,
      dynamic: false,
      nodes: branchNodes.length > 0
        ? branchNodes
        : [{ id: nextId('step'), kind: 'step', label: name, sourceLine: resolved?.placeholderLine ?? callLine }],
    }
  }

  /**
   * Read the `branch(...)` calls of a ctx.parallel(...) call: the ones chained onto
   * the call itself, and the ones made later on the variable it was assigned to.
   * Returns the branches and the offset where the call's own statement ends.
   */
  const buildParallelBranches = (
    lineIdx: number,
    matchIndex: number,
    call: ParsedCall,
  ): { branches: WorkflowBranch[]; endOffset: number } => {
    const branches: WorkflowBranch[] = []
    const chain = readCallChain(body, call.closeIdx)
    for (const chained of chain.calls) {
      if (chained.name === 'branch') branches.push(buildParallelBranch(chained.args, chained.dotIdx))
    }
    const statementEnd = chain.endIdx

    const variable = lines[lineIdx].slice(0, matchIndex).match(/(\w+)\s*=\s*$/)?.[1]
    if (variable) {
      const branchPattern = new RegExp(`(?<![\\w$.])${variable}\\s*\\.\\s*branch\\s*\\(`, 'g')
      const reassigned = new RegExp(`(?<![\\w$.])${variable}\\s*=\\s*\\w+\\s*\\.\\s*parallel\\s*\\(`, 'g')
      reassigned.lastIndex = statementEnd + 1
      const limit = reassigned.exec(body)?.index ?? body.length
      branchPattern.lastIndex = statementEnd + 1
      let match
      while ((match = branchPattern.exec(body)) !== null && match.index < limit) {
        const parsed = parseCallArgs(body, match.index + match[0].length - 1)
        if (!parsed) continue
        branches.push(buildParallelBranch(parsed.args, match.index))
        const later = readCallChain(body, parsed.closeIdx)
        for (const chained of later.calls) {
          if (chained.name === 'branch') branches.push(buildParallelBranch(chained.args, chained.dotIdx))
        }
        for (let consumed = lineIdxAt(match.index); consumed <= lineIdxAt(later.endIdx); consumed++) {
          consumedLines.add(baseLineOffset + consumed)
        }
        branchPattern.lastIndex = later.endIdx + 1
      }
    }
    return { branches, endOffset: statementEnd }
  }

  /** The branch of a ctx.map(...) call: its function argument, as one dynamic branch. */
  const buildMapBranches = (call: ParsedCall, callOffset: number): WorkflowBranch[] => {
    const functionArg = findFunctionArg(call.args)
    if (!functionArg) return []
    const { nodes: branchNodes } = resolveFunctionArg(functionArg, absLineAt(callOffset))
    if (branchNodes.length === 0) return []
    return [{ name: branchNodes[0].label, dynamic: true, nodes: branchNodes }]
  }

  // Futures assigned to a variable (`var a = ctx.stepAsync(...)`) and lists built by a
  // stream map (`var fs = items.stream().map(i -> ctx.stepAsync(...)).toList()`), so a
  // later allOf / anyOf can take them out of the sequence and into its branches.
  const futureVars = new Map<string, WorkflowNode>()
  const mappedVars = new Map<string, { statementStart: number; nodes: WorkflowNode[] }>()
  /** Futures assigned to a variable, in source order: where the call starts and where its arguments end. */
  const futureStarts: { name: string; node: WorkflowNode; offset: number; end: number }[] = []
  const STREAM_MAP = /\.(?:map|mapToObj)\s*\(/
  const MAP_LAMBDA_END = /(\w+)\s*=\s*[^=;]*?\.(?:map|mapToObj)\s*\(\s*(?:\([^()]*\)|\w+)\s*->\s*(?:\{\s*(?:return\s+)?)?$/

  const staticImports = new Set<string>()
  for (const imported of source.matchAll(/^\s*import\s+static\s+[\w.]*\bDurableFuture\s*\.\s*(allOf|anyOf|\*)\s*;/gm)) {
    if (imported[1] === '*') {
      staticImports.add('allOf')
      staticImports.add('anyOf')
    } else {
      staticImports.add(imported[1])
    }
  }

  /** The scope a nested block sees: this block's futures first, then the ones around it. */
  const blockScope = (): FutureScope => ({
    future: (name) => futureVars.get(name) ?? outer?.future(name),
    mapped: (name) => mappedVars.get(name)?.nodes ?? outer?.mapped(name),
    listNames: (name) => {
      if (futureVars.has(name) || mappedVars.has(name)) return undefined
      const elements = listElements(name, body.length)
      if (elements) return elements.map((element) => element.text)
      return outer?.listNames(name)
    },
    take: (taken) => {
      removeTaken(taken)
      outer?.take(taken)
    },
  })

  const removeTaken = (taken: Set<WorkflowNode>): void => {
    for (let k = nodes.length - 1; k >= 0; k--) {
      if (taken.has(nodes[k])) nodes.splice(k, 1)
    }
  }

  /** Remember the variable a future-returning call is assigned to. */
  const recordFuture = (node: WorkflowNode, method: string, matchOffset: number, call: ParsedCall | undefined): void => {
    if (!/Async$/.test(method) && method !== 'createCallback') return
    const statementStart = Math.max(
      body.lastIndexOf(';', matchOffset - 1),
      body.lastIndexOf('{', matchOffset - 1),
      body.lastIndexOf('}', matchOffset - 1),
    ) + 1
    const before = body.slice(statementStart, matchOffset)
    const direct = /(\w+)\s*=\s*$/.exec(before)
    if (direct && call && /^\s*;/.test(body.slice(call.closeIdx + 1, call.closeIdx + 40))) {
      futureVars.set(direct[1], node)
      futureStarts.push({ name: direct[1], node, offset: matchOffset, end: call.closeIdx + 1 })
      return
    }
    const mapped = MAP_LAMBDA_END.exec(before)
    if (mapped) {
      const existing = mappedVars.get(mapped[1])
      if (existing && existing.statementStart === statementStart) existing.nodes.push(node)
      else mappedVars.set(mapped[1], { statementStart, nodes: [node] })
    }
  }

  /**
   * DV-3: an `*Async` call starts its operation at the call, and `.get()` only waits for it. Two or
   * more futures started before the first `.get()` of any of them run at the same time, so they are
   * drawn like a combinator's branches, at the position of the first start. A start counts when
   * `.get()` is the first use of its variable and sits at the top of this block, not in a branch,
   * a loop, a try or a lambda. Operations between the starts and the awaits stay in the sequence
   * after the group.
   */
  const groupStartedTogether = (): void => {
    if (futureStarts.length < 2) return
    const mask = maskLiterals(body)
    const depth = new Int32Array(mask.length + 1)
    for (let k = 0; k < mask.length; k++) {
      depth[k + 1] = depth[k] + (mask[k] === '{' ? 1 : mask[k] === '}' ? -1 : 0)
    }
    const eligible: { node: WorkflowNode; offset: number; awaitAt: number }[] = []
    for (const start of futureStarts) {
      // A combinator already took it, or it sits in another block's sequence.
      if (!nodes.includes(start.node) || depth[start.offset] !== 0) continue
      const reassigned = futureStarts.find((other) => other.name === start.name && other.offset > start.offset)
      const limit = reassigned ? reassigned.offset : mask.length
      const use = new RegExp(`(?<![\\w$.])${start.name}(?![\\w$])(\\s*\\.\\s*get\\s*\\()?`, 'g')
      use.lastIndex = start.end
      const first = use.exec(mask)
      if (!first || first.index >= limit || !first[1] || depth[first.index] !== 0) continue
      // An expression lambda (`x -> a.get()`) waits when it runs, not here.
      const statementStart = Math.max(mask.lastIndexOf(';', first.index), mask.lastIndexOf('{', first.index), mask.lastIndexOf('}', first.index))
      if (mask.slice(statementStart + 1, first.index).includes('->')) continue
      eligible.push({ node: start.node, offset: start.offset, awaitAt: first.index })
    }
    eligible.sort((a, b) => a.offset - b.offset)

    for (let from = 0; from < eligible.length; ) {
      const group = [eligible[from]]
      let firstAwait = eligible[from].awaitAt
      for (let next = from + 1; next < eligible.length && eligible[next].offset < firstAwait && !controlBetween(nodes, group[group.length - 1].node, eligible[next].node); next++) {
        group.push(eligible[next])
        firstAwait = Math.min(firstAwait, eligible[next].awaitAt)
      }
      from += group.length
      if (group.length < 2) continue

      const members = group.map((entry) => entry.node)
      const at = nodes.indexOf(members[0])
      const together: WorkflowNode = {
        id: nextId('pall'),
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

  /** The elements of `name = List.of(...)` / `Arrays.asList(...)` declared before `beforeOffset`. */
  const listElements = (name: string, beforeOffset: number): CallArg[] | undefined => {
    const pattern = new RegExp(`(?<![\\w$.])${name}\\s*=\\s*(?:List|Arrays)\\s*\\.\\s*(?:of|asList)\\s*\\(`, 'g')
    const head = body.slice(0, beforeOffset)
    let last: RegExpExecArray | undefined
    let found
    while ((found = pattern.exec(head)) !== null) last = found
    if (!last) return undefined
    return parseCallArgs(body, last.index + last[0].length - 1)?.args
  }

  /**
   * Branches for one argument of allOf / anyOf. Members defined on their own statement are
   * added to `taken` so they can be removed from the sequence. An argument that is not
   * resolved gives no branch, and whatever it refers to stays where it is.
   */
  const resolveCombinatorArg = (
    arg: CallArg,
    callOffset: number,
    taken: Set<WorkflowNode>,
    depth = 0,
  ): WorkflowBranch[] => {
    const text = arg.text
    if (depth > 3) return []
    if (/^[A-Za-z_]\w*$/.test(text)) {
      const future = futureVars.get(text) ?? outer?.future(text)
      if (future) {
        taken.add(future)
        return [{ name: future.label, dynamic: false, nodes: [future] }]
      }
      const mappedNodes = mappedVars.get(text)?.nodes ?? outer?.mapped(text)
      if (mappedNodes && mappedNodes.length > 0) {
        for (const node of mappedNodes) taken.add(node)
        return [{ name: mappedNodes[0].label, dynamic: true, nodes: mappedNodes }]
      }
      const elements = listElements(text, callOffset)
      if (elements) return elements.flatMap((element) => resolveCombinatorArg(element, callOffset, taken, depth + 1))
      // A list declared in an enclosing block: only its plain variable elements are followed.
      const outerNames = outer?.listNames(text)
      return (outerNames ?? [])
        .filter((name) => /^[A-Za-z_]\w*$/.test(name))
        .flatMap((name) => resolveCombinatorArg({ text: name, start: arg.start }, callOffset, taken, depth + 1))
    }
    const literalList = /^(?:List|Arrays)\s*\.\s*(?:of|asList)\s*\(/.exec(text)
    if (literalList) {
      const parsed = parseCallArgs(body, arg.start + literalList[0].length - 1)
      return (parsed?.args ?? []).flatMap((element) => resolveCombinatorArg(element, callOffset, taken, depth + 1))
    }
    const inline = extractNodes(text, contextNames, helpers, visited, source, absLineAt(arg.start))
    if (inline.length === 0) return []
    if (STREAM_MAP.test(text)) return [{ name: inline[0].label, dynamic: true, nodes: inline }]
    const startsWithCall = contextNames.some((name) => new RegExp(`^${name}\\s*\\.\\s*\\w+\\s*\\(`).test(text))
    return startsWithCall ? [{ name: inline[0].label, dynamic: false, nodes: [inline[0]] }] : []
  }

  /**
   * When the operation at `callOffset` sits in one branch of a ternary (`id = c ? x : ctx.step(...)`),
   * the condition text, the branch it is in and the statement it belongs to.
   */
  const ternaryAt = (callOffset: number): { condition: string; branch: 'then' | 'else'; statementStart: number; line: number } | undefined => {
    const statementStart = Math.max(
      body.lastIndexOf(';', callOffset - 1),
      body.lastIndexOf('{', callOffset - 1),
      body.lastIndexOf('}', callOffset - 1),
    ) + 1
    let depth = 0
    let question = -1
    let colon = -1
    for (let cursor = statementStart; cursor < callOffset; cursor++) {
      const literalEnd = skipLiteral(body, cursor)
      if (literalEnd !== cursor) {
        cursor = literalEnd - 1
        continue
      }
      const ch = body[cursor]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (depth === 0 && ch === '?' && question === -1 && !/^\s*(?:>|extends\b|super\b|,)/.test(body.slice(cursor + 1))
        && !/<\s*$/.test(body.slice(statementStart, cursor))) question = cursor
      else if (depth === 0 && ch === ':' && question !== -1 && colon === -1 && body[cursor + 1] !== ':' && body[cursor - 1] !== ':') colon = cursor
    }
    if (question === -1 || depth !== 0) return undefined
    const head = body.slice(statementStart, question)
    const assignment = /(?:^|[^=!<>])=(?!=)/g
    let conditionStart = 0
    for (let found; (found = assignment.exec(head)) !== null;) conditionStart = found.index + found[0].length
    const condition = head.slice(conditionStart).replace(/^\s*return\b/, '').replace(/\s+/g, ' ').trim()
    if (condition === '') return undefined
    const firstCode = statementStart + (body.slice(statementStart).length - body.slice(statementStart).trimStart().length)
    return { condition, branch: colon === -1 ? 'then' : 'else', statementStart, line: absLineAt(firstCode) }
  }

  // The condition node of each ternary whose "then" branch holds an operation, by statement.
  const ternaryThen = new Map<number, WorkflowNode>()
  const pushTernaryCondition = (
    ternary: { condition: string; branch: 'then' | 'else'; statementStart: number; line: number },
    into: WorkflowNode[],
  ): void => {
    if (ternary.branch === 'then') {
      const cond: WorkflowNode = {
        id: nextId('cond'), kind: 'condition', label: ternary.condition, condition: ternary.condition,
        thenCount: 1, sourceLine: ternary.line,
      }
      ternaryThen.set(ternary.statementStart, cond)
      into.push(cond)
      return
    }
    const thenCond = ternaryThen.get(ternary.statementStart)
    if (thenCond) {
      // The operation in the other branch follows directly; the "yes" path jumps over it.
      thenCond.thenSkip = 1
      return
    }
    const label = `not (${ternary.condition})`
    into.push({
      id: nextId('cond'), kind: 'condition', label, condition: label, thenCount: 1, sourceLine: ternary.line,
    })
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const absLine = baseLineOffset + i

    // Skip comments, empty lines and the branch calls already read for a parallel node
    if (line === '' || consumedLines.has(absLine)) continue

    // if / else if / else chains
    if (/^if\s*\(/.test(line)) {
      const chain = readIfChain(i)
      if (chain) {
        nodes.push(...emitClauseChain(chain.clauses))
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = lineIdxAt(chain.endOffset)
        continue
      }
    }

    // try / catch / finally: a try with durable work is a try node holding the block, with one error
    // edge per catch clause (DV-38). `finally` follows the whole try.
    if (/^try\s*[({]/.test(line)) {
      const chain = readTryChain(i)
      if (chain) {
        if (chain.tryNodes.length === 0) {
          // A try with no durable work has no error path to draw. A catch that does durable work
          // still is a decision, so it stays an "on <types>" condition.
          const withWork = chain.catches
            .filter((clause) => clause.nodes.length > 0)
            .map((clause) => ({ ...clause, condition: `on ${clause.condition}` }))
          nodes.push(...emitClauseChain(withWork), ...chain.finallyNodes)
        } else if (chain.catches.length === 0) {
          // A try-with-resources or try/finally with no catch has no error edge to draw.
          nodes.push(...chain.tryNodes, ...chain.finallyNodes)
        } else {
          const blockEnd = chain.tryNodes[chain.tryNodes.length - 1]
          // The block ends the run (or the loop's turn) when its last statement is a jump.
          if (chain.tryReturns || chain.tryJump) {
            if (blockEnd.kind !== 'condition') blockEnd.exits = true
            if (chain.tryJump && blockEnd.kind !== 'loop') markLoopJump(blockEnd, chain.tryJump)
          }
          const catchNodes: WorkflowNode[] = []
          const clauses: TryCatch[] = chain.catches.map((clause) => {
            const last = clause.nodes[clause.nodes.length - 1]
            const entry: TryCatch = { label: clause.condition ?? 'error', count: clause.nodes.length, sourceLine: clause.line }
            if (clause.loopJump) {
              if (last) {
                if (last.kind !== 'loop') markLoopJump(last, clause.loopJump)
                if (last.kind !== 'condition') last.exits = true
              } else entry.loopJump = clause.loopJump
            } else if (clause.returns) {
              if (last) {
                if (last.kind !== 'condition') last.exits = true
              } else entry.exits = true
            }
            catchNodes.push(...clause.nodes)
            return entry
          })
          nodes.push(
            {
              id: nextId('try'),
              kind: 'try',
              label: 'try',
              bodyCount: chain.tryNodes.length,
              catches: clauses,
              sourceLine: absLine,
            },
            ...chain.tryNodes,
            ...catchNodes,
            ...chain.finallyNodes,
          )
        }
        i = lineIdxAt(chain.endOffset)
        continue
      }
    }

    // for / foreach / while / do-while → loop node followed by the loop body
    const loopHead = parseCStyleLoopHead(line)
    if (loopHead && loopHead.rest === '{') {
      const braceIdx = lineStarts[i] + lines[i].replace(/\s*\/\/.*$/, '').trimEnd().length
      const loopBody = extractJavaBlock(body, braceIdx)
      const bodyNodes = extractNodes(loopBody, contextNames, helpers, visited, source, absLine, blockScope(), true)

      if (bodyNodes.length > 0) {
        const header = loopHead.keyword === 'do'
          ? doWhileCondition(body, braceIdx + loopBody.length)
          : loopHead.header
        const iterations = cStyleLoopIterations(loopHead)
        nodes.push({
          id: nextId('loop'),
          kind: 'loop',
          label: loopLabel(header, iterations),
          loopHeader: header,
          bodyCount: bodyNodes.length,
          iterations,
          sourceLine: absLine,
        })
        nodes.push(...bodyNodes)
        // Land on the closing brace line; the for loop's i++ moves past it.
        i += loopBody.split('\n').length - 1
        continue
      }
    }

    // DurableFuture.allOf / anyOf: one branch per future they wait on. Checked before the
    // primitives because inline members put ctx.stepAsync(...) on the same line.
    const combinatorMatch = /(?<![\w$.])(?:DurableFuture\s*\.\s*)?(allOf|anyOf)\s*\(/.exec(lines[i])
    if (combinatorMatch && (combinatorMatch[0].startsWith('DurableFuture') || staticImports.has(combinatorMatch[1]))) {
      const openIdx = lineStarts[i] + combinatorMatch.index + combinatorMatch[0].length - 1
      const call = parseCallArgs(body, openIdx)
      const isAll = combinatorMatch[1] === 'allOf'
      const node: WorkflowNode = {
        id: nextId(isAll ? 'pall' : 'prace'),
        kind: isAll ? 'promiseAll' : 'promiseRace',
        label: combinatorMatch[1],
        sourceLine: absLine,
        noOperation: true,
      }
      if (call) {
        const taken = new Set<WorkflowNode>()
        const branches = call.args.flatMap((arg) => resolveCombinatorArg(arg, openIdx, taken))
        if (branches.length > 0) node.branches = branches
        removeTaken(taken)
        outer?.take(taken)
        // The arguments were read as branches, so do not scan them again line by line.
        i = Math.max(i, lineIdxAt(call.closeIdx))
      }
      nodes.push(node)
      continue
    }

    // Check for durable primitive calls
    let matched = false
    for (const contextName of contextNames) {
      if (matched) break
      for (const [method, info] of Object.entries(PRIMITIVES)) {
        const callPattern = new RegExp(`(?<![\\w$])${contextName}\\.${method}\\s*\\(`)
        const callMatch = callPattern.exec(lines[i])
        if (!callMatch) continue

        matched = true
        const openIdx = lineStarts[i] + callMatch.index + callMatch[0].length - 1
        const call = parseCallArgs(body, openIdx)
        const callText = call ? body.slice(openIdx, call.closeIdx + 1) : lines.slice(i, i + 15).join('\n')
        const nameArg = call?.args[0] ? nameFromArgText(call.args[0].text) : undefined

        const node: WorkflowNode = {
          id: nextId(info.idPrefix),
          kind: info.kind,
          label: nameArg ?? method.replace(/([A-Z])/g, ' $1').toLowerCase().trim(),
          sourceLine: absLine,
        }

        if (info.kind === 'invoke') {
          const fnMatch = line.match(/\.invoke(?:Async)?\s*\(\s*"[^"]*"\s*,\s*"([^"]+)"/)
            ?? line.match(/\.invoke(?:Async)?\s*\(\s*"([^"]+)"/)
          if (fnMatch) node.target = fnMatch[1]
          const config = extractJavaConfig(callText)
          if (config.tenantId) node.tenantId = config.tenantId
        }

        if ((info.kind === 'parallel' || info.kind === 'map') && call) {
          let endOffset = call.closeIdx
          if (info.kind === 'parallel') {
            const parallel = buildParallelBranches(i, callMatch.index, call)
            node.branches = parallel.branches
            endOffset = parallel.endOffset
          } else {
            // An item function with no durable operation draws no branch (DV-40).
            node.branches = buildMapBranches(call, openIdx).filter((branch) => hasOperation(branch.nodes))
          }
          const config = extractJavaConfig(callText)
          if (config.nestingType) node.nestingType = config.nestingType
          if (config.completionConfig) node.completionConfig = config.completionConfig
          if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
          // The arguments were read as branches, so do not scan them again line by line.
          i = Math.max(i, lineIdxAt(endOffset))
        } else if (info.kind === 'parallel' || info.kind === 'map') {
          node.branches = []
        }

        if (info.kind === 'runInChildContext') {
          const config = extractJavaConfig(callText)
          if (config.nestingType) node.nestingType = config.nestingType
          node.children = extractNestedLambdaNodes(
            body, lineStarts, i, method, helpers, visited, source, baseLineOffset
          )
        }

        if (info.kind === 'withRetry') {
          node.children = extractNestedLambdaNodes(
            body, lineStarts, i, method, helpers, visited, source, baseLineOffset
          )
        }

        if (info.kind === 'step') {
          const config = extractJavaConfig(callText)
          if (config.stepSemantics) node.stepSemantics = config.stepSemantics
          else if (config.semanticsExplicit) node.semanticsExplicit = true
          const opaque = hasOpaqueStepConfig(callText)
          if (opaque) node.semanticsExplicit = true
          if (opaque || /\.retryStrategy\s*\(/.test(callText)) node.retryExplicit = true
        }

        recordFuture(node, method, lineStarts[i] + callMatch.index, call)
        const ternary = ternaryAt(lineStarts[i] + callMatch.index)
        if (ternary) pushTernaryCondition(ternary, nodes)
        nodes.push(node)
        // What a step, wait strategy or condition check runs belongs to that operation: its checks
        // decide the operation's result, not the workflow's path. Child contexts were read above.
        if (call) i = Math.max(i, lineIdxAt(call.closeIdx))
        break
      }
    }

    // Check for helper method calls
    if (!matched) {
      // Check for static withRetry(ctx, ...) or instance ctx.withRetry(...)
      const withRetryStatic = new RegExp(`withRetry\\s*\\(\\s*(${contextNames.join('|')})`)
      const withRetryInstance = new RegExp(`(${contextNames.join('|')})\\s*\\.\\s*withRetry\\s*\\(`)
      if (withRetryStatic.test(line) || withRetryInstance.test(line)) {
        matched = true
        const searchText = lines.slice(i, i + 5).join(' ')
        const nameMatch = searchText.match(/(?:withRetry|\.withRetry)\s*\([^,]*,\s*"([^"]+)"/)
        const config = extractJavaConfig(lines.slice(i, i + 15).join(' '))
        nodes.push({
          id: nextId('retry'),
          kind: 'withRetry',
          label: nameMatch?.[1] ?? 'withRetry',
          nestingType: config.nestingType,
          sourceLine: absLine,
          children: extractNestedLambdaNodes(
            body, lineStarts, i, 'withRetry', helpers, visited, source, baseLineOffset
          ),
        })
      }
    }

    // A lambda that never touches the context (a retry or wait strategy, a predicate) is not workflow flow.
    if (!matched) {
      const lambdaHead = /(?:\([^()]*\)|\b[A-Za-z_]\w*)\s*->\s*\{$/.exec(line)
      if (lambdaHead && !/^(?:if|for|while|do|try)\b/.test(line)) {
        const braceIdx = lineStarts[i] + lines[i].lastIndexOf('{')
        const lambdaBody = extractJavaBlock(body, braceIdx + 1)
        const usesContext = new RegExp(`(?<![\\w$.])(?:${contextNames.join('|')})\\b`).test(lambdaBody)
        if (!usesContext) {
          i = lineIdxAt(braceIdx + 1 + lambdaBody.length)
          continue
        }
      }
    }

    if (!matched) {
      for (const [methodName, helper] of helpers) {
        if (callsMethod(line, methodName) && !visited.has(methodName) && visited.size < 5) {
          visited.add(methodName)
          const names = [...new Set([...(helper.contextParam ? [helper.contextParam] : []), ...contextNames])]
          const inlined = extractNodes(helper.body, names, helpers, visited, source, helper.line)
          nodes.push(...inlined)
          visited.delete(methodName)
        }
      }
    }
  }

  groupStartedTogether()
  return nodes
}

/**
 * Extract config-level flags from the text of a Java durable call.
 */
interface JavaConfigFlags {
  nestingType?: string
  completionConfig?: string
  stepSemantics?: string
  /** The call names its semantics, but the name is the default (at least once). */
  semanticsExplicit?: boolean
  tenantId?: string
  maxConcurrency?: number
}

function extractJavaConfig(searchText: string): JavaConfigFlags {
  const flags: JavaConfigFlags = {}

  const nesting = searchText.match(/\.nestingType\s*\(\s*NestingType\.(\w+)\s*\)/)
    ?? searchText.match(/\.isVirtual\s*\(\s*true\s*\)/)
  if (nesting) {
    flags.nestingType = nesting[1] ?? 'FLAT'
  }

  const completion = searchText.match(/\.completionConfig\s*\(\s*CompletionConfig\.(\w+)\(\s*\)/)
  if (completion) flags.completionConfig = completion[1].replace(/([A-Z])/g, ' $1').toLowerCase().trim()

  const semantics = searchText.match(/\.semanticsPerRetry\s*\(\s*StepSemantics\.(\w+)\s*\)/)
  if (semantics) {
    flags.stepSemantics = normalizeStepSemantics(semantics[1])
    if (!flags.stepSemantics) flags.semanticsExplicit = true
  }

  const tenant = searchText.match(/\.tenantId\s*\(\s*"([^"]+)"\s*\)/)
  if (tenant) flags.tenantId = tenant[1]

  const concurrency = searchText.match(/\.maxConcurrency\s*\(\s*(\d+)\s*\)/)
  if (concurrency) flags.maxConcurrency = Number(concurrency[1])

  return flags
}

/**
 * Does the step take a config the parser cannot read: a variable, or a `StepConfig` that is not
 * built in the call? Its semantics and retry strategy are unknown, so a handler default must not
 * fill them in. A trailing plain identifier counts too, because it may be a config or a handler.
 */
function hasOpaqueStepConfig(callText: string): boolean {
  return /\bStepConfig\b(?!\s*\.\s*builder)/.test(callText) || /,\s*[A-Za-z_]\w*\s*\)\s*;?\s*$/.test(callText.trim())
}

/** Short label for a default retry strategy argument: a preset or factory name, else "custom". */
function retryStrategyLabel(argText: string): string {
  const named = /^(?:RetryStrategies\s*\.\s*)?(?:Presets\s*\.\s*)?(\w+)\s*(?:\(|$)/.exec(argText)
  return named && !/^(?:RetryStrategies|Presets)$/.test(named[1]) ? named[1] : 'custom'
}

/**
 * Read `withDefaultStepSemantics(...)` and `withDefaultRetryStrategy(...)` from the
 * `DurableConfig.builder()` chains in the file (createConfiguration() or any helper).
 */
function extractHandlerDefaults(source: string): { stepSemantics?: string; retryStrategy?: string } {
  const defaults: { stepSemantics?: string; retryStrategy?: string } = {}
  for (const match of source.matchAll(/\bDurableConfig\s*\.\s*builder\s*\(/g)) {
    const open = match.index + match[0].length - 1
    const parsed = parseCallArgs(source, open)
    if (!parsed) continue
    for (const call of readCallChain(source, parsed.closeIdx).calls) {
      const arg = call.args[0]?.text
      if (!arg) continue
      if (call.name === 'withDefaultStepSemantics') defaults.stepSemantics = arg
      else if (call.name === 'withDefaultRetryStrategy') defaults.retryStrategy = retryStrategyLabel(arg)
    }
  }
  return defaults
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class JavaParser implements Parser {
  extensions = ['.java']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()
    consumedLines = new Set()

    const originalSource = readFileSync(filePath, 'utf-8')
    // Comments are blanked out so brackets inside them never confuse argument parsing.
    const source = stripJavaComments(originalSource)
    const fileName = basename(filePath, '.java')
    const name = options?.name ?? fileName

    const handler = extractHandlerBody(source)
    if (!handler) {
      throw new Error(`No DurableHandler subclass found in ${filePath}`)
    }

    const contextNames = findContextParam(source)
    const helpers = findHelperMethods(source, contextNames)
    methodIndex = indexMethods(source)

    const handlerOffset = handler.line
    const workflowNodes = extractNodes(handler.body, contextNames, helpers, new Set(), source, handlerOffset)

    // The End node points at the start of the final return, not at a closing line of it.
    const finalStatement = lastStatementStart(handler.body)
    const endsWithReturn = finalStatement !== -1 && /^(return|throw)\b/.test(handler.body.slice(finalStatement))
    const endLine = endsWithReturn
      ? handlerOffset + handler.body.slice(0, finalStatement).split('\n').length - 1
      : lastContentLine(handler.body, handlerOffset)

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
      sourceLine: endLine,
    }
    const allNodes = [startNode, ...workflowNodes, endNode]
    applyHandlerDefaults(allNodes, extractHandlerDefaults(source))
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    const otel = detectJavaOtel(originalSource, filePath)

    return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
  }
}
