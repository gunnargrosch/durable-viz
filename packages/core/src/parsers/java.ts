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
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, markRangeEnd, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import { parseCStyleLoopHead, cStyleLoopIterations, doWhileCondition } from './c-style-loops.js'
import { lastContentLine } from '../source-lines.js'
import { detectJavaOtel } from '../otel.js'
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

/** The node fields `markRangeEnd` sets, so a way out a branch ended itself keeps its own mark. */
const END_FIELDS = ['exits', 'throws', 'loopJump', 'elseReturns', 'elseJump', 'doneExits', 'doneJump'] as const

/**
 * The loops around the code being read, outermost first: the label of each one (`outer: for ...`), and
 * whether it is the callback of a `forEach`, where a `return` ends one pass (DV-62). A `continue outer`
 * or `break outer` counts the loops between it and the label (DV-52).
 */
let loopStack: Array<{ label?: string; callback?: boolean; region?: 'switch' | 'block' }> = []

/**
 * `loopStack` also holds the `switch` statements and labeled blocks around the code (`region`): a `break`
 * that leaves one is drawn with the shared jump (`breaksSwitch`, `breakable`), at any depth (DV-55, DV-52).
 * They are not loops: a labeled jump counts the loops between it and its label, and leaves the regions alone.
 */
const isLoopEntry = (entry: { region?: string }): boolean => entry.region === undefined

/** How many loops out the loop named `label` is: 0 for the innermost, also when no loop around has the label. */
function labelDepth(label: string): number {
  let loops = 0
  for (let index = loopStack.length - 1; index >= 0; index--) {
    if (!isLoopEntry(loopStack[index])) continue
    if (loopStack[index].label === label) return loops
    loops++
  }
  return 0
}

/** How many loops out the callback of the `forEach` around the code is: 0 for the innermost loop, or undefined when there is none. */
function callbackDepth(): number | undefined {
  let loops = 0
  for (let index = loopStack.length - 1; index >= 0; index--) {
    if (!isLoopEntry(loopStack[index])) continue
    if (loopStack[index].callback) return loops
    loops++
  }
  return undefined
}

/**
 * What a `break` (with `label`, or without) leaves: a loop, or a `switch` or labeled block (`regions` is how many
 * more such regions lie between the break and it). Undefined when nothing around the code is named.
 */
function breakTarget(label: string | undefined): { region: boolean; regions: number } | undefined {
  let regions = 0
  for (let index = loopStack.length - 1; index >= 0; index--) {
    const entry = loopStack[index]
    if (label === undefined ? entry.region !== 'block' : entry.label === label) {
      return { region: entry.region !== undefined, regions }
    }
    if (entry.region) regions++
  }
  return undefined
}

/** Conditions whose else path has no durable work and ends with a `throw` (DV-47). */
let elseThrows = new Set<WorkflowNode>()

/** Switch cases that run on into the next one: the edge from the last node of the case goes to the next case's first node (DV-55). */
let fallthroughs: Array<{ from: string; to: string }> = []

/**
 * An `if` with durable work whose else only throws, inside a try block, is a guard on the negated
 * condition that throws: the error goes to the catch clauses, not to End (DV-47).
 */
function throwInTry(list: WorkflowNode[]): void {
  for (const node of list) {
    if (!elseThrows.has(node) || node.kind !== 'condition' || node.thenExits || (node.thenSkip ?? 0) > 0) continue
    const label = `not (${node.condition})`
    node.label = label
    node.condition = label
    node.thenExits = true
    node.throws = true
    delete node.thenCount
    delete node.thenReturns
    delete node.elseReturns
    elseThrows.delete(node)
  }
}

/**
 * Remove the node at `index` from a flat list, and take it out of the count of every loop body, branch
 * and try block that holds it.
 */
function removeFlat(list: WorkflowNode[], index: number): void {
  for (let head = 0; head < index; head++) {
    const node = list[head]
    if (node.kind === 'loop') {
      const count = Math.max(node.bodyCount ?? 1, 1)
      if (index <= head + count) node.bodyCount = count - 1
    } else if (node.kind === 'condition' && !node.thenExits) {
      const thenCount = node.thenCount ?? 1
      const skip = node.thenSkip ?? 0
      if (index <= head + thenCount) node.thenCount = thenCount - 1
      else if (index <= head + thenCount + skip) node.thenSkip = skip - 1
    } else if (node.kind === 'try') {
      const block = Math.max(node.bodyCount ?? 1, 1)
      if (index <= head + block) {
        node.bodyCount = block - 1
      } else {
        let start = head + block + 1
        for (const clause of node.catches ?? []) {
          if (index >= start && index < start + clause.count) {
            clause.count--
            break
          }
          start += clause.count
        }
      }
    }
  }
  list.splice(index, 1)
}

/** Remove the nodes in `taken` from a flat list, and the loops and conditions that are left with nothing to run. */
function removeFromFlat(list: WorkflowNode[], taken: Set<WorkflowNode>): void {
  for (let k = list.length - 1; k >= 0; k--) {
    if (taken.has(list[k])) removeFlat(list, k)
  }
  for (let k = list.length - 1; k >= 0; k--) {
    const node = list[k]
    const emptyLoop = node.kind === 'loop' && node.bodyCount === 0
    const emptyCondition = node.kind === 'condition' && !node.thenExits && node.thenCount === 0 && !node.thenSkip
    if (emptyLoop || emptyCondition) {
      removeFlat(list, k)
      k = list.length
    }
  }
}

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

/** How a block ends: `exit` for `return` and `throw`, else the `continue` or `break` of a loop (DV-48). */
interface BlockEnd {
  end: 'exit' | 'continue' | 'break'
  /** The block ends with `throw`, which an enclosing try catches (DV-47). */
  throws?: boolean
  /** How many loops out a `continue outer` or `break outer` goes, when it names a loop that isn't the innermost (DV-52). */
  depth?: number
  /**
   * The `break` leaves a `switch` or a labeled block, not a loop (DV-55, DV-52): the graph sends it past the
   * whole region. Then `depth` is how many more switches and blocks out it goes.
   */
  leavesSwitch?: boolean
}

/**
 * How the last statement of a block ends it, or undefined. `continue` only counts inside a loop. A `break`
 * leaves the innermost loop or `switch`, or the region it names; one that ends a switch case and leaves
 * that switch (`caseEnd`) rejoins after it like any case, so it ends nothing.
 */
function trailingEnd(text: string, inLoop: boolean, caseEnd = false): BlockEnd | undefined {
  const start = lastStatementStart(text)
  if (start === -1) return undefined
  const statement = text.slice(start)
  if (/^return\b/.test(statement)) {
    // In a `forEach` callback a return ends one pass of the loop, as a `continue` does (DV-62).
    const pass = callbackDepth()
    return pass === undefined ? { end: 'exit' } : { end: 'continue', ...(pass > 0 ? { depth: pass } : {}) }
  }
  if (/^throw\b/.test(statement)) return { end: 'exit', throws: true }
  const jump = /^(continue|break)\b\s*(\w+)?\s*;?\s*$/.exec(statement)
  if (!jump) return undefined
  if (jump[1] === 'break') {
    const target = breakTarget(jump[2])
    if (target?.region) {
      if (caseEnd && target.regions === 0) return undefined
      return { end: 'break', leavesSwitch: true, ...(target.regions > 0 ? { depth: target.regions } : {}) }
    }
  }
  if (!inLoop) return undefined
  const depth = jump[2] ? labelDepth(jump[2]) : 0
  return { end: jump[1] as 'continue' | 'break', ...(depth > 0 ? { depth } : {}) }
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
function extractHandlerBody(source: string): {
  body: string
  line: number
  /** The text range of the handler class the method is in, and how many handler classes the file has. */
  handlerClass?: { start: number; end: number; nested: { start: number; end: number }[] }
  handlerClassCount: number
} | null {
  const classMatch = findDurableHandlerClass(source)
  if (!classMatch) return null

  const methodMatch = findHandleRequest(source)
  if (!methodMatch) return null

  const classes: { start: number; end: number }[] = []
  for (const found of source.matchAll(/class\s+\w+\s+extends\s+DurableHandler\s*</g)) {
    let depth = 1
    let cursor = found.index + found[0].length
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '<') depth++
      else if (source[cursor] === '>') depth--
      cursor++
    }
    const brace = source.indexOf('{', cursor)
    if (depth !== 0 || brace === -1) continue
    classes.push({ start: found.index, end: brace + 1 + extractJavaBlock(source, brace + 1).length })
  }
  const chosen = classes.find((range) => range.start < methodMatch.index && methodMatch.index < range.end) ?? classes[0]
  // Another handler class inside this one has its own config.
  const handlerClass = chosen && { ...chosen, nested: classes.filter((range) => range !== chosen && range.start > chosen.start && range.end <= chosen.end) }

  const startIdx = methodMatch.index + methodMatch.length
  return { body: extractJavaBlock(source, startIdx), line: lineAtOffset(source, startIdx), handlerClass, handlerClassCount: classes.length }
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

/** One `case` or `default` of a switch block, with the text range of its body (DV-55). */
interface SwitchArm {
  labels: string[]
  isDefault: boolean
  /** The arm is written `case X -> ...`. Otherwise it is `case X:` and runs on to the next label. */
  arrow: boolean
  /** Offset of the body in the switch block's text, and the offset just past it. */
  start: number
  end: number
}

/** Split `text` at the commas that are not inside brackets. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let from = 0
  const masked = maskLiterals(text)
  for (let index = 0; index < masked.length; index++) {
    const ch = masked[index]
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(from, index).trim())
      from = index + 1
    }
  }
  parts.push(text.slice(from).trim())
  return parts.filter(Boolean)
}

/**
 * Read the arms of a switch block, old style (`case 1: ... break;`, with labels that fall through
 * grouped) and arrow style (`case 1, 2 -> ...;`). Switch statements and switch expressions look the same here.
 */
function splitSwitchArms(text: string): SwitchArm[] {
  const masked = maskLiterals(text)
  const arms: SwitchArm[] = []
  let pendingLabels: string[] = []
  let pendingDefault = false
  const labelAt = (position: number): RegExpExecArray | null => /^(case|default)\b/.exec(masked.slice(position, position + 8))
  let position = 0
  while (position < masked.length) {
    const keyword = labelAt(position)
    if (!keyword) {
      position++
      continue
    }
    let cursor = position + keyword[0].length
    let depth = 0
    for (; cursor < masked.length; cursor++) {
      const ch = masked[cursor]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (depth === 0 && ((ch === ':' && masked[cursor + 1] !== ':' && masked[cursor - 1] !== ':') || (ch === '-' && masked[cursor + 1] === '>'))) break
    }
    if (cursor >= masked.length) break
    const arrow = masked[cursor] === '-'
    const labelText = text.slice(position + keyword[0].length, cursor).trim()
    const bodyStart = cursor + (arrow ? 2 : 1)
    const labels = splitTopLevel(labelText)
    const isDefault = keyword[1] === 'default' || labels.includes('default')
    const armLabels = labels.filter((label) => label !== 'default')
    let bodyEnd = bodyStart
    if (arrow) {
      let first = bodyStart
      while (first < masked.length && /\s/.test(masked[first])) first++
      let nesting = 0
      for (bodyEnd = first; bodyEnd < masked.length; bodyEnd++) {
        const ch = masked[bodyEnd]
        if (ch === '(' || ch === '[' || ch === '{') nesting++
        else if (ch === ')' || ch === ']' || ch === '}') {
          nesting--
          if (nesting === 0 && ch === '}' && masked[first] === '{') {
            bodyEnd++
            break
          }
        } else if (ch === ';' && nesting === 0) {
          bodyEnd++
          break
        }
      }
      arms.push({ labels: armLabels, isDefault, arrow, start: bodyStart, end: Math.min(bodyEnd, masked.length) })
      position = bodyEnd
      continue
    }
    // Old style: the body runs to the next label at the start of a statement.
    let nesting = 0
    let previous = ''
    for (bodyEnd = bodyStart; bodyEnd < masked.length; bodyEnd++) {
      const ch = masked[bodyEnd]
      if (nesting === 0 && (previous === '' || previous === ';' || previous === '}' || previous === ':')) {
        const next = labelAt(bodyEnd)
        if (next && (next[1] === 'case' || /^default\s*(?::|->)/.test(masked.slice(bodyEnd, bodyEnd + 20)))) break
      }
      if (ch === '(' || ch === '[' || ch === '{') nesting++
      else if (ch === ')' || ch === ']' || ch === '}') nesting--
      if (!/\s/.test(ch)) previous = ch
    }
    const empty = text.slice(bodyStart, bodyEnd).trim() === ''
    if (empty && bodyEnd < masked.length) {
      // `case 1: case 2:` share one body.
      pendingLabels.push(...armLabels)
      pendingDefault = pendingDefault || isDefault
    } else {
      arms.push({ labels: [...pendingLabels, ...armLabels], isDefault: pendingDefault || isDefault, arrow, start: bodyStart, end: bodyEnd })
      pendingLabels = []
      pendingDefault = false
    }
    position = bodyEnd
  }
  return arms
}

/**
 * Offsets in `text` where a statement starts that follows another statement on its line, on a line that also
 * holds an `if` that follows one: `work(); if (x) break; more();` gives the `if` and `more();`. The line scan
 * reads a statement at the start of a line, so these start lines of their own (the source line stays).
 */
function midLineStatementStarts(text: string): number[] {
  if (!/[;}]\s*if\b/.test(text)) return []
  const masked = maskLiterals(text)
  const starts: number[] = []
  let depth = 0
  let lineHasIf = false
  // An offset just after a statement that ends at depth 0, where the next one may start.
  const restStarts = (from: number): number => {
    let at = from
    while (at < masked.length && masked[at] !== '\n' && /\s/.test(masked[at])) at++
    return at >= masked.length || masked[at] === '\n' ? -1 : at
  }
  for (let index = 0; index < masked.length; index++) {
    const ch = masked[index]
    if (ch === '\n') {
      lineHasIf = false
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    if (depth !== 0) continue
    if (ch === ';' || ch === '}') {
      const next = restStarts(index + 1)
      if (next === -1) continue
      const rest = masked.slice(next, next + 8)
      if (/^(?:else|catch|finally)\b/.test(rest) || (ch === '}' && /^[;,)]/.test(rest))) continue
      if (/^if\b/.test(rest) && !lineHasIf) lineHasIf = true
      // The statements before the first mid-line `if` stay where they are: only the `if` and what follows it split.
      if (lineHasIf) {
        starts.push(next)
      }
    }
  }
  return starts
}

/** Split the head of a `for` at the semicolons that are not inside brackets, with the offset of each part. */
function splitSemicolons(text: string): Array<{ text: string; at: number }> {
  const masked = maskLiterals(text)
  const parts: Array<{ text: string; at: number }> = []
  let depth = 0
  let from = 0
  for (let index = 0; index < masked.length; index++) {
    const ch = masked[index]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ';' && depth === 0) {
      parts.push({ text: text.slice(from, index), at: from })
      from = index + 1
    }
  }
  parts.push({ text: text.slice(from), at: from })
  return parts
}

/** Whether a node, or a catch clause of it, leaves a switch or labeled block with a `break` (DV-55, DV-52). */
function leavesRegion(node: WorkflowNode): boolean {
  return node.breaksSwitch === true || (node.catches ?? []).some((clause) => clause.breaksSwitch === true)
}

/** The condition that is true when `condition` is false, as a label. */
function negatedCondition(condition: string): string {
  const text = condition.trim()
  const negated = /^!\s*([\w$.]+(?:\(\))?)$/.exec(text)
  if (negated) return negated[1]
  return /^[\w$.]+(?:\(\))?$/.test(text) ? `!${text}` : `!(${text})`
}

/**
 * Mark the region of a switch drawn as a chain, or of a labeled block, as `breakable` when a `break` inside it
 * leaves a region: its first node, covering the rest of the nodes (`breakSpan`), so the graph sends the
 * break past all of them. `from` is the first node of the region, after operations that run before it.
 * The graph looks for the region from the nodes after its first one, so a guard that starts the region can't
 * use it: one that leaves a region further out is left outside this one (`jumpDepth` less one), and one that
 * leaves this region becomes a condition on the nodes after it (`!x`), which the region then starts at.
 */
function markBreakable(flat: WorkflowNode[], from = 0): void {
  if (from >= flat.length || !flat.slice(from).some(leavesRegion)) return
  let head = from
  while (head < flat.length) {
    const guard = flat[head]
    if (!(guard.kind === 'condition' && guard.thenExits && guard.breaksSwitch && !guard.throws && !guard.thenCount)) break
    if (guard.jumpDepth) {
      guard.jumpDepth--
      if (guard.jumpDepth === 0) delete guard.jumpDepth
      head++
      continue
    }
    // Nothing follows it: both sides go the same way, so there is nothing to draw.
    if (head === flat.length - 1) {
      flat.splice(head, 1)
      return
    }
    const label = negatedCondition(guard.condition ?? guard.label)
    guard.label = label
    guard.condition = label
    guard.thenCount = flat.length - 1 - head
    delete guard.thenExits
    delete guard.loopJump
    delete guard.breaksSwitch
    break
  }
  if (head >= flat.length || !flat.slice(head).some(leavesRegion)) return
  const span = flat.length - 1 - head
  if (flat[head].breakable) {
    // Another region starts at this node. When it covers the same nodes, the two are one: a break that
    // leaves both goes one level less. One that covers fewer keeps the inner region, the outer one isn't drawn.
    if (flat[head].breakSpan === span || (flat[head].breakSpan === undefined && span === 0)) {
      for (const node of flat.slice(head)) {
        if (node.breaksSwitch && node.jumpDepth) {
          node.jumpDepth--
          if (node.jumpDepth === 0) delete node.jumpDepth
        }
      }
    }
    return
  }
  flat[head].breakable = true
  flat[head].breakSpan = span
}

/** The text of a condition for one `case` label: a value, `null`, or a type pattern. */
function switchLabelText(selector: string, label: string): string {
  const pattern = /^([A-Z][\w.]*(?:<[^>]*>)?)\s+(\w+)(?:\s+when\s+(.+))?$/.exec(label) ?? /^([A-Z][\w.]*)\s*\(.*\)(?:\s+when\s+(.+))?$/.exec(label)
  if (pattern) return `${selector} is ${label.replace(/\s+/g, ' ')}`
  return `${selector} == ${label.replace(/\s+/g, ' ')}`
}

type ClauseKind = 'if' | 'elif' | 'else' | 'catch'

interface Clause {
  kind: ClauseKind
  condition?: string
  nodes: WorkflowNode[]
  /** How the clause ends the run or the loop's turn, when its last statement is a return, throw, continue or break. */
  end?: BlockEnd
  /** Absolute source line of the clause header. */
  line: number
  /** Operations in the clause's condition, drawn before it (DV-59). They run when the earlier clauses did not match. */
  pre?: WorkflowNode[]
  /** A switch case with no `break` runs on into the first node of this later case (DV-55). */
  fallsInto?: Clause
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
  /** A future added to a list (`futures.add(ctx.stepAsync(...))`) in this block or one inside it (DV-58). */
  noteAdded(name: string, node: WorkflowNode, inLoop: boolean): void
}

/**
 * Extract durable primitive calls from a block of Java code. Code outside a loop (a child context, a
 * branch, a helper method) starts with no loops around it: a labeled jump there names a loop inside it.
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
  inSwitch = false,
): WorkflowNode[] {
  const saved = loopStack
  // Blocks inside a loop or a switch keep the loops and regions around them; a new context starts with none.
  if (!inLoop && !inSwitch) loopStack = []
  try {
    return extractNodesIn(body, contextNames, helpers, visited, source, baseLineOffset, outer, inLoop, inSwitch)
  } finally {
    loopStack = saved
  }
}

function extractNodesIn(
  body: string,
  contextNames: string[],
  helpers: Map<string, HelperMethod>,
  visited: Set<string>,
  source: string,
  baseLineOffset: number,
  outer?: FutureScope,
  inLoop = false,
  inSwitch = false,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []

  // The lines of `body`. A statement that follows another on its line and a later `if` starts a line of its own
  // (`work(); if (x) break; more();`), so the `if` is found and the line scan goes on after it. Every line keeps
  // the number of the source line it is on.
  const lineStarts: number[] = [0]
  const lineNos: number[] = [0]
  const splits = new Set(midLineStatementStarts(body))
  for (let at = 0, line = 0; at < body.length; at++) {
    if (body[at] === '\n') {
      line++
      lineStarts.push(at + 1)
      lineNos.push(line)
    } else if (splits.has(at)) {
      lineStarts.push(at)
      lineNos.push(line)
    }
  }
  const lines = lineStarts.map((start, index) => {
    const next = index + 1 < lineStarts.length ? lineStarts[index + 1] : body.length + 1
    return body.slice(start, next - 1 >= start && body[next - 1] === '\n' ? next - 1 : next)
  })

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
  const absLineAt = (charOffset: number): number => baseLineOffset + lineNos[lineIdxAt(charOffset)]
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

  /**
   * Read one statement without braces, as in `if (x) return y;` or `for (...) if (x) ctx.step(...);`.
   * A nested `if`, loop, `switch`, `try` or `do` is read whole. `end` is the offset of the last character.
   */
  const readStatementAt = (from: number): { text: string; start: number; end: number } | undefined => {
    const open = skipSpace(from)
    const end = statementEndAt(open)
    if (open >= body.length || body[open] === '{' || end === undefined) return undefined
    return { text: body.slice(open, end + 1), start: open, end }
  }

  /** Offset of the last character of the statement that starts at `from` (after blanks), if it can be read. */
  const statementEndAt = (from: number): number | undefined => {
    const pos = skipSpace(from)
    if (pos >= body.length) return undefined
    if (body[pos] === '{') return readBlockAt(pos)?.end
    const label = /^\w+\s*:(?!:)\s*/.exec(body.slice(pos, pos + 80))
    if (label && !/^(?:case|default)\b/.test(label[0]) && /^(?:for|while|do)\b/.test(body.slice(pos + label[0].length, pos + label[0].length + 6))) {
      return statementEndAt(pos + label[0].length)
    }
    const afterHead = (keyword: string): number | undefined => {
      if (!keywordAt(pos, keyword)) return undefined
      const open = skipSpace(pos + keyword.length)
      const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
      return head ? head.closeIdx + 1 : undefined
    }
    for (const keyword of ['for', 'while']) {
      const rest = afterHead(keyword)
      if (rest !== undefined) return statementEndAt(rest)
    }
    const ifRest = afterHead('if')
    if (ifRest !== undefined) {
      const inner = statementEndAt(ifRest)
      if (inner === undefined) return undefined
      const after = skipSpace(inner + 1)
      return keywordAt(after, 'else') ? (statementEndAt(after + 4) ?? inner) : inner
    }
    const switchRest = afterHead('switch')
    if (switchRest !== undefined) return readBlockAt(switchRest)?.end
    if (keywordAt(pos, 'do')) {
      const inner = statementEndAt(pos + 2)
      if (inner === undefined) return undefined
      const after = skipSpace(inner + 1)
      const head = keywordAt(after, 'while') ? parseCallArgs(body, skipSpace(after + 5)) : undefined
      return head ? skipSpace(head.closeIdx + 1) : inner
    }
    if (keywordAt(pos, 'try')) {
      let cursor = skipSpace(pos + 3)
      if (body[cursor] === '(') {
        const resources = parseCallArgs(body, cursor)
        if (!resources) return undefined
        cursor = resources.closeIdx + 1
      }
      let end = readBlockAt(cursor)?.end
      while (end !== undefined) {
        const next = skipSpace(end + 1)
        if (keywordAt(next, 'catch')) {
          const open = skipSpace(next + 5)
          const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
          const block = head ? readBlockAt(head.closeIdx + 1) : undefined
          if (!block) break
          end = block.end
        } else if (keywordAt(next, 'finally')) {
          end = readBlockAt(next + 7)?.end ?? end
          break
        } else break
      }
      return end
    }
    let depth = 0
    for (let cursor = pos; cursor < body.length; cursor++) {
      const literalEnd = skipLiteral(body, cursor)
      if (literalEnd !== cursor) {
        cursor = literalEnd - 1
        continue
      }
      const ch = body[cursor]
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth--
        if (depth < 0) return undefined
      } else if (ch === ';' && depth === 0) {
        return cursor
      }
    }
    return undefined
  }

  const blockNodes = (block: { text: string; start: number }, inSwitchCase = inSwitch): WorkflowNode[] =>
    extractNodes(block.text, contextNames, helpers, visited, source, absLineAt(block.start), blockScope(), inLoop, inSwitchCase)

  /** How a block ends the run or the loop's turn, by its last statement. */
  const endOf = (text: string): BlockEnd | undefined => trailingEnd(text, inLoop)

  /** The text of a condition with the durable calls in it cut down to their first argument, for a label. */
  const compactCalls = (text: string): string => {
    const pattern = new RegExp(`(?<![\\w$.])(?:${contextNames.join('|')})\\s*\\.\\s*(?:${Object.keys(PRIMITIVES).join('|')})\\s*\\(`, 'g')
    let out = ''
    let last = 0
    for (let found; (found = pattern.exec(text)) !== null;) {
      const open = found.index + found[0].length - 1
      const parsed = parseCallArgs(text, open)
      if (!parsed) break
      out += text.slice(last, open + 1) + (parsed.args[0]?.text ?? '') + ')'
      last = parsed.closeIdx + 1
      pattern.lastIndex = last
    }
    return (out + text.slice(last)).replace(/\s+/g, ' ').trim()
  }

  /** The durable operations a condition or a selector runs, read from its text. */
  const headNodesOf = (text: string, at: number): WorkflowNode[] => {
    if (!new RegExp(`(?<![\\w$.])(?:${contextNames.join('|')})\\s*\\.`).test(text)) return []
    return extractNodes(text, contextNames, helpers, visited, source, absLineAt(at), blockScope())
  }

  /** Read an if / else if / else chain whose `if` is the first thing on line `start`. */
  const readIfChain = (start: number): { clauses: Clause[]; endOffset: number; headNodes: WorkflowNode[] } | undefined => {
    const clauses: Clause[] = []
    let keywordPos = lineStarts[start] + lines[start].indexOf('if')
    let kind: ClauseKind = 'if'
    let endOffset = -1
    let headNodes: WorkflowNode[] = []

    for (;;) {
      const open = skipSpace(keywordPos + 2)
      const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
      const block = head ? (readBlockAt(head.closeIdx + 1) ?? readStatementAt(head.closeIdx + 1)) : undefined
      if (!head || !block) break
      const rawCondition = body.slice(open + 1, head.closeIdx)
      // The operations in the first condition run before the decision. Later conditions only run when
      // the earlier ones failed, so their operations stay with the text of their condition.
      let pre: WorkflowNode[] = []
      if (kind === 'if') headNodes = headNodesOf(rawCondition, open + 1)
      else pre = headNodesOf(rawCondition, open + 1)
      const condition = compactCalls(rawCondition)
      const end = endOf(block.text)
      clauses.push({
        kind,
        condition,
        nodes: blockNodes(block),
        ...(end ? { end } : {}),
        line: absLineAt(keywordPos),
        ...(pre.length > 0 ? { pre } : {}),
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
        const elseEnd = endOf(elseBlock.text)
        clauses.push({
          kind: 'else',
          nodes: blockNodes(elseBlock),
          ...(elseEnd ? { end: elseEnd } : {}),
          line: absLineAt(afterBlock),
        })
        endOffset = elseBlock.end
      }
      break
    }
    return clauses.length > 0 ? { clauses, endOffset, headNodes } : undefined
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

  /**
   * Read a `switch` statement or expression whose `switch` keyword is at `keywordOffset`. Each arm is a
   * clause of a chain of conditions, like the branches of an if / else if / else (DV-55).
   */
  const readSwitch = (keywordOffset: number, label?: string): { clauses: Clause[]; endOffset: number; headNodes: WorkflowNode[] } | undefined => {
    const open = skipSpace(keywordOffset + 6)
    const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
    const block = head ? readBlockAt(head.closeIdx + 1) : undefined
    if (!head || !block) return undefined
    const selectorText = body.slice(open + 1, head.closeIdx)
    const headNodes = headNodesOf(selectorText, open + 1)
    const selector = compactCalls(selectorText)
    const clauses: Clause[] = []
    const inSource: Array<{ clause: Clause; text: string; arrow: boolean }> = []
    loopStack.push({ label, region: 'switch' })
    try {
      for (const arm of splitSwitchArms(block.text)) {
        let bodyStart = arm.start
        let bodyEnd = arm.end
        // A block body `-> { ... }` is read without its braces.
        const first = block.text.slice(bodyStart, bodyEnd).search(/\S/)
        if (arm.arrow && first !== -1 && block.text[bodyStart + first] === '{') {
          bodyStart += first + 1
          bodyEnd = block.text.lastIndexOf('}', bodyEnd)
        }
        const text = block.text.slice(bodyStart, bodyEnd)
        const absStart = block.start + bodyStart
        const nodes = extractNodes(text, contextNames, helpers, visited, source, absLineAt(absStart), blockScope(), inLoop, true)
        const end = trailingEnd(text, inLoop, true)
        const armLine = absLineAt(block.start + arm.start)
        const condition = arm.isDefault ? undefined : arm.labels.map((label) => switchLabelText(selector, label)).join(' or ')
        const clause: Clause = {
          kind: arm.isDefault ? 'else' : clauses.some((clause) => clause.kind !== 'else') ? 'elif' : 'if',
          ...(condition !== undefined ? { condition } : {}),
          nodes,
          ...(end ? { end } : {}),
          line: armLine,
        }
        clauses.push(clause)
        inSource.push({ clause, text, arrow: arm.arrow })
      }
    } finally {
      loopStack.pop()
    }
    // A case that ends with none of `break`, `continue`, `return` and `throw` runs on into the next one. Only a
    // case whose last statement is a plain one is drawn that way: one that ends with an `if`, loop or try has
    // several ways to fall off its end, and stays at the switch's end.
    const plain = (entry: { text: string; arrow: boolean }): boolean => {
      if (entry.arrow) return false
      const last = lastStatementStart(entry.text)
      return last === -1 || !/^(?:return|throw|break|continue|yield|if|for|while|do|try|switch|synchronized)\b|^\{/.test(entry.text.slice(last))
    }
    inSource.forEach((entry, index) => {
      if (entry.clause.end || entry.clause.nodes.length === 0 || !plain(entry)) return
      for (const later of inSource.slice(index + 1)) {
        if (later.clause.nodes.length > 0) {
          entry.clause.fallsInto = later.clause
          return
        }
        // A case with no durable work in between runs on too, or its own end decides.
        if (later.clause.end || !plain(later)) return
      }
    })
    // A default that is not last still matches only what the cases don't.
    clauses.sort((a, b) => Number(a.kind === 'else') - Number(b.kind === 'else'))
    return { clauses, endOffset: block.end, headNodes }
  }

  /** Read a try block with its catch clauses and optional finally block, starting on line `start`. */
  const readTryChain = (start: number): {
    tryNodes: WorkflowNode[]
    tryEnd?: BlockEnd
    catches: Clause[]
    finallyNodes: WorkflowNode[]
    /** How the finally block itself ends: a `return` or `throw` in it overrides the way the paths leave. */
    finallyEnd?: BlockEnd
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
        contextNames, helpers, visited, source, absLineAt(resourceStart), blockScope(), inLoop, inSwitch,
      )
      : blockNodes(tryBlock)
    const catches: Clause[] = []
    let finallyNodes: WorkflowNode[] = []
    let finallyBlock: { text: string; start: number } | undefined
    let endOffset = tryBlock.end
    for (;;) {
      const next = skipSpace(endOffset + 1)
      if (keywordAt(next, 'catch')) {
        const open = skipSpace(next + 5)
        const head = body[open] === '(' ? parseCallArgs(body, open) : undefined
        const block = head ? readBlockAt(head.closeIdx + 1) : undefined
        if (!head || !block) break
        const catchEnd = endOf(block.text)
        catches.push({
          kind: 'catch',
          condition: catchLabel(body.slice(open + 1, head.closeIdx)),
          nodes: blockNodes(block),
          ...(catchEnd ? { end: catchEnd } : {}),
          line: absLineAt(next),
        })
        endOffset = block.end
        continue
      }
      if (keywordAt(next, 'finally')) {
        const block = readBlockAt(next + 7)
        if (block) {
          finallyBlock = block
          finallyNodes = blockNodes(block)
          endOffset = block.end
        }
      }
      break
    }
    const tryBlockEnd = endOf(tryBlock.text)
    const finallyEnd = finallyBlock && finallyNodes.length > 0 ? endOf(finallyBlock.text) : undefined
    return {
      tryNodes,
      ...(tryBlockEnd ? { tryEnd: tryBlockEnd } : {}),
      catches,
      finallyNodes,
      ...(finallyEnd ? { finallyEnd } : {}),
      endOffset,
    }
  }

  /**
   * Mark the way out of a branch, a try block or a catch clause that ends with `return`, `throw`,
   * `continue` or `break` (DV-48). Every way out of its last unit is marked, and a way out the branch
   * already ended itself keeps its own mark. A `continue` or `break` of an outer loop carries how many
   * loops out it goes (`jumpDepth`, DV-52).
   */
  const markEnd = (list: WorkflowNode[], end: BlockEnd): void => {
    const before = new Map<WorkflowNode, Record<string, unknown>>()
    for (const node of list) before.set(node, Object.fromEntries([...END_FIELDS, 'jumpDepth'].map((field) => [field, (node as unknown as Record<string, unknown>)[field]])))
    const clauseJumps = new Map<TryCatch, string | undefined>()
    for (const node of list) for (const clause of node.catches ?? []) clauseJumps.set(clause, clause.loopJump)
    markRangeEnd(list, end.end, end.throws === true, end.depth ?? 0)
    for (const node of list) {
      const was = before.get(node) as Record<string, unknown>
      const fields = node as unknown as Record<string, unknown>
      let kept = false
      let changed = false
      for (const field of END_FIELDS) {
        if (was[field] !== undefined && node[field] !== was[field]) {
          fields[field] = was[field]
          kept = true
        } else if (node[field] !== was[field] && (field === 'loopJump' || field === 'elseJump' || field === 'doneJump')) {
          changed = true
        }
      }
      // The depth belongs to the jump it was set for.
      if (kept && node.jumpDepth !== was.jumpDepth) {
        if (was.jumpDepth === undefined) delete node.jumpDepth
        else node.jumpDepth = was.jumpDepth as number
      }
      // A break that leaves a switch or a labeled block is sent past the region by the graph (DV-55).
      if (changed && end.leavesSwitch) node.breaksSwitch = true
      for (const clause of node.catches ?? []) {
        if (end.leavesSwitch && clause.loopJump !== clauseJumps.get(clause)) clause.breaksSwitch = true
      }
    }
  }

  /** A guard clause that jumps, or throws: the decision itself ends the branch. */
  const markGuard = (cond: WorkflowNode, end: BlockEnd): void => {
    if (end.end !== 'exit') {
      cond.loopJump = end.end
      if (end.depth) cond.jumpDepth = end.depth
      if (end.leavesSwitch) cond.breaksSwitch = true
    }
    if (end.throws) cond.throws = true
  }

  /**
   * Turn a clause chain into flat nodes. A condition node is followed by its
   * body. A body that does not return skips the later clauses via `thenSkip`.
   */
  const emitClauseChain = (chain: Clause[], headNodes: WorkflowNode[] = []): WorkflowNode[] => {
    const guarded = chain.filter((clause) => clause.kind !== 'else')
    // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
    const isGuard = (clause: Clause) => clause.kind !== 'else' && clause.nodes.length === 0 && clause.end !== undefined
    const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
    // A clause before the else that does nothing still catches its own cases, so the else isn't its "no" side.
    const skipsCases = guarded.some((clause) => clause.nodes.length === 0 && !isGuard(clause))
    const segments: { pre: WorkflowNode[]; cond?: WorkflowNode; nodes: WorkflowNode[]; end?: BlockEnd }[] = []
    let elseEnd: BlockEnd | undefined

    for (const clause of chain) {
      if (isGuard(clause)) {
        const label = clause.condition ?? ''
        const cond: WorkflowNode = { id: nextId('cond'), kind: 'condition', label, condition: label, thenExits: true, sourceLine: clause.line }
        markGuard(cond, clause.end as BlockEnd)
        segments.push({ pre: clause.pre ?? [], cond, nodes: [], end: clause.end })
        continue
      }
      if (clause.nodes.length === 0) {
        // An else without durable calls that ends the run or the loop's turn sends the "no" path there.
        if (clause.kind === 'else' && clause.end) elseEnd = clause.end
        // A condition that holds operations still draws them, though nothing follows it.
        if (clause.pre && clause.pre.length > 0) segments.push({ pre: clause.pre, nodes: [] })
        continue
      }
      if (clause.kind === 'else' && hasCondition && !skipsCases) {
        segments.push({ pre: [], nodes: clause.nodes, end: clause.end })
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
          // A branch that continues or breaks jumps on its own, so it doesn't end the run.
          thenReturns: clause.end !== undefined && clause.end.end === 'exit',
          sourceLine: clause.line,
        },
        nodes: clause.nodes,
        end: clause.end,
      })
    }

    const out: WorkflowNode[] = [...headNodes]
    segments.forEach((segment, index) => {
      if (segment.cond && !segment.end) {
        const skip = segments
          .slice(index + 1)
          .reduce((sum, later) => sum + later.pre.length + (later.cond ? 1 : 0) + later.nodes.length, 0)
        if (skip > 0) segment.cond.thenSkip = skip
      }
      out.push(...segment.pre)
      if (segment.cond) out.push(segment.cond)
      out.push(...segment.nodes)
      if (segment.end && segment.nodes.length > 0) markEnd(segment.nodes, segment.end)
    })
    if (elseEnd) {
      const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
      if (lastCond) {
        if (elseEnd.end === 'exit') {
          lastCond.elseReturns = true
          if (elseEnd.throws) elseThrows.add(lastCond)
        } else {
          lastCond.elseJump = elseEnd.end
          if (elseEnd.leavesSwitch) lastCond.breaksSwitch = true
          if (elseEnd.depth) lastCond.jumpDepth = elseEnd.depth
        }
      }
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

  /** Ranges of the loops in this body: the statement a `for` or `while` runs, the body of a `do`, a `forEach` lambda. */
  let loopRanges: Array<[number, number]> | undefined
  /** Whether a loop in this body holds the offset `inner` but not the offset `outer`. */
  const loopBetween = (outerOffset: number, inner: number): boolean => {
    if (!loopRanges) {
      loopRanges = []
      const masked = maskLiterals(body)
      for (const found of masked.matchAll(/(?<![\w$.])(?:for|while)\s*\(/g)) {
        const head = parseCallArgs(body, found.index + found[0].length - 1)
        const end = head ? statementEndAt(head.closeIdx + 1) : undefined
        if (head && end !== undefined) loopRanges.push([head.closeIdx + 1, end])
      }
      for (const found of masked.matchAll(/(?<![\w$.])do(?![\w$])/g)) {
        const end = statementEndAt(found.index)
        if (end !== undefined) loopRanges.push([found.index, end])
      }
      for (const found of masked.matchAll(/\.\s*forEach\s*\(/g)) {
        const call = parseCallArgs(body, found.index + found[0].length - 1)
        if (call) loopRanges.push([found.index, call.closeIdx])
      }
    }
    return loopRanges.some(([from, to]) => inner >= from && inner <= to && !(outerOffset >= from && outerOffset <= to))
  }

  const buildParallelBranch = (args: CallArg[], callOffset: number, dynamic = false): WorkflowBranch => {
    const callLine = absLineAt(callOffset)
    const name = (args[0] && nameFromArgText(args[0].text)) || 'branch'
    const functionArg = findFunctionArg(args)
    const resolved = functionArg ? resolveFunctionArg(functionArg, callLine) : undefined
    const branchNodes = resolved?.nodes ?? []
    return {
      name,
      dynamic,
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
    const parallelOffset = lineStarts[lineIdx] + matchIndex
    const chain = readCallChain(body, call.closeIdx)
    for (const chained of chain.calls) {
      if (chained.name === 'branch') branches.push(buildParallelBranch(chained.args, chained.dotIdx, loopBetween(parallelOffset, chained.dotIdx)))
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
        branches.push(buildParallelBranch(parsed.args, match.index, loopBetween(parallelOffset, match.index)))
        const later = readCallChain(body, parsed.closeIdx)
        for (const chained of later.calls) {
          if (chained.name === 'branch') branches.push(buildParallelBranch(chained.args, chained.dotIdx, loopBetween(parallelOffset, chained.dotIdx)))
        }
        for (let consumed = lineIdxAt(match.index); consumed <= lineIdxAt(later.endIdx); consumed++) {
          consumedLines.add(baseLineOffset + lineNos[consumed])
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
  /** Where each node's statement starts in this body, to tell which operations run between two points. */
  const nodeOffsets = new Map<WorkflowNode, number>()
  let stampOffset = 0
  const stampNodes = (): void => {
    for (const node of nodes) if (!nodeOffsets.has(node)) nodeOffsets.set(node, stampOffset)
  }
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
    noteAdded,
  })

  const removeTaken = (taken: Set<WorkflowNode>): void => removeFromFlat(nodes, taken)

  // Futures added to a list, as in `futures.add(ctx.stepAsync(...))`, so a later allOf / anyOf over the
  // list can take them. The call may sit in a loop body, which is read as a block of its own.
  const addedLists = new Map<string, { nodes: WorkflowNode[]; inLoop: boolean }>()
  const noteAdded = (name: string, node: WorkflowNode, addedInLoop: boolean): void => {
    const entry = addedLists.get(name) ?? { nodes: [], inLoop: false }
    entry.nodes.push(node)
    entry.inLoop = entry.inLoop || addedInLoop
    addedLists.set(name, entry)
    outer?.noteAdded(name, node, addedInLoop)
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
    const added = /(?<![\w$.])([A-Za-z_]\w*)\s*\.\s*add\s*\(\s*$/.exec(before)
    if (added) {
      noteAdded(added[1], node, inLoop || loopBetween(0, matchOffset))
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
   * DV-3, DV-50: an `*Async` call starts its operation at the call, and `.get()` only waits for it.
   * Futures whose spans (from the start to their own `.get()`) overlap, directly or through another
   * one, run at the same time, so they are drawn like a combinator's branches, at the position of the
   * first start. The group closes at the last `.get()` of its members. A start counts when `.get()` is
   * the first use of its variable and sits at the top of this block, not in a branch, a loop, a try or
   * a lambda, and no condition, loop or try sits between two starts. The other operations between the
   * first start and the last `.get()` run while the group runs, and are drawn as one more branch.
   * One start with operations before its `.get()` is a group of two branches (DV-68); with nothing in
   * between, or only after a condition, loop or try, it stays a plain node.
   */
  const groupStartedTogether = (): void => {
    if (futureStarts.length < 1) return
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
      let lastAwait = eligible[from].awaitAt
      for (let next = from + 1; next < eligible.length && eligible[next].offset < lastAwait && !controlBetween(nodes, group[group.length - 1].node, eligible[next].node); next++) {
        group.push(eligible[next])
        lastAwait = Math.max(lastAwait, eligible[next].awaitAt)
      }
      from += group.length
      // An earlier group may have taken a member as work in between.
      if (group.some((entry) => !nodes.includes(entry.node))) continue

      const members = group.map((entry) => entry.node)
      const firstStart = group[0].offset
      // The operations (with the conditions and loops around them) that run between the first start and
      // the last wait, and are not members.
      let inBetween = nodes.filter((node) => {
        const position = nodeOffsets.get(node) ?? -1
        return !members.includes(node) && position > firstStart && position < lastAwait
      })
      if (group.length < 2) {
        // One start: the work before its await joins it, but not across a condition, loop or try (DV-68).
        const control = inBetween.findIndex((node) => node.kind === 'condition' || node.kind === 'loop' || node.kind === 'try')
        if (control >= 0) inBetween = inBetween.slice(0, control)
        if (!hasOperation(inBetween)) continue
      }
      const at = nodes.indexOf(members[0])
      const branches: WorkflowBranch[] = members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] }))
      if (hasOperation(inBetween)) {
        const named = inBetween.find((node) => hasOperation([node])) ?? inBetween[0]
        branches.push({ name: named.label, dynamic: false, nodes: inBetween })
      }
      const together: WorkflowNode = {
        id: nextId('pall'),
        kind: 'promiseAll',
        label: 'started together',
        noOperation: true,
        startedTogether: true,
        sourceLine: members[0].sourceLine,
        branches,
      }
      const taken = new Set<WorkflowNode>([...members, ...(hasOperation(inBetween) ? inBetween : [])])
      nodes.splice(at, 0, together)
      for (let k = nodes.length - 1; k >= 0; k--) {
        if (taken.has(nodes[k])) nodes.splice(k, 1)
      }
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
      const added = addedLists.get(text)
      if (added) {
        for (const node of added.nodes) taken.add(node)
        return [{ name: added.nodes[0].label, dynamic: added.inLoop, nodes: added.nodes }]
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

  /**
   * When the operation at `callOffset` is the right side of `&&` or `||` (`ok && ctx.step(...)`), it runs
   * only sometimes: the condition it depends on as text, and the statement it belongs to (DV-53).
   * `a || ctx.step(...)` runs when `a` is false.
   */
  const shortCircuitAt = (callOffset: number): { condition: string; line: number } | undefined => {
    const statementStart = Math.max(
      body.lastIndexOf(';', callOffset - 1),
      body.lastIndexOf('{', callOffset - 1),
      body.lastIndexOf('}', callOffset - 1),
    ) + 1
    // The brackets still open at the call, innermost first, then the statement itself.
    const open: number[] = []
    for (let cursor = statementStart; cursor < callOffset; cursor++) {
      const literalEnd = skipLiteral(body, cursor)
      if (literalEnd !== cursor) {
        cursor = literalEnd - 1
        continue
      }
      const ch = body[cursor]
      if (ch === '(' || ch === '[' || ch === '{') open.push(cursor + 1)
      else if (ch === ')' || ch === ']' || ch === '}') open.pop()
    }
    const firstCode = statementStart + (body.slice(statementStart).length - body.slice(statementStart).trimStart().length)
    for (const groupStart of [...open.reverse(), statementStart]) {
      // Operands at the top level of this group, cut at a comma, an arrow, an assignment, or a ternary.
      let nesting = 0
      let operandStart = groupStart
      const cuts: { at: number; op: '&&' | '||' }[] = []
      for (let cursor = groupStart; cursor < callOffset; cursor++) {
        const literalEnd = skipLiteral(body, cursor)
        if (literalEnd !== cursor) {
          cursor = literalEnd - 1
          continue
        }
        const ch = body[cursor]
        const pair = body.slice(cursor, cursor + 2)
        if (ch === '(' || ch === '[' || ch === '{') nesting++
        else if (ch === ')' || ch === ']' || ch === '}') nesting--
        else if (nesting !== 0) continue
        else if (pair === '&&' || pair === '||') {
          cuts.push({ at: cursor, op: pair })
          cursor++
        } else if (ch === ',' || pair === '->' || ch === '?' || (ch === ':' && body[cursor + 1] !== ':' && body[cursor - 1] !== ':')
          || (ch === '=' && !/[=!<>]/.test(body[cursor - 1] ?? '') && body[cursor + 1] !== '=')) {
          cuts.length = 0
          operandStart = cursor + (pair === '->' ? 2 : 1)
          if (pair === '->') cursor++
        }
      }
      if (cuts.length === 0) continue
      const operand = (from: number, to: number): string =>
        compactCalls(body.slice(from, to).replace(/^\s*(?:return|yield)\b/, '').trim())
      const lastOr = [...cuts].reverse().find((cut) => cut.op === '||')
      const parts: string[] = []
      let conjunctFrom = operandStart
      if (lastOr) {
        const before = operand(operandStart, lastOr.at)
        if (before) parts.push(`not (${before})`)
        conjunctFrom = lastOr.at + 2
      }
      let from = conjunctFrom
      for (const cut of cuts.filter((candidate) => candidate.at > (lastOr?.at ?? -1))) {
        const text = operand(from, cut.at)
        if (text) parts.push(text)
        from = cut.at + 2
      }
      if (parts.length === 0) continue
      return { condition: parts.join(' and '), line: absLineAt(firstCode) }
    }
    return undefined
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
    // Nodes the previous statement added start where that statement did.
    stampNodes()
    stampOffset = lineStarts[i]
    const line = lines[i].trim()
    const absLine = baseLineOffset + lineNos[i]

    // Skip comments, empty lines and the branch calls already read for a parallel node
    if (line === '' || consumedLines.has(absLine)) continue

    // A labeled block (`blk: { ... break blk; ... }`, the label on this line or the one before): a `break blk` at
    // any depth leaves it through the shared jump, as a `break` leaves a switch (DV-52).
    const blockLabel = /^(\w+)\s*:(?!:)\s*\{/.exec(line) ?? (/^(\w+)\s*:\s*$/.test(line) && /^\s*\{/.test(lines[i + 1] ?? '') ? /^(\w+)/.exec(line) : null)
    if (blockLabel && !/^(?:case|default)$/.test(blockLabel[1])) {
      const block = readBlockAt(lineStarts[i] + lines[i].indexOf(':', lines[i].indexOf(blockLabel[1])) + 1)
      if (block && new RegExp(`\\bbreak\\s+${blockLabel[1]}\\b`).test(block.text)) {
        loopStack.push({ label: blockLabel[1], region: 'block' })
        try {
          const read = extractNodes(block.text, contextNames, helpers, visited, source, absLineAt(block.start), blockScope(), inLoop, true)
          markBreakable(read)
          nodes.push(...read)
        } finally {
          loopStack.pop()
        }
        i = lineIdxAt(block.end)
        continue
      }
    }

    // if / else if / else chains
    if (/^if\s*\(/.test(line)) {
      const chain = readIfChain(i)
      if (chain) {
        nodes.push(...emitClauseChain(chain.clauses, chain.headNodes))
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = lineIdxAt(chain.endOffset)
        continue
      }
    }

    // try / catch / finally: a try with durable work is a try node holding the block, with one error
    // edge per catch clause (DV-38). The finally block is drawn once, after the clauses (`finallyCount`):
    // a return or throw in the block or a catch goes through it before the run ends (DV-60).
    if (/^try\s*[({]/.test(line)) {
      const chain = readTryChain(i)
      if (chain) {
        const finallyNodes = chain.finallyNodes
        const hasFinally = finallyNodes.length > 0
        const finallyCount = hasFinally ? { finallyCount: finallyNodes.length } : {}
        const blockEnd = chain.tryEnd
        // A finally that ends with `return` or `throw` overrides the path: its last unit ends the run on every path.
        const finallyEnd = chain.finallyEnd
        const markFinally = (): void => {
          if (finallyEnd?.leavesSwitch) markEnd(finallyNodes, finallyEnd)
          else if (finallyEnd) markRangeEnd(finallyNodes, finallyEnd.end, finallyEnd.throws === true, finallyEnd.depth ?? 0)
        }
        if (chain.tryNodes.length === 0) {
          // A try with no durable work has no error path to draw. A catch that does durable work
          // still is a decision, so it stays an "on <types>" condition.
          const withWork = chain.catches
            .filter((clause) => clause.nodes.length > 0)
            .map((clause) => ({ ...clause, condition: `on ${clause.condition}` }))
          // Every path ends the same way: the try block and all catch clauses.
          const allEnd = blockEnd !== undefined && chain.catches.every((clause) => clause.end !== undefined && clause.end.end === blockEnd.end)
          if (!hasFinally) {
            nodes.push(...emitClauseChain(withWork))
          } else if (allEnd || withWork.length === 0) {
            // With no try node to carry `finallyCount` the paths meet at the finally block, drawn once,
            // which ends the run when the try block does (a return in the block goes through it).
            for (const clause of withWork) if (allEnd) clause.end = undefined
            nodes.push(...emitClauseChain(withWork), ...finallyNodes)
            if (finallyEnd) markFinally()
            else if (blockEnd && (allEnd || chain.catches.length === 0)) markEnd(finallyNodes, blockEnd)
          } else {
            // The paths leave differently. With no try block to group, a try node (`catches: []`) holds the "on error"
            // conditions and the catch nodes as its block, and the "no" side of the last condition is the try block
            // that ran without error. One finally, drawn once (DV-60).
            const paths = emitClauseChain(withWork)
            const last = [...paths].reverse().find((node) => node.kind === 'condition')
            if (last && blockEnd) {
              if (blockEnd.end === 'exit') {
                last.elseReturns = true
                if (blockEnd.throws) last.elseThrows = true
              } else {
                last.elseJump = blockEnd.end
                if (blockEnd.leavesSwitch) last.breaksSwitch = true
                if (blockEnd.depth) last.jumpDepth = blockEnd.depth
              }
            }
            markFinally()
            nodes.push({
              id: nextId('try'),
              kind: 'try',
              label: 'try',
              bodyCount: paths.length,
              catches: [],
              ...finallyCount,
              sourceLine: absLine,
            }, ...paths, ...finallyNodes)
          }
        } else {
          const caught = chain.catches.length > 0
          // A try with no catch clause catches nothing. It gets a try node only to send a return or throw
          // before the end of the block through its finally block; otherwise its block and finally just follow.
          const leaves = caught || (hasFinally && chain.tryNodes.some((node) => node.exits || node.thenExits || node.elseReturns || elseThrows.has(node)))
          if (leaves) {
            // The block ends the run (or the loop's turn) when its last statement is a jump. A throw
            // at its end goes to this try's own catch clauses.
            if (blockEnd) markEnd(chain.tryNodes, blockEnd)
            // An else that only throws, inside the block, goes to the catch clauses too.
            throwInTry(chain.tryNodes)
            const catchNodes: WorkflowNode[] = []
            const clauses: TryCatch[] = chain.catches.map((clause) => {
              const entry: TryCatch = { label: clause.condition ?? 'error', count: clause.nodes.length, sourceLine: clause.line }
              if (clause.end) {
                if (clause.nodes.length > 0) markEnd(clause.nodes, clause.end)
                else if (clause.end.end === 'exit') {
                  entry.exits = true
                  if (clause.end.throws) entry.throws = true
                } else {
                  entry.loopJump = clause.end.end
                  if (clause.end.leavesSwitch) entry.breaksSwitch = true
                  if (clause.end.depth) entry.jumpDepth = clause.end.depth
                }
              }
              catchNodes.push(...clause.nodes)
              return entry
            })
            markFinally()
            nodes.push(
              {
                id: nextId('try'),
                kind: 'try',
                label: 'try',
                bodyCount: chain.tryNodes.length,
                catches: clauses,
                ...finallyCount,
                sourceLine: absLine,
              },
              ...chain.tryNodes,
              ...catchNodes,
              ...finallyNodes,
            )
          } else {
            // The block runs on into the finally block: an end at the very end of the block ends the run after it.
            const flat = [...chain.tryNodes, ...finallyNodes]
            if (finallyEnd) markFinally()
            else if (blockEnd) markEnd(flat, blockEnd)
            nodes.push(...flat)
          }
        }
        i = lineIdxAt(chain.endOffset)
        continue
      }
    }

    // switch statements and expressions: one condition per case, in order (DV-55).
    const switchAt = /(?<![\w$.])switch\s*\(/.exec(lines[i])
    // A label on the switch (`sw: switch ...`, on this line or the one before) is what `break sw` names (DV-52).
    const switchLabelHere = switchAt ? /^\s*(\w+)\s*:(?!:)\s*/.exec(lines[i].slice(0, switchAt.index)) : null
    if (switchAt && /^\s*(?:(?:return|yield)\s+|(?:[\w$<>[\],.?\s]+\s+)?[\w$.]+\s*=\s*)?$/.test(lines[i].slice(switchLabelHere ? switchLabelHere[0].length : 0, switchAt.index))) {
      const switchName = switchLabelHere?.[1] ?? (i > 0 ? /^\s*(\w+)\s*:\s*$/.exec(lines[i - 1])?.[1] : undefined)
      const chain = readSwitch(lineStarts[i] + switchAt.index, switchName)
      if (chain) {
        const flat = emitClauseChain(chain.clauses, chain.headNodes)
        // Only `if (x) break` guards and the conditions around them, none leaving an outer region: nothing to draw.
        const onlyBreaks = flat.length > 0 && flat.every((node) => node.kind === 'condition' && !node.exits && !node.elseReturns && !node.elseJump
          && node.jumpDepth === undefined && !elseThrows.has(node) && (node.thenExits ? node.breaksSwitch === true && !node.throws : true))
        if (!onlyBreaks) {
          markBreakable(flat, chain.headNodes.length)
          nodes.push(...flat)
        }
        for (const clause of chain.clauses) {
          const target = clause.fallsInto?.nodes[0]
          const last = clause.nodes[clause.nodes.length - 1]
          // A case whose nodes hold a condition, loop or try has more ways off its end: it stays at the switch's end.
          if (target && last && !clause.nodes.some((node) => node.kind === 'condition' || node.kind === 'loop' || node.kind === 'try') && !last.branches) {
            fallthroughs.push({ from: last.id, to: target.id })
          }
        }
        i = lineIdxAt(chain.endOffset)
        continue
      }
    }

    // for / foreach / while / do-while → loop node followed by the loop body. The body is a block
    // (its brace on this line or the next) or one statement with no braces (DV-62).
    const loopHead = parseCStyleLoopHead(line)
    if (loopHead) {
      const keywordAtLine = loopHead.keyword === 'do'
        ? lines[i].search(/(?<![\w$])do(?![\w$])/)
        : lines[i].search(new RegExp(`(?<![\\w$])${loopHead.keyword}\\s*\\(`))
      let bodyFrom = -1
      // The text between the parentheses of the loop head, and where it starts, to read the calls in it (DV-59).
      let headText: string | undefined
      let headAt = 0
      if (keywordAtLine !== -1) {
        if (loopHead.keyword === 'do') {
          bodyFrom = lineStarts[i] + keywordAtLine + 2
        } else {
          const open = lineStarts[i] + lines[i].indexOf('(', keywordAtLine)
          const headCall = parseCallArgs(body, open)
          if (headCall) {
            bodyFrom = headCall.closeIdx + 1
            headText = body.slice(open + 1, headCall.closeIdx)
            headAt = open + 1
          }
        }
      }
      const loopBlock = bodyFrom === -1 ? undefined : readBlockAt(bodyFrom)
      const loopStatement = bodyFrom === -1 || loopBlock ? undefined : readStatementAt(bodyFrom)
      const loopBody = loopBlock ?? loopStatement
      if (loopBody) {
        // A label on the loop (`outer: for ...`, on this line or the one before) is what `continue outer` names (DV-52).
        const javaLabel = /^\s*(\w+)\s*:(?!:)/.exec(lines[i])?.[1]
          ?? (i > 0 ? /^\s*(\w+)\s*:\s*$/.exec(lines[i - 1])?.[1] : undefined)
        loopStack.push({ label: javaLabel })
        let bodyNodes: WorkflowNode[]
        try {
          bodyNodes = extractNodes(loopBody.text, contextNames, helpers, visited, source, absLineAt(loopBody.start), blockScope(), true)
        } finally {
          loopStack.pop()
        }
        // A durable call in the head of the loop (DV-59, DV-51): the items of a for-each and the init of a `for` run
        // once, before the loop. The condition of a `while` or `for` and the update of a `for` run on every pass: the
        // condition first in the body, the update last. The condition of a do-while runs after the body.
        const beforeLoop: WorkflowNode[] = []
        const firstInBody: WorkflowNode[] = []
        const lastInBody: WorkflowNode[] = []
        if (headText !== undefined) {
          const parts = splitSemicolons(headText)
          if (loopHead.keyword === 'while') {
            firstInBody.push(...headNodesOf(headText, headAt))
          } else if (parts.length === 3) {
            beforeLoop.push(...headNodesOf(parts[0].text, headAt + parts[0].at))
            firstInBody.push(...headNodesOf(parts[1].text, headAt + parts[1].at))
            lastInBody.push(...headNodesOf(parts[2].text, headAt + parts[2].at))
          } else {
            beforeLoop.push(...headNodesOf(headText, headAt))
          }
        } else if (loopHead.keyword === 'do') {
          const tail = /^\s*while\s*\(/.exec(body.slice(loopBody.end + 1))
          const condition = tail ? parseCallArgs(body, loopBody.end + 1 + tail[0].length - 1) : undefined
          if (tail && condition) lastInBody.push(...headNodesOf(body.slice(loopBody.end + 1 + tail[0].length, condition.closeIdx), loopBody.end + 1 + tail[0].length))
        }
        bodyNodes = [...firstInBody, ...bodyNodes, ...lastInBody]
        nodes.push(...beforeLoop)
        // A do-while keeps its condition after the closing brace.
        const header = compactCalls(loopHead.keyword === 'do'
          ? doWhileCondition(body, loopBody.end)
          : loopHead.header)
        if (bodyNodes.length > 0) {
          const iterations = cStyleLoopIterations(loopHead)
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
        }
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = Math.max(i, lineIdxAt(loopBody.end))
        continue
      }
    }

    // list.forEach(item -> ...) and stream().forEach(...) run their lambda once per item, like a loop (DV-62).
    const forEachMatch = /\.\s*forEach\s*\(/.exec(lines[i])
    if (forEachMatch) {
      const matchOffset = lineStarts[i] + forEachMatch.index
      const call = parseCallArgs(body, matchOffset + forEachMatch[0].length - 1)
      const lambda = call && call.args.length === 1 ? readLambda(call.args[0].text) : undefined
      if (call && lambda) {
        loopStack.push({ callback: true })
        let bodyNodes: WorkflowNode[]
        try {
          bodyNodes = extractNodes(
            lambda.bodyText, contextNames, helpers, visited, source,
            absLineAt(call.args[0].start + lambda.bodyOffset), blockScope(), true,
          )
        } finally {
          loopStack.pop()
        }
        if (bodyNodes.length > 0) {
          const statementStart = Math.max(
            body.lastIndexOf(';', matchOffset - 1), body.lastIndexOf('{', matchOffset - 1), body.lastIndexOf('}', matchOffset - 1),
          ) + 1
          const items = /^\(?([^()>-]*?)\)?\s*->/.exec(call.args[0].text)?.[1].trim() ?? 'item'
          const receiver = body.slice(statementStart, matchOffset).replace(/\.\s*(?:parallelS|s)tream\s*\(\s*\)\s*$/, '').replace(/\s+/g, ' ').trim()
          const header = receiver ? `${items} : ${receiver}` : items
          nodes.push({
            id: nextId('loop'),
            kind: 'loop',
            label: loopLabel(header),
            loopHeader: header,
            bodyCount: bodyNodes.length,
            sourceLine: absLine,
          })
          nodes.push(...bodyNodes)
          i = Math.max(i, lineIdxAt(call.closeIdx))
          continue
        }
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
          // The strategy's factory name, like a handler default's label (DV-75).
          const strategy = callText.match(/\.retryStrategy\s*\(\s*([^()]*?)\s*(?:\(|\))/)?.[1]
          if (strategy) node.retryStrategy = retryStrategyLabel(strategy)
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
          const strategy = stepRetryStrategy(callText, source)
          if (strategy) node.retryStrategy = strategy
          if (callPauses(callText, source)) node.pauses = true
        }

        if (info.kind === 'waitForCallback' && callPauses(callText, source)) node.pauses = true

        recordFuture(node, method, lineStarts[i] + callMatch.index, call)
        const ternary = ternaryAt(lineStarts[i] + callMatch.index)
        const shortCircuit = ternary ? undefined : shortCircuitAt(lineStarts[i] + callMatch.index)
        if (ternary) pushTernaryCondition(ternary, nodes)
        else if (shortCircuit) {
          nodes.push({
            id: nextId('cond'), kind: 'condition', label: shortCircuit.condition, condition: shortCircuit.condition,
            thenCount: 1, sourceLine: shortCircuit.line,
          })
        }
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
        const configText = lines.slice(i, i + 15).join(' ')
        const config = extractJavaConfig(configText)
        // The strategy's factory name, like a handler default's label (DV-75).
        const strategy = configText.match(/\.retryStrategy\s*\(\s*([^)]*?)\s*(?:\(|\))/)?.[1]
        nodes.push({
          id: nextId('retry'),
          kind: 'withRetry',
          label: nameMatch?.[1] ?? 'withRetry',
          nestingType: config.nestingType,
          ...(strategy ? { retryStrategy: retryStrategyLabel(strategy) } : {}),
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

  stampNodes()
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

/** A percentage ratio such as `0.5` or `.25`, shown as a percentage. */
function ratioPercent(text: string): string | undefined {
  const match = text.match(/^(\d*\.?\d+)/)
  return match ? `${Math.round(Number(match[1]) * 100 * 1000) / 1000}%` : undefined
}

/**
 * Label for a completion config built from a threshold, written like the Go, Rust, C# and Python
 * parsers write theirs (DV-73): `CompletionConfig.toleratedFailureCount(2)` is `toleratedFailures:2`.
 */
function completionThresholdLabel(searchText: string): string | undefined {
  const factory = searchText.match(/\.completionConfig\s*\(\s*CompletionConfig\.(minSuccessful|toleratedFailureCount|toleratedFailurePercentage)\s*\(\s*([\d.]+)/)
  if (factory) {
    if (factory[1] === 'minSuccessful') return `minSuccessful:${factory[2]}`
    if (factory[1] === 'toleratedFailureCount') return `toleratedFailures:${factory[2]}`
    const pct = ratioPercent(factory[2])
    return pct ? `toleratedPct:${pct}` : undefined
  }
  const constructed = searchText.match(/\.completionConfig\s*\(\s*new\s+CompletionConfig\s*\(\s*(null|\d+)\s*,\s*(null|\d+)\s*,\s*(null|[\d.]+)\s*[dDfF]?\s*\)/)
  if (!constructed) return undefined
  const parts: string[] = []
  if (constructed[1] !== 'null') parts.push(`minSuccessful:${constructed[1]}`)
  if (constructed[2] !== 'null') parts.push(`toleratedFailures:${constructed[2]}`)
  const pct = constructed[3] !== 'null' ? ratioPercent(constructed[3]) : undefined
  if (pct) parts.push(`toleratedPct:${pct}`)
  return parts.length > 0 ? parts.join(' ') : 'completion'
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
  else {
    const threshold = completionThresholdLabel(searchText)
    if (threshold) flags.completionConfig = threshold
  }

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

/** The text a variable is set to (`name = ...;`) in the file, or the body of a method of that name. */
function definitionOf(name: string, source: string): string {
  const variable = new RegExp(`(?<![\\w$.])${name}\\s*=(?!=)\\s*`).exec(source)
  if (variable) {
    const from = variable.index + variable[0].length
    let depth = 0
    for (let cursor = from; cursor < source.length; cursor++) {
      const end = skipLiteral(source, cursor)
      if (end !== cursor) {
        cursor = end - 1
        continue
      }
      const ch = source[cursor]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (ch === ';' && depth <= 0) return source.slice(from, cursor)
    }
  }
  return methodIndex.get(name)?.body ?? ''
}

/** The code behind a retry strategy or config argument: the argument, and what its variable, method or method reference holds. */
function expandArgument(argText: string, source: string, depth = 0): string {
  if (depth > 2) return argText
  const name = /^[A-Za-z_]\w*$/.exec(argText)?.[0]
    ?? /^(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(\s*\)$/.exec(argText)?.[1]
    ?? METHOD_REFERENCE.exec(argText)?.[1]
  if (!name) return argText
  const definition = definitionOf(name, source)
  return definition ? `${argText} ${expandArgument(definition.trim(), source, depth + 1)}` : argText
}

/**
 * Whether retry strategy code can pause the execution (experimental): a `RetryDecision.retry(delay, pause)`
 * whose `pause` is not `false`, or a `RetryStrategies` helper given a `pauseEvery` that is not zero or negative.
 * `RetryStrategies.exponentialBackoff` has five arguments without a pause and six with; `linearBackoff` has
 * three or five without and four or six with; `fixedDelay` has two without and three with.
 */
function retryCodePauses(code: string): boolean {
  for (const found of code.matchAll(/(?<![\w$])RetryDecision\s*\.\s*retry\s*\(/g)) {
    const call = parseCallArgs(code, found.index + found[0].length - 1)
    if (call && call.args.length === 2 && call.args[1].text !== 'false') return true
  }
  const pauseArity: Record<string, number[]> = { exponentialBackoff: [6], linearBackoff: [4, 6], fixedDelay: [3] }
  for (const found of code.matchAll(/(?<![\w$])(?:RetryStrategies\s*\.\s*)?(exponentialBackoff|linearBackoff|fixedDelay)\s*\(/g)) {
    const call = parseCallArgs(code, found.index + found[0].length - 1)
    if (!call || !pauseArity[found[1]].includes(call.args.length)) continue
    const every = call.args[call.args.length - 1].text
    if (!/^-?\d+$/.test(every) || Number(every) > 0) return true
  }
  return false
}

/**
 * Whether the text of a step call, or of a config it is given, sets a retry strategy that can pause the
 * execution. Only a step pauses, and the submitter step of `waitForCallback` through its `stepConfig`.
 */
function callPauses(callText: string, source: string): boolean {
  let text = callText
  const config = /,\s*([A-Za-z_]\w*)\s*\)\s*;?\s*$/.exec(callText.trim())?.[1]
  if (config) text += ` ${expandArgument(config, source)}`
  for (const found of text.matchAll(/\.\s*retryStrategy\s*\(/g)) {
    const call = parseCallArgs(text, found.index + found[0].length - 1)
    if (call?.args[0] && retryCodePauses(expandArgument(call.args[0].text, source))) return true
  }
  return false
}

/**
 * The label of the retry strategy a step sets, in its own `StepConfig` or in one passed by name as
 * the last argument and built in a local variable (DV-71). Same label as a handler default's.
 */
function stepRetryStrategy(callText: string, source: string): string | undefined {
  let text = callText
  const config = /,\s*([A-Za-z_]\w*)\s*\)\s*;?\s*$/.exec(callText.trim())?.[1]
  if (config) text += ` ${expandArgument(config, source)}`
  const found = /\.\s*retryStrategy\s*\(/.exec(text)
  const call = found ? parseCallArgs(text, found.index + found[0].length - 1) : undefined
  return call?.args[0] ? retryStrategyLabel(call.args[0].text) : undefined
}

/** Mark the steps that take the handler's pausing default retry strategy as able to pause. */
function markInheritedPauses(nodes: WorkflowNode[]): void {
  for (const node of nodes) {
    if (node.kind === 'step' && node.retryStrategy === undefined && !node.retryExplicit) node.pauses = true
    markInheritedPauses(node.children ?? [])
    for (const branch of node.branches ?? []) markInheritedPauses(branch.nodes)
  }
}

interface JavaDefaults {
  stepSemantics?: string
  retryStrategy?: string
  /** The default retry strategy can pause the execution. */
  pauses?: boolean
}

/** The defaults set in the `DurableConfig.builder()` chains in `text`. The last value of each setting wins. */
function defaultsInChains(text: string, source: string): JavaDefaults | undefined {
  let found = false
  const defaults: JavaDefaults = {}
  for (const match of text.matchAll(/\bDurableConfig\s*\.\s*builder\s*\(/g)) {
    const open = match.index + match[0].length - 1
    const parsed = parseCallArgs(text, open)
    if (!parsed) continue
    found = true
    for (const call of readCallChain(text, parsed.closeIdx).calls) {
      const arg = call.args[0]?.text
      if (!arg) continue
      if (call.name === 'withDefaultStepSemantics') defaults.stepSemantics = arg
      else if (call.name === 'withDefaultRetryStrategy') {
        defaults.retryStrategy = retryStrategyLabel(arg)
        defaults.pauses = retryCodePauses(expandArgument(arg, source))
      }
    }
  }
  return found ? defaults : undefined
}

/**
 * Read `withDefaultStepSemantics(...)` and `withDefaultRetryStrategy(...)` from the `DurableConfig.builder()`
 * chains of the handler class being drawn (DV-63): the chains inside the class, else the ones in the methods
 * its `createConfiguration()` calls. A file with a single handler class may keep its config anywhere in the file.
 */
function extractHandlerDefaults(
  source: string,
  handlerClass: { start: number; end: number; nested: { start: number; end: number }[] } | undefined,
  handlerClassCount: number,
): JavaDefaults {
  if (!handlerClass) return defaultsInChains(source, source) ?? {}
  let classText = source.slice(handlerClass.start, handlerClass.end)
  for (const inner of handlerClass.nested) {
    const from = inner.start - handlerClass.start
    classText = classText.slice(0, from) + classText.slice(from, inner.end - handlerClass.start).replace(/[^\n]/g, ' ') + classText.slice(inner.end - handlerClass.start)
  }
  const inClass = defaultsInChains(classText, source)
  if (inClass) return inClass
  const create = /\bcreateConfiguration\s*\(\s*\)\s*(?:throws\s+[\w.,\s]+?)?\s*\{/.exec(classText)
  if (create) {
    const createBody = extractJavaBlock(classText, create.index + create[0].length)
    for (const called of createBody.matchAll(/(?<![\w$])(?:[\w.]+\s*\.\s*)?([A-Za-z_]\w*)\s*\(/g)) {
      const method = methodIndex.get(called[1])
      const fromMethod = method ? defaultsInChains(method.body, source) : undefined
      if (fromMethod) return fromMethod
    }
  }
  return handlerClassCount === 1 ? (defaultsInChains(source, source) ?? {}) : {}
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class JavaParser implements Parser {
  extensions = ['.java']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()
    consumedLines = new Set()
    loopStack = []
    fallthroughs = []
    elseThrows = new Set()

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
    const defaults = extractHandlerDefaults(source, handler.handlerClass, handler.handlerClassCount)
    if (defaults.pauses) markInheritedPauses(allNodes)
    applyHandlerDefaults(allNodes, defaults)
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    // A `switch` case that runs on into the next one goes to that case's first node (DV-55).
    for (const { from, to } of fallthroughs) {
      const out = edges.filter((edge) => edge.from === from)
      if (out.length === 1) {
        out[0].to = to
        delete out[0].style
        delete out[0].label
      }
    }
    const otel = detectJavaOtel(originalSource, filePath)

    return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
  }
}
