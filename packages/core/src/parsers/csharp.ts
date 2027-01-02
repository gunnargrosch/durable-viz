/**
 * C# parser for AWS Lambda Durable Execution SDK (.NET).
 *
 * Uses regex-based parsing to find durable workflow functions and extract
 * primitives. The .NET SDK (v2.x, GA) uses Async-suffixed
 * methods on IDurableContext:
 *
 *   ctx.StepAsync(...)              → step
 *   ctx.WaitAsync(...)              → wait
 *   ctx.CreateCallbackAsync(...)    → createCallback
 *   ctx.WaitForCallbackAsync(...)   → waitForCallback
 *   ctx.WaitForConditionAsync(...)  → waitForCondition
 *   ctx.RunInChildContextAsync(...) → runInChildContext
 *   ctx.InvokeAsync(...)            → invoke
 *   ctx.ParallelAsync(...)          → parallel
 *   ctx.CreateParallel(...).Branch() → parallel
 *   ctx.MapAsync(...)               → map
 *   Task.WhenAll / Task.WhenAny     → promiseAll / promiseRace over the durable
 *                                     operations they wait on (noOperation)
 *
 * Entry points — two programming models:
 *   Executable:  HandlerWrapper.GetHandlerWrapper + LambdaBootstrap
 *   Class-library: [assembly: LambdaSerializer(...)] + plain Handler
 *
 * Both delegate to DurableFunction.WrapAsync<TInput, TOutput>(Workflow, ...)
 */

import { readFileSync, readdirSync } from 'node:fs'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph, TryCatch } from '../graph.js'
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import { parseCStyleLoopHead, cStyleLoopIterations, doWhileCondition } from './c-style-loops.js'
import { lastContentLine } from '../source-lines.js'
import { applyFlowPatches, markLoopJump, type LoopScope } from './flow-patches.js'
import type { Parser, ParseOptions } from '../parser.js'
import { basename, dirname, join } from 'node:path'

let nodeCounter = 0
function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}
function resetIds(): void {
  nodeCounter = 0
}

// ---------------------------------------------------------------------------
// Primitive mapping: C# method name → graph NodeKind
// ---------------------------------------------------------------------------

interface PrimitiveInfo {
  kind: WorkflowNode['kind']
  idPrefix: string
}

const PRIMITIVES: Record<string, PrimitiveInfo> = {
  'StepAsync': { kind: 'step', idPrefix: 'step' },
  'WaitAsync': { kind: 'wait', idPrefix: 'wait' },
  'CreateCallbackAsync': { kind: 'createCallback', idPrefix: 'createcb' },
  'WaitForCallbackAsync': { kind: 'waitForCallback', idPrefix: 'callback' },
  'WaitForConditionAsync': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'RunInChildContextAsync': { kind: 'runInChildContext', idPrefix: 'child' },
  'InvokeAsync': { kind: 'invoke', idPrefix: 'invoke' },
  'ParallelAsync': { kind: 'parallel', idPrefix: 'parallel' },
  'CreateParallel': { kind: 'parallel', idPrefix: 'parallel' },
  'MapAsync': { kind: 'map', idPrefix: 'map' },
}

// ---------------------------------------------------------------------------
// C#-specific parsing
// ---------------------------------------------------------------------------

/**
 * Find the IDurableContext parameter name from all method signatures.
 * Pattern: IDurableContext ctx  or  IDurableContext context
 */
function findContextParam(source: string): string[] {
  const paramPattern = /IDurableContext\s+(\w+)/g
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
 * Find the workflow function passed to DurableFunction.WrapAsync.
 * Pattern: DurableFunction.WrapAsync<...>(WorkflowName, input, context)
 * Returns the workflow function name.
 */
function findWorkflowFunctionName(commentFreeSource: string): string | null {
  // Text inside a string literal is not a call: a test that holds C# source in a string would
  // otherwise look like a handler.
  const source = maskedSource(commentFreeSource)
  const marker = 'DurableFunction.WrapAsync'
  let searchFrom = 0

  while (true) {
    const start = source.indexOf(marker, searchFrom)
    if (start === -1) return null
    searchFrom = start + marker.length

    let i = start + marker.length
    while (i < source.length && /\s/.test(source[i])) i++

    if (source[i] === '<') {
      let depth = 0
      while (i < source.length) {
        if (source[i] === '<') depth++
        else if (source[i] === '>') {
          depth--
          if (depth === 0) { i++; break }
        }
        i++
      }
      while (i < source.length && /\s/.test(source[i])) i++
    }

    if (source[i] !== '(') continue
    const match = source.slice(i + 1).match(/^\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*,/)
    if (match) return match[1]
  }
}

/**
 * Find the workflow method name from the Lambda Annotations model.
 * Pattern: [DurableExecution(...)] decorating a method whose signature
 * contains an IDurableContext parameter. Attributes may appear above in any
 * order (e.g. [LambdaFunction] then [DurableExecution]).
 */
function findAnnotatedWorkflowFunction(source: string): string | null {
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('[DurableExecution')) continue
    for (let j = i; j < Math.min(i + 4, lines.length); j++) {
      const sigMatch = lines[j].match(/\b([A-Za-z_]\w*)\s*\([^)]*IDurableContext[^)]*\)/)
      if (sigMatch) return sigMatch[1]
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Text scanning helpers
// ---------------------------------------------------------------------------

/**
 * Walk C# source and blank out either comments or the contents of string and
 * char literals. Newlines are kept and every other blanked character becomes
 * a space, so offsets and line numbers stay the same as in the input.
 */
function blankText(text: string, target: 'comments' | 'literals'): string {
  const out = text.split('')
  const blank = (from: number, to: number): void => {
    for (let index = from; index < to; index++) {
      if (out[index] !== '\n' && out[index] !== '\r') out[index] = ' '
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]

    if (ch === '/' && next === '/') {
      const lineEnd = text.indexOf('\n', i)
      const stop = lineEnd === -1 ? text.length : lineEnd
      if (target === 'comments') blank(i, stop)
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2)
      const stop = close === -1 ? text.length : close + 2
      if (target === 'comments') blank(i, stop)
      i = stop
      continue
    }
    if (ch === '"') {
      let quoteCount = 0
      while (text[i + quoteCount] === '"') quoteCount++
      if (quoteCount >= 3) {
        // Raw string literal: ends at the same number of quotes.
        const close = text.indexOf('"'.repeat(quoteCount), i + quoteCount)
        const stop = close === -1 ? text.length : close
        if (target === 'literals') blank(i + quoteCount, stop)
        i = close === -1 ? text.length : close + quoteCount
        continue
      }
      if (quoteCount === 2) {
        i += 2
        continue
      }
      const verbatim = text[i - 1] === '@' || text[i - 2] === '@'
      let j = i + 1
      while (j < text.length) {
        if (verbatim && text[j] === '"' && text[j + 1] === '"') { j += 2; continue }
        if (!verbatim && text[j] === '\\') { j += 2; continue }
        if (text[j] === '"') break
        if (!verbatim && text[j] === '\n') break
        j++
      }
      if (target === 'literals') blank(i + 1, Math.min(j, text.length))
      i = j + 1
      continue
    }
    if (ch === "'") {
      let j = i + 1
      if (text[j] === '\\') j += 2
      else j += 1
      while (j < text.length && j < i + 12 && text[j] !== "'" && text[j] !== '\n') j++
      if (text[j] === "'") {
        if (target === 'literals') blank(i + 1, j)
        i = j + 1
        continue
      }
    }
    i++
  }
  return out.join('')
}

const blankComments = (text: string): string => blankText(text, 'comments')
const maskLiterals = (text: string): string => blankText(text, 'literals')

let maskedSourceInput = ''
let maskedSourceOutput = ''
/** maskLiterals with a one-entry cache, because branch resolution asks for the same file repeatedly. */
function maskedSource(source: string): string {
  if (source !== maskedSourceInput) {
    maskedSourceInput = source
    maskedSourceOutput = maskLiterals(source)
  }
  return maskedSourceOutput
}

/** Index of the `}` that closes a block whose contents start at `startIdx`, or the text length if unclosed. */
function findBlockEnd(masked: string, startIdx: number): number {
  let depth = 1
  for (let i = startIdx; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return masked.length
}

/** Index of the `)` that matches the `(` at `openIdx`, or -1. */
function findCloseParen(masked: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Index of the `;` that ends the statement starting at `startIdx`, or the text length. */
function findStatementEnd(masked: string, startIdx: number): number {
  let depth = 0
  for (let i = startIdx; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth < 0) return i
    } else if (ch === ';' && depth === 0) return i
  }
  return masked.length
}

/** Whether `word` starts at `pos` as a whole word. */
function isWordAt(masked: string, pos: number, word: string): boolean {
  return masked.startsWith(word, pos) && !/\w/.test(masked[pos + word.length] ?? '')
}

/** Offset of the first character of the last top-level statement, or -1 for empty text. */
function lastStatementStart(masked: string): number {
  let depth = 0
  let inStatement = false
  let lastStart = -1
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]
    if (/\s/.test(ch)) continue
    if (!inStatement) {
      inStatement = true
      lastStart = i
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        const rest = masked.slice(i + 1).match(/^\s*(\S)/)?.[1]
        const continues = rest !== undefined && ';),.?:'.includes(rest)
        const keyword = /^\s*(?:else|catch|finally)\b/.test(masked.slice(i + 1))
        if (!continues && !keyword) inStatement = false
      }
    } else if (ch === ';' && depth === 0) inStatement = false
  }
  return lastStart
}

/** Whether the last statement of a block is a return or a throw. */
function endsWithJump(masked: string): boolean {
  const start = lastStatementStart(masked)
  return start !== -1 && /^(?:return|throw)\b/.test(masked.slice(start))
}

/** `continue` or `break` when that ends the block, else undefined. */
function trailingLoopJump(masked: string): 'continue' | 'break' | undefined {
  const start = lastStatementStart(masked)
  if (start === -1) return undefined
  const match = /^(continue|break)\s*;?\s*$/.exec(masked.slice(start))
  return match ? (match[1] as 'continue' | 'break') : undefined
}

/** Count newline characters in body[from, to). */
function countNewlines(body: string, from: number, to: number): number {
  let count = 0
  for (let i = from; i < to; i++) if (body[i] === '\n') count++
  return count
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Value of a plain string literal, or undefined. */
function stringLiteral(text: string): string | undefined {
  return text.trim().match(/^\$?@?"((?:[^"\\]|\\.)*)"$/s)?.[1]
}

// ---------------------------------------------------------------------------
// Methods and calls
// ---------------------------------------------------------------------------

interface MethodDefinition {
  /** Parameter list text. */
  params: string
  /** Offset of the first character of the body in the source. */
  bodyStart: number
  /** Offset just past the last character of the body. */
  bodyEnd: number
  /** Offset of the method name, for the definition line. */
  nameOffset: number
}

/**
 * Find a method by name and locate its body. Handles block bodies and
 * expression bodies (`=> expr;`).
 */
function findMethodDefinition(source: string, methodName: string): MethodDefinition | null {
  const escaped = escapeRegExp(methodName)
  const masked = maskedSource(source)
  // Modifiers, return type and name are tokens separated by whitespace. Whitespace is matched
  // in one place only: a pattern that also let the modifiers and the type match it backtracked
  // without end on the long runs of spaces that blanked comments leave behind.
  const token = '[\\w<>,\\[\\]?.]+'
  const pattern = new RegExp(
    `${token}(?:\\s+${token})*\\s+${escaped}\\s*(?:<[^()]*>)?\\s*\\(([^)]*)\\)\\s*(\\{|=>)`
  )
  const match = pattern.exec(masked)
  if (!match) return null

  const bodyStart = match.index + match[0].length
  const bodyEnd = match[2] === '{' ? findBlockEnd(masked, bodyStart) : findStatementEnd(masked, bodyStart)
  const nameOffset = match.index + match[0].search(new RegExp(`\\b${escaped}\\s*(?:<[^()]*>)?\\s*\\(`))
  return { params: source.slice(match.index, bodyStart).match(/\(([^)]*)\)/)?.[1] ?? '', bodyStart, bodyEnd, nameOffset }
}

/** Find and extract the body of a named method with the 1-based line it starts on. */
function findMethodBody(source: string, methodName: string): { body: string; startLine: number } | null {
  const definition = findMethodDefinition(source, methodName)
  if (!definition) return null
  return {
    body: source.slice(definition.bodyStart, definition.bodyEnd),
    startLine: 1 + countNewlines(source, 0, definition.bodyStart),
  }
}

/** Last whitespace-separated token of the first parameter: `IDurableContext ctx` gives `ctx`. */
function firstParameterName(params: string): string | undefined {
  const first = params.split(',')[0].trim()
  return first.match(/([A-Za-z_]\w*)$/)?.[1]
}

/** Name of the IDurableContext parameter in a parameter list. */
function contextParameterName(params: string): string | undefined {
  return params.match(/IDurableContext\s+(\w+)/)?.[1]
}

interface CallArgument {
  /** Name of a named argument (`name: "x"`). */
  name?: string
  /** Argument text without the name, trimmed. */
  value: string
  /** Offset of the value in the body the call was read from. */
  start: number
}

/** Split the arguments between the parentheses at `openIdx` and `closeIdx` at top-level commas. */
function parseCallArguments(body: string, masked: string, openIdx: number, closeIdx: number): CallArgument[] {
  const args: CallArgument[] = []
  let depth = 0
  let segmentStart = openIdx + 1
  const pushSegment = (end: number): void => {
    const maskedSegment = masked.slice(segmentStart, end)
    if (maskedSegment.trim() === '') return
    const named = maskedSegment.match(/^\s*([A-Za-z_]\w*)\s*:(?!:)\s*/)
    const valueStart = segmentStart + (named ? named[0].length : maskedSegment.length - maskedSegment.trimStart().length)
    args.push({
      name: named?.[1],
      value: body.slice(valueStart, end).trim(),
      start: valueStart,
    })
  }
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const ch = masked[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      pushSegment(i)
      segmentStart = i + 1
    }
  }
  pushSegment(closeIdx)
  return args
}

interface LambdaInfo {
  /** First parameter, which is the context the lambda body calls. */
  contextName?: string
  /** Offsets of the lambda body in the text the lambda was read from. */
  bodyStart: number
  bodyEnd: number
}

/** Read `async (ctx, _) => { ... }`, `ctx => expr` and friends. `offset` is where `text` starts. */
function parseLambda(maskedText: string, offset: number): LambdaInfo | undefined {
  const head = maskedText.match(/^(?:static\s+)?(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_]\w*))\s*=>\s*/)
  if (!head) return undefined
  const contextName = firstParameterName(head[1] ?? head[2] ?? '')
  const afterArrow = head[0].length
  if (maskedText[afterArrow] === '{') {
    const end = findBlockEnd(maskedText, afterArrow + 1)
    return { contextName, bodyStart: offset + afterArrow + 1, bodyEnd: offset + end }
  }
  return { contextName, bodyStart: offset + afterArrow, bodyEnd: offset + maskedText.length }
}

/** Index just past the generic argument list that starts at `pos` (`<...>`), or `pos` when there is none. */
function skipGenerics(masked: string, pos: number): number {
  let cursor = pos
  while (/\s/.test(masked[cursor] ?? '')) cursor++
  if (masked[cursor] !== '<') return pos
  let depth = 0
  for (let i = cursor; i < masked.length; i++) {
    if (masked[i] === '<') depth++
    else if (masked[i] === '>') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return pos
}

/** Join the arguments that configure a call (everything that is not a lambda). */
function configText(args: CallArgument[]): string {
  // A `config:` argument stays even when it holds a lambda (`RetryStrategy.FromDelegate((e, n) => ...)`).
  return args.filter((arg) => arg.name === 'config' || !arg.value.includes('=>')).map((arg) => arg.value).join(' ')
}

const LABEL_KEYWORDS = new Set(['null', 'true', 'false', 'this', 'async', 'static', 'new', 'await', 'delegate'])

/**
 * Where each call takes its name when it's passed by position. The .NET SDK puts `string? name`
 * after the function, duration or items, so the first argument is never the name, except for
 * `CreateCallbackAsync` and `CreateParallel`. An operation without a name has none in the
 * history either (DV-33).
 */
const NAME_POSITION: Record<string, number> = {
  StepAsync: 1,
  WaitAsync: 1,
  CreateCallbackAsync: 0,
  WaitForCallbackAsync: 1,
  WaitForConditionAsync: 2,
  RunInChildContextAsync: 1,
  InvokeAsync: 2,
  ParallelAsync: 1,
  CreateParallel: 0,
  MapAsync: 2,
}

/**
 * A name argument as a label: the string itself, with a `?` for each part only known at run time
 * (`$"enrich-{id}"` and `"enrich-" + id` give `enrich-?`, DV-8), or a variable's own name.
 */
function csharpNameLabel(text: string): string | undefined {
  const trimmed = text.trim()
  const interpolated = trimmed.match(/^(?:\$@?|@\$)"((?:[^"\\]|\\.)*)"$/s)
  if (interpolated) {
    return interpolated[1]
      .replace(/\{\{/g, '\u0000')
      .replace(/\}\}/g, '\u0001')
      .replace(/\{[^{}]*\}/g, '?')
      .replace(/\u0000/g, '{')
      .replace(/\u0001/g, '}')
  }
  const literal = stringLiteral(trimmed)
  if (literal !== undefined) return literal || undefined
  const concatenated = trimmed.match(/^"((?:[^"\\]|\\.)+)"\s*\+/)
  if (concatenated) return `${concatenated[1]}?`
  const nameOf = trimmed.match(/^nameof\(\s*(?:\w+\.)*(\w+)\s*\)$/)
  if (nameOf) return nameOf[1]
  if (/^(?:\w+\.)*\w+$/.test(trimmed) && !LABEL_KEYWORDS.has(trimmed) && trimmed !== 'default') return trimmed
  return undefined
}

/** The call's name: its `name:` argument, or the argument at the name's position. */
function callName(args: CallArgument[], method: string): string | undefined {
  const named = args.find((arg) => arg.name === 'name')
  if (named) return csharpNameLabel(named.value)
  const positional = args.filter((arg) => !arg.name)
  // A string first, where the SDK takes a function, duration or items, is the name from code written
  // for an earlier signature (`ParallelAsync("p", branches)`). InvokeAsync takes the function name first.
  const first = positional[0]?.value.trim()
  if (first && method !== 'InvokeAsync' && /^(?:\$@?|@\$|@)?"/.test(first)) return csharpNameLabel(first)
  const value = positional[NAME_POSITION[method] ?? 1]?.value
  return value === undefined ? undefined : csharpNameLabel(value)
}

// ---------------------------------------------------------------------------
// Node extraction
// ---------------------------------------------------------------------------

type ClauseKind = 'if' | 'elseif' | 'else' | 'catch'

interface Clause {
  kind: ClauseKind
  condition?: string
  nodes: WorkflowNode[]
  returns: boolean
  /** Absolute source line of the clause header. */
  line: number
  /** For a catch clause, the caught type as written, or `error` for a bare catch. */
  errorLabel?: string
  /** The clause ends with a `continue` or `break` of the loop in `scope`. */
  loopJump?: { kind: 'continue' | 'break'; scope: LoopScope }
}

/** Where the body of a clause or block sits in the text. */
interface ClauseBody {
  start: number
  end: number
  next: number
}

/**
 * Turn a clause chain into flat nodes. A condition node is followed by its
 * body. A body that does not return skips the later clauses via `thenSkip`,
 * and an `else` body is plain nodes after the last condition's body.
 */
function emitClauseChain(chain: Clause[], options: { elseReturns?: boolean } = {}): WorkflowNode[] {
  const guarded = chain.filter((clause) => clause.kind !== 'else')
  // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
  const isGuard = (clause: Clause) => clause.kind !== 'else' && clause.nodes.length === 0 && clause.returns
  const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
  const segments: { cond?: WorkflowNode; nodes: WorkflowNode[]; returns: boolean; loopJump?: Clause['loopJump'] }[] = []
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
      // The guard itself, or the last node of the branch, is where the loop is left or restarted.
      const jumping = segment.nodes.length === 0 ? segment.cond : segment.nodes[segment.nodes.length - 1]
      if (jumping && jumping.kind !== 'loop') markLoopJump(jumping, segment.loopJump.kind)
    }
  })
  if (elseReturns || options.elseReturns) {
    const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
    if (lastCond) lastCond.elseReturns = true
  }
  return out
}

/** Label for a catch clause: `PaymentException`, or `error` for a bare catch. */
function catchLabel(declaration: string): string {
  const exceptionType = declaration.trim().split(/\s+/)[0]
  return exceptionType || 'error'
}

/**
 * The enclosing blocks of a block being read, so a combinator can find members started
 * before the `try`, `if` or loop it sits in.
 */
interface OuterScope {
  /** Branches for a variable declared in an enclosing block, or undefined when none declares it. */
  resolve(name: string, seen: ReadonlySet<string>): { branches: WorkflowBranch[]; remove: WorkflowNode[]; spans: { start: number; end: number }[]; durable: boolean } | undefined
  /** Take a node out of the block that holds it. */
  remove(node: WorkflowNode): boolean
  /** Local functions and lambdas declared in the enclosing blocks, by name. */
  locals(): ReadonlyMap<string, LocalFunction>
}

/** A local function or a `Func<Task>` lambda declared in a block of the workflow. */
interface LocalFunction {
  /** Text of the body, without the braces. */
  text: string
  /** Source line of the first character of `text`. */
  line: number
}

/**
 * Extract durable primitives from a block of C# code. `body` has its comments
 * removed, and `baseLineOffset` is the source line of its first character.
 * `resolving` holds the method names being expanded, to stop recursion.
 */
function extractNodes(
  body: string,
  contextNames: string[],
  source: string,
  baseLineOffset: number,
  resolving: ReadonlySet<string> = new Set(),
  outer?: OuterScope,
  loopScope?: LoopScope,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []
  const lines = body.split('\n')
  const masked = maskLiterals(body)
  const maskedLines = masked.split('\n')

  // Character offset of each line within `body`, for locating braces.
  const lineStarts: number[] = []
  let offset = 0
  for (const rawLine of lines) {
    lineStarts.push(offset)
    offset += rawLine.length + 1
  }

  // Line ranges already read as part of an earlier call, such as the Branch()
  // calls of an incremental parallel, which must not be scanned again.
  const consumedRanges: { start: number; end: number }[] = []

  const lineIndexOf = (offsetInBody: number): number => countNewlines(body, 0, offsetInBody)
  const lineOfOffset = (offsetInBody: number): number => baseLineOffset + lineIndexOf(offsetInBody)
  const skipSpace = (pos: number): number => {
    let cursor = pos
    while (cursor < body.length && /\s/.test(masked[cursor])) cursor++
    return cursor
  }

  /** Nodes of a text range of this body, with correct source lines. */
  const nodesInRange = (start: number, end: number): WorkflowNode[] =>
    extractNodes(body.slice(start, end), contextNames, source, lineOfOffset(start), resolving, makeOuter(start), loopScope)

  /** A `{ ... }` block, or a single statement when there are no braces. */
  const readClauseBody = (pos: number): ClauseBody => {
    const start = skipSpace(pos)
    if (masked[start] === '{') {
      const close = findBlockEnd(masked, start + 1)
      return { start: start + 1, end: close, next: close + 1 }
    }
    const semicolon = findStatementEnd(masked, start)
    return { start, end: semicolon, next: semicolon + 1 }
  }

  const makeClause = (kind: ClauseKind, condition: string | undefined, headerPos: number, clauseBody: ClauseBody): Clause => {
    const clauseText = masked.slice(clauseBody.start, clauseBody.end)
    const jump = loopScope ? trailingLoopJump(clauseText) : undefined
    return {
      kind,
      condition,
      nodes: nodesInRange(clauseBody.start, clauseBody.end),
      returns: endsWithJump(clauseText) || jump !== undefined,
      line: lineOfOffset(headerPos),
      ...(jump && loopScope ? { loopJump: { kind: jump, scope: loopScope } } : {}),
    }
  }

  /** Read `if (...) {} else if (...) {} else {}` starting at the `if` at `statementStart`. */
  const readIfChain = (statementStart: number): { clauses: Clause[]; end: number } | undefined => {
    const clauses: Clause[] = []
    let keywordPos = statementStart
    let kind: ClauseKind = 'if'
    let end = statementStart

    while (true) {
      const open = skipSpace(keywordPos + 2)
      const close = masked[open] === '(' ? findCloseParen(masked, open) : -1
      if (close === -1) return clauses.length > 0 ? { clauses, end } : undefined
      const condition = body.slice(open + 1, close).replace(/\s+/g, ' ').trim()
      const clauseBody = readClauseBody(close + 1)
      clauses.push(makeClause(kind, condition, keywordPos, clauseBody))
      end = clauseBody.next

      const elsePos = skipSpace(end)
      if (!isWordAt(masked, elsePos, 'else')) break
      const afterElse = skipSpace(elsePos + 4)
      if (isWordAt(masked, afterElse, 'if')) {
        keywordPos = afterElse
        kind = 'elseif'
        continue
      }
      const elseBody = readClauseBody(afterElse)
      clauses.push(makeClause('else', undefined, elsePos, elseBody))
      end = elseBody.next
      break
    }
    return { clauses, end }
  }

  /** Read `try {} catch (...) {} finally {}` starting at the `try` at `statementStart`. */
  const readTryStatement = (statementStart: number): {
    tryNodes: WorkflowNode[]
    /** The try block ends with a return, a throw, or a continue or break of the enclosing loop. */
    tryEnds: boolean
    tryJump?: 'continue' | 'break'
    catches: Clause[]
    finallyNodes: WorkflowNode[]
    end: number
  } | undefined => {
    const open = skipSpace(statementStart + 3)
    if (masked[open] !== '{') return undefined
    const tryBody = readClauseBody(open)
    const tryNodes = nodesInRange(tryBody.start, tryBody.end)
    const tryText = masked.slice(tryBody.start, tryBody.end)
    const tryJump = loopScope ? trailingLoopJump(tryText) : undefined
    const tryEnds = endsWithJump(tryText) || tryJump !== undefined
    const catches: Clause[] = []
    let finallyNodes: WorkflowNode[] = []
    let end = tryBody.next

    while (true) {
      const keywordPos = skipSpace(end)
      if (isWordAt(masked, keywordPos, 'catch')) {
        let cursor = skipSpace(keywordPos + 5)
        let declaration = ''
        if (masked[cursor] === '(') {
          const close = findCloseParen(masked, cursor)
          if (close === -1) break
          declaration = body.slice(cursor + 1, close)
          cursor = skipSpace(close + 1)
        }
        if (isWordAt(masked, cursor, 'when')) {
          const filterOpen = skipSpace(cursor + 4)
          const filterClose = masked[filterOpen] === '(' ? findCloseParen(masked, filterOpen) : -1
          if (filterClose === -1) break
          cursor = skipSpace(filterClose + 1)
        }
        if (masked[cursor] !== '{') break
        const catchBody = readClauseBody(cursor)
        const errorLabel = catchLabel(declaration)
        catches.push({ ...makeClause('catch', `on ${errorLabel}`, keywordPos, catchBody), errorLabel })
        end = catchBody.next
        continue
      }
      if (isWordAt(masked, keywordPos, 'finally')) {
        const cursor = skipSpace(keywordPos + 7)
        if (masked[cursor] === '{') {
          const finallyBody = readClauseBody(cursor)
          finallyNodes = nodesInRange(finallyBody.start, finallyBody.end)
          end = finallyBody.next
        }
      }
      break
    }
    return { tryNodes, tryEnds, tryJump, catches, finallyNodes, end }
  }

  /** Read a lambda or a method reference used as a durable function. */
  const resolveFunction = (arg: CallArgument): { nodes: WorkflowNode[]; line: number } | undefined => {
    const maskedArg = masked.slice(arg.start, arg.start + arg.value.length)
    const lambda = parseLambda(maskedArg, arg.start)
    if (lambda) {
      const names = [...new Set([...(lambda.contextName ? [lambda.contextName] : []), ...contextNames])]
      return {
        nodes: extractNodes(
          body.slice(lambda.bodyStart, lambda.bodyEnd),
          names,
          source,
          lineOfOffset(lambda.bodyStart),
          resolving,
        ),
        line: lineOfOffset(arg.start),
      }
    }

    // Method group (`StockBranch`, `this.StockBranch`) or a local lambda variable.
    const reference = maskedArg.match(/^(?:[\w.]*\.)?(\w+)$/)?.[1]
    if (!reference || resolving.has(reference)) return undefined
    const definition = findMethodDefinition(source, reference)
    if (definition) {
      const contextName = contextParameterName(definition.params) ?? firstParameterName(definition.params)
      const names = [...new Set([...(contextName ? [contextName] : []), ...contextNames])]
      const methodNodes = extractNodes(
        source.slice(definition.bodyStart, definition.bodyEnd),
        names,
        source,
        1 + countNewlines(source, 0, definition.bodyStart),
        new Set([...resolving, reference]),
      )
      return { nodes: methodNodes, line: 1 + countNewlines(source, 0, definition.nameOffset) }
    }
    const maskedFile = maskedSource(source)
    const variable = new RegExp(`\\b${escapeRegExp(reference)}\\s*=\\s*(?=(?:static\\s+)?(?:async\\s+)?(?:\\(|\\w+\\s*=>))`).exec(maskedFile)
    if (variable) {
      const valueStart = variable.index + variable[0].length
      const valueEnd = findStatementEnd(maskedFile, valueStart)
      const lambdaInfo = parseLambda(maskedFile.slice(valueStart, valueEnd), valueStart)
      if (lambdaInfo) {
        const names = [...new Set([...(lambdaInfo.contextName ? [lambdaInfo.contextName] : []), ...contextNames])]
        return {
          nodes: extractNodes(
            source.slice(lambdaInfo.bodyStart, lambdaInfo.bodyEnd),
            names,
            source,
            1 + countNewlines(source, 0, lambdaInfo.bodyStart),
            new Set([...resolving, reference]),
          ),
          line: 1 + countNewlines(source, 0, valueStart),
        }
      }
    }
    return undefined
  }

  /** One branch from `new DurableBranch<T>("name", func)` or `parallel.Branch<T>("name", func)`. */
  const branchFromCall = (args: CallArgument[], fallbackLine: number): WorkflowBranch | undefined => {
    const nameArg = args.find((arg) => arg.name === 'name') ?? args.find((arg) => !arg.name)
    const functionArg = args.find((arg) => arg.name === 'func') ?? args.filter((arg) => arg !== nameArg)[0]
    if (!nameArg) return undefined
    const branchName = csharpNameLabel(nameArg.value) ?? nameArg.value
    const resolved = functionArg ? resolveFunction(functionArg) : undefined
    const branchNodes = resolved?.nodes ?? []
    return {
      name: branchName,
      dynamic: false,
      nodes: branchNodes.length > 0
        ? branchNodes
        : [{ id: nextId('step'), kind: 'step', label: branchName, sourceLine: resolved?.line ?? fallbackLine }],
    }
  }

  /** Branches of `ParallelAsync(new[] { new DurableBranch<T>(...), ... })`. */
  const branchesFromParallelCall = (openIdx: number, closeIdx: number): WorkflowBranch[] => {
    const branches: WorkflowBranch[] = []
    const marker = /new\s+DurableBranch\s*(?=<)/g
    let searchFrom = openIdx + 1
    while (searchFrom < closeIdx) {
      marker.lastIndex = searchFrom
      const found = marker.exec(masked)
      if (!found || found.index >= closeIdx) break
      const parenIdx = skipSpace(skipGenerics(masked, found.index + found[0].length))
      if (masked[parenIdx] !== '(') {
        searchFrom = found.index + found[0].length
        continue
      }
      const branchClose = findCloseParen(masked, parenIdx)
      if (branchClose === -1) break
      const branch = branchFromCall(parseCallArguments(body, masked, parenIdx, branchClose), lineOfOffset(found.index))
      if (branch) branches.push(branch)
      searchFrom = branchClose + 1
    }
    return branches
  }

  /** Branches added with `handle.Branch<T>("name", func)` after `handle = ctx.CreateParallel(...)`. */
  const branchesFromHandle = (handleName: string | undefined, fromOffset: number): WorkflowBranch[] => {
    const branches: WorkflowBranch[] = []
    if (!handleName) return branches
    const callPattern = new RegExp(`(?<![\\w.])${escapeRegExp(handleName)}\\.Branch\\s*(?:<[^()]*>)?\\s*\\(`, 'g')
    callPattern.lastIndex = fromOffset
    let found: RegExpExecArray | null
    while ((found = callPattern.exec(masked)) !== null) {
      const parenIdx = found.index + found[0].length - 1
      const branchClose = findCloseParen(masked, parenIdx)
      if (branchClose === -1) break
      const branch = branchFromCall(parseCallArguments(body, masked, parenIdx, branchClose), lineOfOffset(found.index))
      if (branch) branches.push(branch)
      const startLineOffset = lineStarts[lineIndexOf(found.index)]
      consumedRanges.push({ start: startLineOffset, end: branchClose + 1 })
      callPattern.lastIndex = branchClose + 1
    }
    return branches
  }

  /** The per-item function of a MapAsync call as one dynamic branch. */
  const branchesFromMapCall = (args: CallArgument[]): WorkflowBranch[] => {
    const candidates = args.filter((arg, index) =>
      arg.name === 'func' || (index > 0 && arg.name !== 'name' && arg.name !== 'config'))
    for (const arg of candidates) {
      const resolved = resolveFunction(arg)
      if (resolved && resolved.nodes.length > 0) {
        return [{ name: resolved.nodes[0].label, dynamic: true, nodes: resolved.nodes }]
      }
    }
    return []
  }

  // Spans of the body already read as part of an earlier call (the arguments of a
  // ParallelAsync, a child context or a combinator). Calls inside them are not scanned again.
  const consumedSpans: { start: number; end: number }[] = []
  const isConsumed = (pos: number): boolean => consumedSpans.some((span) => pos >= span.start && pos < span.end)

  // Where each call on this level was emitted, so a combinator can find members declared earlier.
  const nodeAtOffset = new Map<number, WorkflowNode>()
  const offsetOfNode = new Map<WorkflowNode, number>()

  const contextAlternation = contextNames.map(escapeRegExp).join('|')
  const allMethods = Object.keys(PRIMITIVES)
  const operandMethods = allMethods.filter((method) => method !== 'CreateParallel')
  const callSource = (methods: string[]): string =>
    `(?<![\\w.])(?:${contextAlternation})\\.(${methods.join('|')})\\s*(?:<[^()]*>)?\\s*\\(`
  const combinatorSource = '(?<![\\w.])(?:System\\.Threading\\.Tasks\\.)?Task\\.(WhenAll|WhenAny)\\s*(?:<[^()]*>)?\\s*\\('

  interface LineEvent {
    start: number
    open: number
    method?: string
    combinator?: 'WhenAll' | 'WhenAny'
    /** The call is to a local function or lambda of the workflow. */
    local?: string
  }

  /** Every durable call and Task.WhenAll/WhenAny on one masked line, left to right. */
  const lineEvents = (maskedLine: string, lineStart: number): LineEvent[] => {
    const events: LineEvent[] = []
    if (contextAlternation !== '') {
      const calls = new RegExp(callSource(allMethods), 'g')
      let found: RegExpExecArray | null
      while ((found = calls.exec(maskedLine)) !== null) {
        events.push({ start: lineStart + found.index, open: lineStart + found.index + found[0].length - 1, method: found[1] })
      }
    }
    const combinators = new RegExp(combinatorSource, 'g')
    let found: RegExpExecArray | null
    while ((found = combinators.exec(maskedLine)) !== null) {
      events.push({
        start: lineStart + found.index,
        open: lineStart + found.index + found[0].length - 1,
        combinator: found[1] as 'WhenAll' | 'WhenAny',
      })
    }
    for (const localName of allLocals.keys()) {
      const localCalls = new RegExp(`(?<![\\w.])${escapeRegExp(localName)}\\s*\\(`, 'g')
      while ((found = localCalls.exec(maskedLine)) !== null) {
        events.push({ start: lineStart + found.index, open: lineStart + found.index + found[0].length - 1, local: localName })
      }
    }
    return events.sort((a, b) => a.start - b.start)
  }

  const containsDurable = (start: number, end: number): boolean =>
    contextAlternation !== '' && new RegExp(callSource(operandMethods)).test(masked.slice(start, end))

  /** Build the node for the durable call whose `(` is at `openIdx`. */
  const buildPrimitive = (method: string, callStart: number, openIdx: number): WorkflowNode => {
    const info = PRIMITIVES[method]
    const closeIdx = findCloseParen(masked, openIdx)
    const callEnd = closeIdx === -1 ? body.length : closeIdx
    const callText = body.slice(callStart, callEnd + 1)
    const args = parseCallArguments(body, masked, openIdx, callEnd)
    const absLine = lineOfOffset(callStart)

    // The call's own name: argument. Names of steps inside a lambda argument are not it.
    const nameArg = callName(args, method)

    const node: WorkflowNode = {
      id: nextId(info.idPrefix),
      kind: info.kind,
      label: nameArg ?? method.replace(/Async$/, '').replace(/([A-Z])/g, ' $1').toLowerCase().trim(),
      sourceLine: absLine,
    }
    const config = extractCSharpConfig(configText(args))

    if (info.kind === 'invoke') {
      const fnMatch = callText.match(/InvokeAsync\s*<\s*[\w,\s]+\s*>\s*\(\s*(?:functionName:\s*)?\s*"([^"]+)"/)
      if (fnMatch) node.target = fnMatch[1]
      if (config.tenantId) node.tenantId = config.tenantId
    }

    if (info.kind === 'parallel' || info.kind === 'map') {
      if (info.kind === 'map') {
        // An item function with no durable operation draws no branch (DV-40).
        node.branches = branchesFromMapCall(args).filter((branch) => hasOperation(branch.nodes))
      } else if (method === 'CreateParallel') {
        const lineStart = lineStarts[lineIndexOf(callStart)]
        const handleName = masked.slice(lineStart, callStart).match(/(\w+)\s*=\s*(?:await\s+)?$/)?.[1]
        node.branches = branchesFromHandle(handleName, callEnd)
      } else {
        node.branches = branchesFromParallelCall(openIdx, callEnd)
      }
      // The arguments were read as branches, so they are not scanned again.
      if (method !== 'CreateParallel') consumedSpans.push({ start: callStart, end: callEnd + 1 })
      if (config.nestingType) node.nestingType = config.nestingType
      if (config.completionConfig) node.completionConfig = config.completionConfig
      if (config.stepSemantics) node.stepSemantics = config.stepSemantics
      if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
    }

    if (info.kind === 'runInChildContext') {
      if (config.nestingType) node.nestingType = config.nestingType
      if (config.subType) node.subType = config.subType
      const childFunction = args.map((arg) => resolveFunction(arg)).find((resolved) => resolved !== undefined)
      node.children = childFunction?.nodes ?? []
      consumedSpans.push({ start: callStart, end: callEnd + 1 })
    }

    if (info.kind === 'step') {
      if (config.stepSemantics) node.stepSemantics = config.stepSemantics
      if (config.semanticsExplicit) node.semanticsExplicit = true
      if (config.subType) node.subType = config.subType
      if (config.retryStrategy) node.retryStrategy = config.retryStrategy
    }

    if (info.kind === 'createCallback' || info.kind === 'waitForCallback') {
      if (config.subType) node.subType = config.subType
      if (info.kind === 'waitForCallback' && config.retryStrategy) node.retryStrategy = config.retryStrategy
    }

    // The function of a step, a wait strategy, a condition check or a callback submitter runs as
    // that one operation, so its `if` and `throw` statements are not the workflow's conditions.
    if (info.kind !== 'parallel' && info.kind !== 'map' && info.kind !== 'runInChildContext') {
      consumedSpans.push({ start: callStart, end: callEnd + 1 })
    }

    nodeAtOffset.set(callStart, node)
    offsetOfNode.set(node, callStart)
    return node
  }

  interface Operand {
    branches: WorkflowBranch[]
    /** Nodes emitted earlier on this level that now belong to a branch. */
    remove: WorkflowNode[]
    /** Text of the operand that was built here and must not be scanned again. */
    spans: { start: number; end: number }[]
    /** The operand holds a durable call, resolved or not. */
    durable: boolean
  }

  /** Index of the bracket that closes the one at `openIdx`, or -1. */
  const findMatching = (openIdx: number): number => {
    let depth = 0
    for (let k = openIdx; k < masked.length; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth--
        if (depth === 0) return k
      }
    }
    return -1
  }

  /** Split the text between two offsets at top-level commas, leaving commas inside generic arguments alone. */
  const splitOperands = (from: number, to: number): { start: number; end: number }[] => {
    const parts: { start: number; end: number }[] = []
    let depth = 0
    let partStart = from
    const generic = /<[\w\s,.?<>[\]]*>/y
    for (let k = from; k < to; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (ch === '<' && depth === 0 && /\w/.test(masked[k - 1] ?? '')) {
        generic.lastIndex = k
        const found = generic.exec(masked)
        if (found && found.index + found[0].length <= to) k += found[0].length - 1
      } else if (ch === ',' && depth === 0) {
        parts.push({ start: partStart, end: k })
        partStart = k + 1
      }
    }
    parts.push({ start: partStart, end: to })
    return parts
  }

  /** Brace depth of `masked` at each offset, counted from the start of this block. */
  let depthTable: Int32Array | undefined
  const braceDepthAt = (pos: number): number => {
    if (!depthTable) {
      depthTable = new Int32Array(masked.length + 1)
      let depth = 0
      for (let k = 0; k < masked.length; k++) {
        depthTable[k] = depth
        if (masked[k] === '{') depth++
        else if (masked[k] === '}') depth--
      }
      depthTable[masked.length] = depth
    }
    return depthTable[pos]
  }

  /**
   * The operands a variable holds at offset `comb`: its last assignment, then the items added
   * with .Add(...). `topLevelOnly` takes assignments made directly in this block only, so a
   * declaration in a block of its own (a sibling of the one asking) does not count.
   */
  const resolveVariable = (
    name: string,
    comb: number,
    seen: ReadonlySet<string>,
    topLevelOnly: boolean,
  ): { operand: Operand; found: boolean } => {
    const operand: Operand = { branches: [], remove: [], spans: [], durable: false }
    const escaped = escapeRegExp(name)
    const before = masked.slice(0, comb)
    const assignment = new RegExp(`(?<![\\w.])${escaped}\\s*=(?![=>])\\s*`, 'g')
    let last: RegExpExecArray | null = null
    let found: RegExpExecArray | null
    // An assignment made in a nested block after the last one of this block (a variable set in a
    // loop) cannot be resolved to an operation, but the combinator still waits on a durable call.
    let nestedDurable = false
    while ((found = assignment.exec(before)) !== null) {
      if (!topLevelOnly || braceDepthAt(found.index) === 0) {
        last = found
        nestedDurable = false
      } else {
        const valueStart = found.index + found[0].length
        nestedDurable ||= containsDurable(valueStart, findStatementEnd(masked, valueStart))
      }
    }
    const nextSeen = new Set([...seen, name])
    const add = (other: Operand): void => {
      operand.branches.push(...other.branches)
      operand.remove.push(...other.remove)
      operand.spans.push(...other.spans)
      operand.durable ||= other.durable
    }
    let any = false
    if (nestedDurable) {
      any = true
      operand.durable = true
    }
    if (last) {
      any = true
      const valueStart = last.index + last[0].length
      add(resolveOperand(valueStart, findStatementEnd(masked, valueStart), comb, nextSeen))
    }
    const adds = new RegExp(`(?<![\\w.])${escaped}\\.Add\\s*\\(`, 'g')
    adds.lastIndex = last ? last.index : 0
    while ((found = adds.exec(before)) !== null) {
      const openIdx = found.index + found[0].length - 1
      const closeIdx = findCloseParen(masked, openIdx)
      if (closeIdx === -1) break
      const args = parseCallArguments(body, masked, openIdx, closeIdx)
      if (args.length === 1) {
        any = true
        add(resolveOperand(args[0].start, args[0].start + args[0].value.length, comb, nextSeen))
      }
      adds.lastIndex = closeIdx + 1
    }
    return { operand, found: any }
  }

  /** What a block that starts at `blockStart` of this one sees of it. */
  function makeOuter(blockStart: number): OuterScope {
    return {
      locals: () => allLocals,
      resolve: (name, seen) => {
        if (seen.has(name)) return undefined
        const variable = resolveVariable(name, blockStart, seen, true)
        if (variable.found) return variable.operand
        return outer?.resolve(name, seen)
      },
      remove: (node) => {
        const index = nodes.indexOf(node)
        if (index !== -1) {
          nodes.splice(index, 1)
          return true
        }
        return outer?.remove(node) ?? false
      },
    }
  }

  /**
   * Resolve one argument of a combinator (or one element of a list it is given) to branches.
   * `comb` is the offset of the combinator call: text before it was already scanned, text
   * after it has not been.
   */
  const resolveOperand = (rawStart: number, rawEnd: number, comb: number, seen: ReadonlySet<string>): Operand => {
    const result: Operand = { branches: [], remove: [], spans: [], durable: false }
    const merge = (other: Operand): void => {
      result.branches.push(...other.branches)
      result.remove.push(...other.remove)
      result.spans.push(...other.spans)
      result.durable ||= other.durable
    }
    let start = rawStart
    let end = rawEnd
    while (start < end && /\s/.test(masked[start])) start++
    while (end > start && /\s/.test(masked[end - 1])) end--
    if (start >= end) return result
    const fresh = start >= comb
    const text = masked.slice(start, end)

    // An inline durable call: ctx.StepAsync(...)
    if (contextAlternation !== '') {
      const callRe = new RegExp(callSource(operandMethods), 'y')
      callRe.lastIndex = start
      const call = callRe.exec(masked)
      if (call && findCloseParen(masked, start + call[0].length - 1) === end - 1) {
        result.durable = true
        const existing = nodeAtOffset.get(start)
        let node: WorkflowNode | undefined
        if (existing) {
          if (nodes.includes(existing)) {
            node = existing
            result.remove.push(existing)
          }
        } else if (fresh) {
          node = buildPrimitive(call[1], start, start + call[0].length - 1)
          result.spans.push({ start, end })
        }
        if (node) result.branches.push({ name: node.label, dynamic: false, nodes: [node] })
        return result
      }
    }

    // A list: new[] { a, b }, new List<Task<T>> { a, b }, [a, b]
    let listOpen = -1
    if (text[0] === '[') listOpen = start
    else {
      const literal = /^new\b[^{}();]*(?:\(\s*\)\s*)?\{/.exec(text)
      if (literal) listOpen = start + literal[0].length - 1
    }
    if (listOpen !== -1 && findMatching(listOpen) === end - 1) {
      for (const element of splitOperands(listOpen + 1, end - 1)) merge(resolveOperand(element.start, element.end, comb, seen))
      return result
    }

    // A dynamic list: items.Select(i => ctx.StepAsync(...))
    const select = /\.\s*Select\s*(?:<[^()]*>)?\s*\(/.exec(text)
    if (select) {
      const openIdx = start + select.index + select[0].length - 1
      const closeIdx = findCloseParen(masked, openIdx)
      const lambdaArg = closeIdx === -1
        ? undefined
        : parseCallArguments(body, masked, openIdx, closeIdx).find((arg) => arg.value.includes('=>'))
      const lambda = lambdaArg ? parseLambda(masked.slice(lambdaArg.start, lambdaArg.start + lambdaArg.value.length), lambdaArg.start) : undefined
      if (lambdaArg && lambda && containsDurable(lambda.bodyStart, lambda.bodyEnd)) {
        result.durable = true
        let mapped: WorkflowNode[]
        if (fresh) {
          mapped = resolveFunction(lambdaArg)?.nodes ?? []
          if (mapped.length > 0) result.spans.push({ start, end })
        } else {
          mapped = [...offsetOfNode]
            .filter(([node, offset]) => offset >= lambda.bodyStart && offset < lambda.bodyEnd && nodes.includes(node))
            .map(([node]) => node)
          result.remove.push(...mapped)
        }
        if (mapped.length > 0) result.branches.push({ name: mapped[0].label, dynamic: true, nodes: mapped })
      }
      return result
    }

    // A variable: its last assignment before the combinator, then the items added with .Add(...)
    if (/^[A-Za-z_]\w*$/.test(text) && !seen.has(text)) {
      const variable = resolveVariable(text, comb, seen, false)
      merge(variable.operand)
      // Not declared in this block: the enclosing blocks of the same function.
      if (!variable.found && outer) {
        const enclosing = outer.resolve(text, seen)
        if (enclosing) merge(enclosing)
      }
      return result
    }

    result.durable = containsDurable(start, end)
    return result
  }

  /** Task.WhenAll / Task.WhenAny over durable operations, as a combinator with one branch per operation. */
  function handleCombinator(which: 'WhenAll' | 'WhenAny', callStart: number, openIdx: number): void {
    const closeIdx = findCloseParen(masked, openIdx)
    if (closeIdx === -1) return
    const merged: Operand = { branches: [], remove: [], spans: [], durable: false }
    for (const arg of splitOperands(openIdx + 1, closeIdx)) {
      // A combinator passed to this one, as in Task.WhenAll(Task.WhenAll(a, b), c), finishes first,
      // so it's drawn before this one, as a node of its own. Drawing it inside a branch would need
      // the renderer to nest a combinator in a branch.
      const inner = /^\s*Task\s*\.\s*(WhenAll|WhenAny)\s*\(/.exec(masked.slice(arg.start, arg.end))
      if (inner) {
        const innerStart = arg.start + inner[0].search(/Task/)
        const innerOpen = arg.start + inner[0].length - 1
        const before = nodes.length
        handleCombinator(inner[1] as 'WhenAll' | 'WhenAny', innerStart, innerOpen)
        const innerClose = findCloseParen(masked, innerOpen)
        if (innerClose !== -1) consumedSpans.push({ start: innerStart, end: innerClose + 1 })
        merged.durable ||= nodes.length > before
        continue
      }
      const operand = resolveOperand(arg.start, arg.end, callStart, new Set())
      merged.branches.push(...operand.branches)
      merged.remove.push(...operand.remove)
      merged.spans.push(...operand.spans)
      merged.durable ||= operand.durable
    }
    // Task.Run and other tasks that hold no durable operation are not a combinator of interest.
    if (!merged.durable) return

    for (const member of merged.remove) {
      const index = nodes.indexOf(member)
      if (index !== -1) nodes.splice(index, 1)
      else outer?.remove(member)
    }
    consumedSpans.push(...merged.spans)
    const node: WorkflowNode = {
      id: nextId('combinator'),
      kind: which === 'WhenAll' ? 'promiseAll' : 'promiseRace',
      label: `Task.${which}`,
      sourceLine: lineOfOffset(callStart),
      noOperation: true,
    }
    if (merged.branches.length > 0) node.branches = merged.branches
    nodes.push(node)
  }

  // Local functions and `Func<Task>` lambdas of this block that hold durable calls and are called
  // from it. Their operations are drawn where they are called, not where they are declared.
  const localDeclaration = /^(?:static\s+)?(?:async\s+)?(?:[\w<>,\[\]?.]+\s+)(\w+)\s*(?:<[^()]*>)?\s*\(([^()]*)\)\s*(\{|=>)?\s*$/
  const localLambda = /^(?:Func|Action)\s*(?:<[^=;]*>)?\s+(\w+)\s*=\s*(?=(?:static\s+)?(?:async\s+)?(?:\(|\w+\s*=>))/
  const notFunctionNames = new Set(['if', 'while', 'for', 'foreach', 'switch', 'catch', 'using', 'lock', 'return', 'await', 'new', 'throw', 'fixed', 'else'])
  const allLocals = new Map<string, LocalFunction>(outer?.locals() ?? [])
  if (contextAlternation !== '') {
    for (let i = 0; i < lines.length; i++) {
      const text = maskedLines[i].trim()
      if (text === '' || braceDepthAt(lineStarts[i]) !== 0 || isConsumed(lineStarts[i])) continue
      let name: string | undefined
      let bodyStart = -1
      let bodyEnd = -1
      let declEnd = -1
      const lambda = localLambda.exec(text)
      const method = lambda ? undefined : localDeclaration.exec(text)
      if (lambda) {
        name = lambda[1]
        const valueStart = lineStarts[i] + maskedLines[i].indexOf(text) + lambda[0].length
        const valueEnd = findStatementEnd(masked, valueStart)
        const info = parseLambda(masked.slice(valueStart, valueEnd), valueStart)
        if (info) {
          bodyStart = info.bodyStart
          bodyEnd = info.bodyEnd
          declEnd = valueEnd + 1
        }
      } else if (method && !notFunctionNames.has(method[1]) && !notFunctionNames.has(text.split(/\s+/)[0])) {
        name = method[1]
        let arrow = method[3]
        let searchFrom = lineStarts[i] + maskedLines[i].length
        if (!arrow) {
          const next = skipSpace(searchFrom)
          if (masked[next] === '{') arrow = '{'
          else if (masked.startsWith('=>', next)) arrow = '=>'
          searchFrom = arrow === '{' ? next + 1 : next + 2
        } else {
          searchFrom = lineStarts[i] + maskedLines[i].length
          searchFrom = masked.lastIndexOf(arrow, searchFrom) + arrow.length
        }
        if (arrow === '{') {
          bodyStart = searchFrom
          bodyEnd = findBlockEnd(masked, bodyStart)
          declEnd = bodyEnd + 1
        } else if (arrow === '=>') {
          bodyStart = searchFrom
          bodyEnd = findStatementEnd(masked, bodyStart)
          declEnd = bodyEnd + 1
        }
      }
      if (!name || bodyStart < 0 || !containsDurable(bodyStart, bodyEnd)) continue
      const declStart = lineStarts[i]
      const callPattern = new RegExp(`(?<![\\w.])${escapeRegExp(name)}\\s*\\(`, 'g')
      let called = false
      let callMatch: RegExpExecArray | null
      while ((callMatch = callPattern.exec(masked)) !== null) {
        if (callMatch.index < declStart || callMatch.index >= declEnd) {
          called = true
          break
        }
      }
      if (!called) continue
      allLocals.set(name, { text: body.slice(bodyStart, bodyEnd), line: lineOfOffset(bodyStart) })
      consumedSpans.push({ start: declStart, end: declEnd })
    }
  }

  /**
   * When the text at `pos` is a branch of a `cond ? a : b` expression, the parts of that expression:
   * its condition, the two branches and the end of the statement. Undefined otherwise.
   */
  const findTernary = (pos: number): { condition: string; trueRange: [number, number]; falseRange: [number, number]; questionPos: number; end: number } | undefined => {
    let startBound = 0
    let depth = 0
    for (let k = pos - 1; k >= 0; k--) {
      const ch = masked[k]
      if (ch === ')' || ch === ']') depth++
      else if (ch === '}') {
        if (depth === 0) {
          startBound = k + 1
          break
        }
        depth++
      } else if (ch === '(' || ch === '[' || ch === '{') {
        if (depth === 0) {
          startBound = k + 1
          break
        }
        depth--
      } else if (ch === ';' && depth === 0) {
        startBound = k + 1
        break
      }
    }
    const endBound = findStatementEnd(masked, pos)
    // Pair each top-level `?` with its `:`. A nullable type's `?` stays unpaired.
    const open: number[] = []
    const pairs: { question: number; colon: number }[] = []
    depth = 0
    for (let k = startBound; k < endBound; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (depth === 0 && ch === '?') {
        const next = masked[k + 1]
        if (next !== '?' && next !== '.' && next !== '[' && masked[k - 1] !== '?') open.push(k)
        else if (next === '?') k++
      } else if (depth === 0 && ch === ':' && masked[k + 1] !== ':' && masked[k - 1] !== ':') {
        const question = open.pop()
        if (question !== undefined) pairs.push({ question, colon: k })
      }
    }
    const pair = pairs.filter((candidate) => candidate.question < pos).sort((a, b) => a.question - b.question)[0]
    if (!pair || pos >= endBound) return undefined
    let conditionText = body.slice(startBound, pair.question)
    const maskedCondition = masked.slice(startBound, pair.question)
    // Drop what precedes the condition: `var id =`, `return`, and earlier call arguments.
    let cut = 0
    let nesting = 0
    for (let k = 0; k < maskedCondition.length; k++) {
      const ch = maskedCondition[k]
      if (ch === '(' || ch === '[' || ch === '{') nesting++
      else if (ch === ')' || ch === ']' || ch === '}') nesting--
      else if (nesting === 0 && ch === ',') cut = k + 1
      else if (nesting === 0 && ch === '=' && !'=!<>'.includes(maskedCondition[k - 1] ?? '') && maskedCondition[k + 1] !== '=' && maskedCondition[k + 1] !== '>') cut = k + 1
    }
    conditionText = conditionText.slice(cut).replace(/^\s*return\b/, '').replace(/\s+/g, ' ').trim()
    return {
      condition: conditionText,
      trueRange: [pair.question + 1, pair.colon],
      falseRange: [pair.colon + 1, endBound],
      questionPos: pair.question,
      end: endBound,
    }
  }

  // Durable calls held in a variable at the top of this block and not awaited where they start.
  const taskStarts: TaskStart[] = []
  const startedTaskName = (callStart: number, openIdx: number): { name: string; end: number } | undefined => {
    if (braceDepthAt(callStart) !== 0) return undefined
    const closeIdx = findCloseParen(masked, openIdx)
    if (closeIdx === -1 || masked[skipSpace(closeIdx + 1)] !== ';') return undefined
    const boundary = Math.max(masked.lastIndexOf(';', callStart), masked.lastIndexOf('{', callStart), masked.lastIndexOf('}', callStart))
    const assigned = masked.slice(boundary + 1, callStart).trim()
      .match(/^(?:(?:[\w.?[\]]+(?:<[^;=()]*>)?)\s+)?(\w+)\s*=$/)
    if (!assigned || ['return', 'await', 'throw', 'yield'].includes(assigned[1])) return undefined
    return { name: assigned[1], end: skipSpace(closeIdx + 1) + 1 }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const absLine = baseLineOffset + i

    if (line === '') continue
    if (consumedRanges.some((range) => lineStarts[i] >= range.start && lineStarts[i] < range.end)) continue

    // A line that starts inside a call already read (a ParallelAsync argument, a combinator) holds no statement of its own.
    const insideConsumed = isConsumed(lineStarts[i])

    const statementStart = lineStarts[i] + (lines[i].length - lines[i].trimStart().length)

    // if / else if / else chain → one condition node per clause
    if (!insideConsumed && /^if\s*\(/.test(line)) {
      const chain = readIfChain(statementStart)
      if (chain) {
        nodes.push(...emitClauseChain(chain.clauses))
        // Land on the closing line; the for loop's i++ moves past it.
        i = Math.max(i, lineIndexOf(chain.end - 1))
        continue
      }
    }

    // try / catch / finally → try body, then one `on <Exception>` condition per catch
    if (!insideConsumed && /^try\b/.test(line)) {
      const statement = readTryStatement(statementStart)
      if (statement) {
        const hasFinally = statement.finallyNodes.length > 0
        if (statement.tryNodes.length === 0) {
          // A try with no durable work inside has no group to draw. A catch that holds durable work
          // stays an "on error" decision so its operations are not lost. A catch that holds none (a
          // guard that only returns) is not a decision of the workflow.
          const catches = statement.catches.filter((clause) => clause.nodes.length > 0)
          nodes.push(...emitClauseChain(catches, { elseReturns: statement.tryEnds && !hasFinally }))
        } else {
          const blockNodes = statement.tryNodes
          const lastBlock = blockNodes[blockNodes.length - 1]
          // With a finally block the run still passes through it, so nothing is marked as leaving.
          if (statement.tryEnds && !hasFinally) {
            if (lastBlock.kind === 'condition') lastBlock.elseReturns = true
            else if (lastBlock.kind !== 'loop') lastBlock.exits = true
            if (statement.tryJump && loopScope && lastBlock.kind !== 'loop') markLoopJump(lastBlock, statement.tryJump)
          }
          const tryCatches: TryCatch[] = statement.catches.map((clause) => {
            const jump = clause.loopJump?.kind
            const last = clause.nodes[clause.nodes.length - 1]
            if (last) {
              if (clause.returns && !hasFinally) {
                if (last.kind === 'condition') last.elseReturns = true
                else if (last.kind !== 'loop') last.exits = true
                if (jump && last.kind !== 'loop') markLoopJump(last, jump)
              }
            }
            return {
              label: clause.errorLabel ?? 'error',
              count: clause.nodes.length,
              ...(!last && clause.returns && !hasFinally ? (jump ? { loopJump: jump } : { exits: true }) : {}),
              sourceLine: clause.line,
            }
          })
          nodes.push({
            id: nextId('try'),
            kind: 'try',
            label: 'try',
            bodyCount: blockNodes.length,
            catches: tryCatches,
            sourceLine: absLine,
          })
          nodes.push(...blockNodes)
          for (const clause of statement.catches) nodes.push(...clause.nodes)
        }
        nodes.push(...statement.finallyNodes)
        i = Math.max(i, lineIndexOf(statement.end - 1))
        continue
      }
    }

    // for / foreach / while / do-while → loop node followed by the loop body.
    // The opening brace is either at the end of the line or alone on the next one.
    const loopHead = insideConsumed ? undefined : parseCStyleLoopHead(line)
    if (loopHead && (loopHead.rest === '{' || loopHead.rest === '')) {
      let braceLine = i
      let braceIdx = -1
      if (loopHead.rest === '{') {
        braceIdx = lineStarts[i] + lines[i].replace(/\s*\/\/.*$/, '').trimEnd().length - 1
      } else {
        let next = i + 1
        while (next < lines.length && lines[next].trim() === '') next++
        if (next < lines.length && lines[next].trim() === '{') {
          braceLine = next
          braceIdx = lineStarts[next] + lines[next].indexOf('{')
        }
      }

      if (braceIdx >= 0) {
        const loopEnd = findBlockEnd(masked, braceIdx + 1)
        const loopBody = body.slice(braceIdx + 1, loopEnd)
        const scope: LoopScope = {}
        const bodyNodes = extractNodes(loopBody, contextNames, source, baseLineOffset + braceLine, resolving, makeOuter(braceIdx + 1), scope)

        if (bodyNodes.length > 0) {
          const header = loopHead.keyword === 'do'
            ? doWhileCondition(body, loopEnd)
            : loopHead.header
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
          scope.loop = loopNode
          nodes.push(loopNode)
          nodes.push(...bodyNodes)
          // Land on the closing brace line; the for loop's i++ moves past it.
          i = braceLine + loopBody.split('\n').length - 1
          continue
        }
      }
    }

    // Durable primitives and Task.WhenAll / Task.WhenAny, every call on the line in source order
    for (const event of lineEvents(maskedLines[i], lineStarts[i])) {
      if (isConsumed(event.start)) continue
      if (event.local) {
        const local = allLocals.get(event.local)
        if (local && !resolving.has(event.local)) {
          nodes.push(...extractNodes(local.text, contextNames, source, local.line, new Set([...resolving, event.local]), undefined, loopScope))
        }
      } else if (event.combinator) {
        handleCombinator(event.combinator, event.start, event.open)
      } else {
        // An operation in a branch of `cond ? a : b` runs only when that branch is taken.
        const ternary = findTernary(event.start)
        if (ternary) {
          const line = lineOfOffset(ternary.questionPos)
          const trueNodes = nodesInRange(ternary.trueRange[0], ternary.trueRange[1])
          const falseNodes = nodesInRange(ternary.falseRange[0], ternary.falseRange[1])
          consumedSpans.push({ start: ternary.questionPos, end: ternary.end })
          nodes.push(...emitClauseChain([
            { kind: 'if', condition: ternary.condition, nodes: trueNodes, returns: false, line },
            { kind: 'else', nodes: falseNodes, returns: false, line },
          ]))
          continue
        }
        const node = buildPrimitive(event.method!, event.start, event.open)
        nodes.push(node)
        const started = startedTaskName(event.start, event.open)
        if (started) taskStarts.push({ name: started.name, node, offset: event.start, end: started.end })
      }
    }
  }

  groupStartedTogether(nodes, taskStarts, masked)
  return nodes
}

/** A durable call held in a variable: `offset` is where its call starts in the block, `end` where its statement ends. */
interface TaskStart {
  name: string
  node: WorkflowNode
  offset: number
  end: number
}

/**
 * DV-3: a durable call starts when it is called, so operations started one after another and
 * awaited only afterwards run at the same time. They are drawn like the branches of a
 * combinator. A start is `var t = ctx.StepAsync(...);` at the top of this block, and it counts
 * when `await t` is the first use of `t` and also sits at the top of this block. Two or more
 * starts before the first await of any of them make a group, which takes the place of the first
 * start. Operations between the starts and the awaits stay in the sequence after it.
 */
function groupStartedTogether(nodes: WorkflowNode[], starts: TaskStart[], mask: string): void {
  if (starts.length < 2) return
  const depth = new Int32Array(mask.length + 1)
  for (let i = 0; i < mask.length; i++) {
    depth[i + 1] = depth[i] + (mask[i] === '{' ? 1 : mask[i] === '}' ? -1 : 0)
  }

  const eligible: Array<{ start: TaskStart; awaitAt: number }> = []
  for (const start of starts) {
    // A combinator already took it, or it sits in another block's sequence.
    if (!nodes.includes(start.node)) continue
    const reassigned = starts.find((other) => other.name === start.name && other.offset > start.offset)
    const limit = reassigned ? reassigned.offset : mask.length
    const use = new RegExp(`(?<![\\w.])${escapeRegExp(start.name)}\\b`, 'g')
    use.lastIndex = start.end
    const first = use.exec(mask)
    // The first use must be `await t`, at the top of this block.
    if (!first || first.index >= limit || depth[first.index] !== 0) continue
    const awaitWord = /\bawait\s+$/.exec(mask.slice(Math.max(0, first.index - 20), first.index))
    if (!awaitWord) continue
    eligible.push({ start, awaitAt: first.index - awaitWord[0].length })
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
      id: nextId('combinator'),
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

/**
 * Source line for the End node: the start of the final return or throw
 * statement, or the last line of the body when it ends some other way.
 */
function endLine(workflowBody: string, workflowOffset: number): number {
  const masked = maskLiterals(workflowBody)
  const start = lastStatementStart(masked)
  if (start !== -1 && /^(?:return|throw)\b/.test(masked.slice(start))) {
    return workflowOffset + countNewlines(workflowBody, 0, start)
  }
  return lastContentLine(workflowBody, workflowOffset)
}

/**
 * Config-level flags read from the arguments of a durable call.
 */
interface CSharpConfigFlags {
  nestingType?: string
  completionConfig?: string
  stepSemantics?: string
  /** The call names its semantics and the name is the default, at least once. */
  semanticsExplicit?: boolean
  retryStrategy?: string
  tenantId?: string
  subType?: string
  maxConcurrency?: number
}

/** A ratio literal such as `0.5`, `.25d` or `1`, shown as a percentage. */
function ratioPercent(text: string): string | undefined {
  const match = text.match(/^(\d*\.?\d+)\s*[dDfFmM]?\b/)
  if (!match) return undefined
  return `${Math.round(Number(match[1]) * 100 * 1000) / 1000}%`
}

/**
 * Label for `new CompletionConfig { MinSuccessful = 1, ToleratedFailureCount = 2, ... }`,
 * written like the Go and Rust parsers write it.
 */
function completionInitializerLabel(searchText: string): string | undefined {
  const init = searchText.match(/new\s+CompletionConfig\s*(?:\(\s*\)\s*)?\{([^{}]*)\}/)
  if (!init) return undefined
  const parts: string[] = []
  const min = init[1].match(/\bMinSuccessful\s*=\s*(\d+)/)
  if (min) parts.push(`minSuccessful:${min[1]}`)
  const count = init[1].match(/\bToleratedFailureCount\s*=\s*(\d+)/)
  if (count) parts.push(`toleratedFailures:${count[1]}`)
  const pct = init[1].match(/\bToleratedFailurePercentage\s*=\s*([\d.]+\w*)/)
  const pctLabel = pct ? ratioPercent(pct[1]) : undefined
  if (pctLabel) parts.push(`toleratedPct:${pctLabel}`)
  return parts.length > 0 ? parts.join(' ') : 'completion'
}

/** Short label for the value of `RetryStrategy = ...`: `RetryStrategy.None`, `RetryStrategy.Exponential`, `MyStrategy`. */
function retryStrategyLabel(searchText: string): string | undefined {
  const match = searchText.match(/\bRetryStrategy\s*=\s*(?:new\s+)?((?:[A-Za-z_]\w*\s*\.\s*)*[A-Za-z_]\w*)/)
  return match?.[1].replace(/\s+/g, '')
}

function extractCSharpConfig(searchText: string): CSharpConfigFlags {
  const flags: CSharpConfigFlags = {}

  const nesting = searchText.match(/\bNestingType\s*=\s*NestingType\.(\w+)/)
  if (nesting) flags.nestingType = nesting[1].toUpperCase()

  const completion = searchText.match(/\bCompletionConfig\s*=\s*CompletionConfig\.(\w+)\(\s*\)/)
  if (completion) flags.completionConfig = completion[1].replace(/([A-Z])/g, ' $1').toLowerCase().trim()
  else {
    const initializer = completionInitializerLabel(searchText)
    if (initializer) flags.completionConfig = initializer
  }

  const semantics = searchText.match(/Semantics\s*=\s*StepSemantics\.(\w+)/)
  if (semantics) {
    flags.stepSemantics = normalizeStepSemantics(semantics[1])
    if (!flags.stepSemantics && /^AtLeastOnce(?:PerRetry)?$/.test(semantics[1])) flags.semanticsExplicit = true
  }

  const retry = retryStrategyLabel(searchText)
  if (retry) flags.retryStrategy = retry

  const tenant = searchText.match(/TenantId\s*=\s*"([^"]+)"/)
  if (tenant) flags.tenantId = tenant[1]

  const subType = searchText.match(/SubType\s*=\s*"([^"]+)"/)
  if (subType) flags.subType = subType[1]

  const concurrency = searchText.match(/MaxConcurrency\s*=\s*(\d+)/)
  if (concurrency) flags.maxConcurrency = Number(concurrency[1])

  return flags
}

/** Find the nearest ancestor directory that contains a .csproj file. */
function findProjectRoot(startDir: string): string | undefined {
  let dir = startDir
  while (true) {
    try {
      if (readdirSync(dir).some((entry) => entry.endsWith('.csproj'))) return dir
    } catch {
      return undefined
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** The most .cs files one class search reads. A solution rarely has more below its root. */
const MAX_FILES_READ = 5000

/** Find a class definition in the project tree, starting at the handler directory and ending at the solution or repository root. */
function findClassSource(handlerPath: string, className: string): { path: string; source: string } | undefined {
  let root = findProjectRoot(dirname(handlerPath)) ?? dirname(handlerPath)
  const classPattern = new RegExp(`\\b(?:class|record|struct)\\s+${className}\\b`)
  const seen = new Set<string>()
  let filesRead = 0

  const walk = (dir: string): { path: string; source: string } | undefined => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const entry of entries) {
      if (filesRead > MAX_FILES_READ) return undefined
      if (['bin', 'obj', '.git', 'node_modules'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        const found = walk(path)
        if (found) return found
      } else if (entry.name.endsWith('.cs') && !seen.has(path)) {
        seen.add(path)
        filesRead++
        try {
          const source = readFileSync(path, 'utf-8')
          if (classPattern.test(source)) return { path, source }
        } catch {
          // Skip unreadable files.
        }
      }
    }
    return undefined
  }

  for (let i = 0; i < 6; i++) {
    const found = walk(root)
    if (found) return found
    // A sibling project lives in the same solution or repository, so the search ends there.
    if (isSearchBoundary(root)) break
    const parent = dirname(root)
    if (parent === root) break
    root = parent
  }
  return undefined
}

/** Does the directory hold a solution file or a git repository, the top of where a shared class can live? */
function isSearchBoundary(dir: string): boolean {
  try {
    return readdirSync(dir).some((entry) => entry === '.git' || entry.endsWith('.sln') || entry.endsWith('.slnx'))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class CSharpParser implements Parser {
  extensions = ['.cs']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    // Comments are blanked first so brackets and braces in them cannot be read as code.
    const source = blankComments(readFileSync(filePath, 'utf-8'))
    const fileName = basename(filePath, '.cs')
    const name = options?.name ?? fileName

    // Find the workflow function name from DurableFunction.WrapAsync or the
    // [DurableExecution] annotations model.
    const workflowReference = findWorkflowFunctionName(source) ?? findAnnotatedWorkflowFunction(source)
    if (!workflowReference) {
      throw new Error(`No DurableFunction.WrapAsync call or [DurableExecution] method found in ${filePath}`)
    }

    let workflowSource = source
    let workflowName = workflowReference
    let workflowFile = filePath
    const separator = workflowReference.lastIndexOf('.')
    if (separator !== -1) {
      const className = workflowReference.slice(0, separator)
      workflowName = workflowReference.slice(separator + 1)
      const classPattern = new RegExp(`\\b(?:class|record|struct)\\s+${className}\\b`)
      if (!classPattern.test(source)) {
        const external = findClassSource(filePath, className)
        if (external) {
          workflowSource = blankComments(external.source)
          workflowFile = external.path
        }
      }
    }

    // Find and extract the workflow function body
    const workflowMethod = findMethodBody(workflowSource, workflowName)
    if (!workflowMethod) {
      throw new Error(`Workflow function '${workflowReference}' not found in ${filePath}`)
    }
    const { body: workflowBody, startLine: workflowOffset } = workflowMethod

    const contextNames = findContextParam(workflowSource)

    const workflowNodes = extractNodes(workflowBody, contextNames, workflowSource, workflowOffset)

    const startNode: WorkflowNode = {
      id: 'node_start',
      kind: 'start',
      label: 'Start',
      sourceLine: workflowOffset,
    }
    const endNode: WorkflowNode = {
      id: 'node_end',
      kind: 'end',
      label: 'End',
      sourceLine: endLine(workflowBody, workflowOffset),
    }
    const allNodes = [startNode, ...workflowNodes, endNode]
    // The .NET SDK has no handler-level defaults. This only strips the semanticsExplicit marker.
    applyHandlerDefaults(allNodes)
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)

    return {
      name,
      nodes: allNodes,
      edges,
      ...(workflowFile !== filePath ? { sourceFile: workflowFile } : {}),
    }
  }
}
