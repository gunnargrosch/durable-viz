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
import type { WorkflowNode, WorkflowBranch, WorkflowEdge, WorkflowGraph, TryCatch } from '../graph.js'
import { applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, markRangeEnd, normalizeStepSemantics, keepFirstUse } from '../graph.js'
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

/**
 * The loop scope of a block. Inside a `switch` section a `break` leaves the switch, not the loop, so
 * it's no jump of the loop (DV-55). A `continue` still belongs to the loop.
 */
interface CSharpScope extends LoopScope {
  inSwitch?: boolean
  /** The switch is not in a loop, so a `continue` or `break` here jumps to no loop. The scope only tells a section from other code. */
  noLoop?: boolean
  /** The block is the body of a `ForEach` callback, where a `return` ends one pass of the loop. */
  endsPass?: boolean
}

/** How a block ends its path: with a return or throw (`exit`), or a `continue` or `break` of the loop around it. */
interface BranchEnd {
  kind: 'exit' | 'continue' | 'break'
  /** The block ends with a `throw`, which an enclosing try catches (DV-47). */
  throws: boolean
  /** The `break` leaves the `switch` around it, not a loop: the graph sends it past the whole switch (DV-55). */
  leavesSwitch?: boolean
  /** The block ends with `goto case x;` or `goto default;`: where the label is in the text given (DV-55). */
  gotoSpan?: [number, number]
}

/**
 * Whether the last statement of a block is a return, a throw, or (in a loop) a continue or break. In a
 * `switch` section a `break` leaves the switch, at any depth; the `break` that ends the section itself
 * (`caseEnd`) only rejoins after the switch, like any section, so it ends nothing. A `goto case` or
 * `goto default` in a section jumps to another section (DV-55).
 */
function branchEnd(masked: string, scope: LoopScope | undefined, caseEnd = false): BranchEnd | undefined {
  const start = lastStatementStart(masked)
  if (start === -1) return undefined
  const text = masked.slice(start)
  if (/^return\b/.test(text)) return (scope as CSharpScope | undefined)?.endsPass ? { kind: 'continue', throws: false } : { kind: 'exit', throws: false }
  if (/^throw\b/.test(text)) return { kind: 'exit', throws: true }
  if (!scope) return undefined
  if ((scope as CSharpScope).inSwitch) {
    const target = /^goto\s+(?:(default)|case\s+([^;]*?))\s*;?\s*$/sd.exec(text)
    if (target) {
      // Where the label is in the text given, for the caller to read it unmasked.
      const label = target.indices?.[2]
      return { kind: 'break', throws: false, leavesSwitch: true, gotoSpan: label ? [start + label[0], start + label[1]] : [-1, -1] }
    }
  }
  const jump = /^(continue|break)\s*;?\s*$/.exec(text)?.[1] as 'continue' | 'break' | undefined
  if (!jump) return undefined
  if (jump === 'break' && (scope as CSharpScope).inSwitch) return caseEnd ? undefined : { kind: 'break', throws: false, leavesSwitch: true }
  if ((scope as CSharpScope).noLoop) return undefined
  return { kind: jump, throws: false }
}

/** The label a `goto` at the end of a block jumps to, read from the unmasked text: `default`, or the text of the `case` label. */
function gotoLabelOf(end: BranchEnd | undefined, body: string, base: number): string | undefined {
  if (!end?.gotoSpan) return undefined
  return end.gotoSpan[0] === -1 ? 'default' : body.slice(base + end.gotoSpan[0], base + end.gotoSpan[1]).replace(/\s+/g, ' ').trim()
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
    else if (ch === '<' && /\w/.test(masked[i - 1] ?? '') && /^<[\w.,\s<>?[\]]*>\s*\(/.test(masked.slice(i, closeIdx))) {
      // A generic argument list (`InvokeAsync<In, Out>(`): its commas don't separate arguments.
      i = skipGenerics(masked, i) - 1
    } else if (ch === ',' && depth === 0) {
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

/** A call's label: its name, or the method in words (`WaitAsync` gives `wait`). */
function primitiveLabel(method: string, name: string | undefined): string {
  return name ?? method.replace(/Async$/, '').replace(/([A-Z])/g, ' $1').toLowerCase().trim()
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
  /** The clause ends with a `throw` (DV-47). */
  throws?: boolean
  /** Absolute source line of the clause header. */
  line: number
  /** For a catch clause, the caught type as written, or `error` for a bare catch. */
  errorLabel?: string
  /** The clause ends with a `continue` or `break` of the loop in `scope`, or a `break` that leaves the `switch` it is in (`leavesSwitch`, DV-55). */
  loopJump?: { kind: 'continue' | 'break'; scope: LoopScope; leavesSwitch?: boolean }
  /** For a clause that ends with `goto case x;` or `goto default;`: the label, and the switch it is in (DV-55). */
  gotoLabel?: string
  gotoFrame?: SwitchFrame
  /** The labels of a switch section, as written. */
  labels?: string[]
  /** Operations in the clause's condition, drawn before it (DV-59). They run when the earlier clauses did not match. */
  pre?: WorkflowNode[]
}

/** Where the body of a clause or block sits in the text. */
interface ClauseBody {
  start: number
  end: number
  next: number
}

/** The `switch` being read: the first node of each of its sections by label, for a `goto case` to jump to (DV-55). */
interface SwitchFrame {
  targets: Map<string, WorkflowNode>
}
let switchFrames: SwitchFrame[] = []
/** The ways out of a switch section that are `goto case` or `goto default`: the edge from `node` labeled `label` goes to the section's first node. */
let gotoJumps: Array<{ node: WorkflowNode; label: string; frame: SwitchFrame; target: string }> = []

/** The fields `markRangeEnd` sets, to tell which nodes it touched. */
const JUMP_FIELDS = ['exits', 'loopJump', 'elseReturns', 'elseJump', 'doneExits', 'doneJump'] as const

/**
 * `markRangeEnd`, for a branch that ends with a `break` that leaves a switch (`leavesSwitch`): every way out
 * it marked is sent past the switch by the graph (`breaksSwitch`, DV-55). A `goto case` is the same, and
 * its edges are moved to the section's first node once the edges are built.
 */
function markEnd(list: WorkflowNode[], end: { kind: 'exit' | 'continue' | 'break'; throws?: boolean; leavesSwitch?: boolean }, jump?: { target: string; frame: SwitchFrame }): void {
  const fieldsOf = (node: WorkflowNode): unknown[] => JUMP_FIELDS.map((field) => node[field])
  const before = new Map<WorkflowNode, unknown[]>()
  const clauseJumps = new Map<TryCatch, string | undefined>()
  for (const node of list) {
    before.set(node, fieldsOf(node))
    for (const clause of node.catches ?? []) clauseJumps.set(clause, clause.loopJump)
  }
  markRangeEnd(list, end.kind, end.throws === true)
  if (!end.leavesSwitch) return
  for (const node of list) {
    const was = before.get(node) as unknown[]
    const now = fieldsOf(node)
    const changed = JUMP_FIELDS.filter((_, index) => was[index] !== now[index])
    if (changed.length > 0) {
      node.breaksSwitch = true
      if (jump) {
        // The edge of the way out: a guard's "yes", the "no" of a condition, a loop's "done" or a plain node's "break".
        const label = changed.includes('elseJump') ? 'no' : changed.includes('doneJump') ? 'done' : node.kind === 'condition' ? 'yes' : 'break'
        gotoJumps.push({ node, label, ...jump })
      }
    }
    for (const clause of node.catches ?? []) {
      if (clause.loopJump !== clauseJumps.get(clause)) clause.breaksSwitch = true
    }
  }
}

/**
 * A `goto case x;` or `goto default;` jumps to the first node of the section it names. The graph drew it as a
 * `break` out of the switch; move that edge to the section (DV-55). A section with no durable work has no
 * node to jump to: its edge stays the `break`.
 */
function moveGotoEdges(nodes: WorkflowNode[], edges: WorkflowEdge[]): void {
  const order = new Map(nodes.map((node, index) => [node.id, index]))
  for (const jump of gotoJumps) {
    const target = jump.frame.targets.get(jump.target)
    if (!target || !order.has(target.id) || !order.has(jump.node.id)) continue
    const edge = edges.find((candidate) => candidate.from === jump.node.id && (candidate.label === jump.label || (jump.label === 'break' && (candidate.label === undefined || candidate.label === 'next'))))
    if (!edge) continue
    edge.to = target.id
    // A guard's yes and a condition's no keep their label.
    if (edge.label === undefined || edge.label === 'break' || edge.label === 'next' || edge.label === 'done') edge.label = 'goto'
    if ((order.get(target.id) as number) <= (order.get(jump.node.id) as number)) edge.style = 'back'
    else delete edge.style
  }
}

/** The nodes whose `break` a switch inside has already sent past itself. */
const resolvedBreaks = new WeakSet<WorkflowNode>()

/** Whether a node, or a catch clause of it, leaves a switch with a `break` that no switch inside it has taken (DV-55). */
function leavesRegion(node: WorkflowNode): boolean {
  return !resolvedBreaks.has(node) && (node.breaksSwitch === true || (node.catches ?? []).some((clause) => clause.breaksSwitch === true))
}

/**
 * Mark the chain of a `switch` as `breakable` when a `break` in it, at any depth, leaves the switch: the
 * first node covers the rest of the chain (`breakSpan`), and the graph sends the `break` to where the whole
 * chain goes on to (DV-55). Another region that starts at the same node keeps its own span: a break in the
 * outer one is found past the inner one (`outerBreakSpans`).
 */
function markBreakable(flat: WorkflowNode[]): void {
  const leaving = flat.filter(leavesRegion)
  if (leaving.length === 0) return
  const span = flat.length - 1
  const head = flat[0]
  if (head.breakable) {
    if (head.breakSpan === undefined || span > head.breakSpan) head.outerBreakSpans = [...(head.outerBreakSpans ?? []), span]
  } else {
    head.breakable = true
    head.breakSpan = span
  }
  for (const node of leaving) resolvedBreaks.add(node)
}

/**
 * Turn a clause chain into flat nodes. A condition node is followed by its
 * body. A body that does not return skips the later clauses via `thenSkip`,
 * and an `else` body is plain nodes after the last condition's body.
 */
function emitClauseChain(chain: Clause[], options: { elseReturns?: boolean; elseJump?: 'continue' | 'break'; elseSwitch?: boolean } = {}): WorkflowNode[] {
  const guarded = chain.filter((clause) => clause.kind !== 'else')
  // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
  const isGuard = (clause: Clause) => clause.kind !== 'else' && clause.nodes.length === 0 && clause.returns
  const hasCondition = guarded.some((clause) => clause.nodes.length > 0 || isGuard(clause))
  interface Segment {
    pre: WorkflowNode[]
    cond?: WorkflowNode
    nodes: WorkflowNode[]
    returns: boolean
    throws?: boolean
    loopJump?: Clause['loopJump']
    goto?: { target: string; frame: SwitchFrame }
  }
  const segments: Segment[] = []
  // How the `no` side of the last condition ends, when an else with no durable calls ends the path.
  let elseEnd: 'exit' | 'continue' | 'break' | undefined
  let elseSwitch: { goto?: { target: string; frame: SwitchFrame } } | undefined
  const gotoOf = (clause: Clause): Segment['goto'] => clause.gotoLabel && clause.gotoFrame ? { target: clause.gotoLabel, frame: clause.gotoFrame } : undefined

  for (const [index, clause] of chain.entries()) {
    const pre = clause.pre ?? []
    // An earlier clause with nothing to draw still takes its cases, so an else must say which ones are left.
    const leftover = chain.slice(0, index).some((earlier) => earlier.kind !== 'else' && earlier.nodes.length === 0 && !earlier.returns)
    if (isGuard(clause)) {
      const label = clause.condition ?? ''
      segments.push({
        pre,
        cond: {
          id: nextId('cond'),
          kind: 'condition',
          label,
          condition: label,
          thenExits: true,
          ...(clause.throws && !clause.loopJump ? { throws: true } : {}),
          sourceLine: clause.line,
        },
        nodes: [],
        returns: true,
        loopJump: clause.loopJump,
        goto: gotoOf(clause),
      })
      continue
    }
    if (clause.nodes.length === 0) {
      // An else without durable calls that ends the path sends the "no" side to End, or to the loop.
      if (clause.kind === 'else' && clause.returns) {
        elseEnd = clause.loopJump?.kind ?? 'exit'
        if (clause.loopJump?.leavesSwitch) elseSwitch = { goto: gotoOf(clause) }
      }
      // A condition that holds operations still draws them, though nothing follows it.
      if (pre.length > 0) segments.push({ pre, nodes: [], returns: false })
      continue
    }
    if (clause.kind === 'else' && hasCondition && !leftover) {
      segments.push({ pre, nodes: clause.nodes, returns: clause.returns, throws: clause.throws, loopJump: clause.loopJump, goto: gotoOf(clause) })
      continue
    }
    const label = clause.kind === 'else'
      ? clause.condition ?? `not (${guarded.map((guard) => guard.condition).join(' or ')})`
      : clause.condition ?? ''
    segments.push({
      pre,
      cond: {
        id: nextId('cond'),
        kind: 'condition',
        label,
        condition: label,
        thenCount: clause.nodes.length,
        // A branch that continues or breaks jumps on its own, so it doesn't end the run.
        thenReturns: clause.returns && !clause.loopJump,
        sourceLine: clause.line,
      },
      nodes: clause.nodes,
      returns: clause.returns,
      throws: clause.throws,
      loopJump: clause.loopJump,
      goto: gotoOf(clause),
    })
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
    if (segment.returns) {
      if (segment.nodes.length > 0) {
        // Every way out of the branch's last unit ends the path: a return, a throw, or a jump of the loop.
        markEnd(segment.nodes, { kind: segment.loopJump?.kind ?? 'exit', throws: segment.throws === true && !segment.loopJump, leavesSwitch: segment.loopJump?.leavesSwitch }, segment.goto)
      } else if (segment.cond && segment.loopJump) {
        // The guard itself is where the loop is left or restarted, or the switch is left.
        markLoopJump(segment.cond, segment.loopJump.kind)
        if (segment.loopJump.leavesSwitch) {
          segment.cond.breaksSwitch = true
          if (segment.goto) gotoJumps.push({ node: segment.cond, label: 'yes', ...segment.goto })
        }
      }
    }
  })
  const lastCond = [...segments].reverse().find((segment) => segment.cond)?.cond
  if (lastCond) {
    if (elseEnd === 'continue' || elseEnd === 'break') {
      lastCond.elseJump = elseEnd
      if (elseSwitch) {
        lastCond.breaksSwitch = true
        if (elseSwitch.goto) gotoJumps.push({ node: lastCond, label: 'no', ...elseSwitch.goto })
      }
    } else if (elseEnd || options.elseReturns) {
      lastCond.elseReturns = true
    } else if (options.elseJump) {
      lastCond.elseJump = options.elseJump
      if (options.elseSwitch) lastCond.breaksSwitch = true
    }
  }
  return out
}

/** The most characters of a `when` filter shown in a catch label. */
const FILTER_LABEL_LENGTH = 24

/**
 * Label for a catch clause: `PaymentException`, or `error` for a bare catch. A `when` filter follows
 * in short, as in `CallbackException when timeout`.
 */
function catchLabel(declaration: string, filter = ''): string {
  const exceptionType = declaration.trim().split(/\s+/)[0] || 'error'
  const condition = filter.replace(/\s+/g, ' ').trim()
  if (condition === '') return exceptionType
  let short = condition
  if (condition.length > FILTER_LABEL_LENGTH) {
    // Cut at a space, so no word is left in half.
    const cut = condition.slice(0, FILTER_LABEL_LENGTH - 3)
    short = `${cut.lastIndexOf(' ') > 8 ? cut.slice(0, cut.lastIndexOf(' ')) : cut}...`
  }
  return `${exceptionType} when ${short}`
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

  /**
   * Where the statement that starts at `pos` ends, just past its last character. A block, a simple
   * statement, or a statement with a body of its own (`if`, a loop, `try`) with or without braces.
   */
  const statementNext = (pos: number): number => {
    const start = skipSpace(pos)
    if (masked[start] === '{') return findBlockEnd(masked, start + 1) + 1
    const keyword = /^(?:await\s+)?(if|for|foreach|while|using|lock|fixed|switch)\s*\(/.exec(masked.slice(start, start + 40))
    if (keyword) {
      const open = start + keyword[0].length - 1
      const close = findCloseParen(masked, open)
      if (close === -1) return findStatementEnd(masked, start) + 1
      let next = statementNext(close + 1)
      if (keyword[1] === 'if') {
        const elsePos = skipSpace(next)
        if (isWordAt(masked, elsePos, 'else')) next = statementNext(elsePos + 4)
      }
      return next
    }
    if (isWordAt(masked, start, 'do')) {
      const bodyEnd = statementNext(start + 2)
      const whilePos = skipSpace(bodyEnd)
      return isWordAt(masked, whilePos, 'while') ? findStatementEnd(masked, whilePos) + 1 : bodyEnd
    }
    if (isWordAt(masked, start, 'try')) {
      let next = statementNext(start + 3)
      while (true) {
        const word = skipSpace(next)
        if (isWordAt(masked, word, 'catch')) {
          let cursor = skipSpace(word + 5)
          if (masked[cursor] === '(') cursor = skipSpace((findCloseParen(masked, cursor) === -1 ? cursor : findCloseParen(masked, cursor)) + 1)
          if (isWordAt(masked, cursor, 'when')) {
            const filterOpen = skipSpace(cursor + 4)
            const filterClose = masked[filterOpen] === '(' ? findCloseParen(masked, filterOpen) : -1
            cursor = skipSpace((filterClose === -1 ? filterOpen : filterClose) + 1)
          }
          next = statementNext(cursor)
        } else if (isWordAt(masked, word, 'finally')) {
          next = statementNext(word + 7)
          break
        } else break
      }
      return next
    }
    return findStatementEnd(masked, start) + 1
  }

  /** A `{ ... }` block, or a single statement when there are no braces. */
  const readClauseBody = (pos: number): ClauseBody => {
    const start = skipSpace(pos)
    if (masked[start] === '{') {
      const close = findBlockEnd(masked, start + 1)
      return { start: start + 1, end: close, next: close + 1 }
    }
    const next = statementNext(start)
    return { start, end: masked[next - 1] === ';' ? next - 1 : next, next }
  }

  /** The text of a condition, with each durable call in it shown by its name. */
  const conditionText = (start: number, end: number): string => {
    let out = ''
    let cursor = start
    if (contextAlternation !== '') {
      const calls = new RegExp(callSource(operandMethods), 'g')
      const piece = masked.slice(0, end)
      calls.lastIndex = start
      let found: RegExpExecArray | null
      while ((found = calls.exec(piece)) !== null) {
        const open = found.index + found[0].length - 1
        const close = findCloseParen(masked, open)
        if (close === -1 || close >= end) break
        const name = callName(parseCallArguments(body, masked, open, close), found[1])
        out += body.slice(cursor, found.index).replace(/\bawait\s+$/, '') + primitiveLabel(found[1], name)
        cursor = close + 1
        calls.lastIndex = close + 1
      }
    }
    return (out + body.slice(cursor, end)).replace(/\s+/g, ' ').trim()
  }

  /** The operations a condition holds: drawn before the condition, since they run to work it out. */
  const conditionNodes = (start: number, end: number): WorkflowNode[] => containsDurable(start, end) ? nodesInRange(start, end) : []

  const makeClause = (kind: ClauseKind, condition: string | undefined, headerPos: number, clauseBody: ClauseBody, pre?: WorkflowNode[]): Clause => {
    const clauseText = masked.slice(clauseBody.start, clauseBody.end)
    const end = branchEnd(clauseText, loopScope)
    const jump = end && end.kind !== 'exit' ? end.kind : undefined
    return {
      kind,
      condition,
      nodes: nodesInRange(clauseBody.start, clauseBody.end),
      returns: end !== undefined,
      ...(end?.throws ? { throws: true } : {}),
      line: lineOfOffset(headerPos),
      ...(jump && loopScope ? { loopJump: { kind: jump, scope: loopScope, ...(end?.leavesSwitch ? { leavesSwitch: true } : {}) } } : {}),
      ...(end?.gotoSpan ? { gotoLabel: gotoLabelOf(end, body, clauseBody.start), gotoFrame: switchFrames[switchFrames.length - 1] } : {}),
      ...(pre && pre.length > 0 ? { pre } : {}),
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
      const condition = conditionText(open + 1, close)
      const clauseBody = readClauseBody(close + 1)
      clauses.push(makeClause(kind, condition, keywordPos, clauseBody, conditionNodes(open + 1, close)))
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
    /** Where the text of the try block starts. */
    tryStart: number
    /** How the try block ends its path, when it ends with a return, throw, continue or break. */
    tryEnd?: BranchEnd
    catches: Clause[]
    finallyNodes: WorkflowNode[]
    /** Where the finally block's text sits, to read it again for each path that ends before it. */
    finallyBody?: ClauseBody
    end: number
  } | undefined => {
    const open = skipSpace(statementStart + 3)
    if (masked[open] !== '{') return undefined
    const tryBody = readClauseBody(open)
    const tryNodes = nodesInRange(tryBody.start, tryBody.end)
    const tryEnd = branchEnd(masked.slice(tryBody.start, tryBody.end), loopScope)
    const catches: Clause[] = []
    let finallyNodes: WorkflowNode[] = []
    let finallyBody: ClauseBody | undefined
    let end = tryBody.next

    while (true) {
      const keywordPos = skipSpace(end)
      if (isWordAt(masked, keywordPos, 'catch')) {
        let cursor = skipSpace(keywordPos + 5)
        let declaration = ''
        let filter = ''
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
          filter = body.slice(filterOpen + 1, filterClose)
          cursor = skipSpace(filterClose + 1)
        }
        if (masked[cursor] !== '{') break
        const catchBody = readClauseBody(cursor)
        const errorLabel = catchLabel(declaration, filter)
        catches.push({ ...makeClause('catch', `on ${errorLabel}`, keywordPos, catchBody), errorLabel })
        end = catchBody.next
        continue
      }
      if (isWordAt(masked, keywordPos, 'finally')) {
        const cursor = skipSpace(keywordPos + 7)
        if (masked[cursor] === '{') {
          finallyBody = readClauseBody(cursor)
          finallyNodes = nodesInRange(finallyBody.start, finallyBody.end)
          end = finallyBody.next
        }
      }
      break
    }
    return { tryNodes, tryStart: tryBody.start, tryEnd, catches, finallyNodes, finallyBody, end }
  }

  /** The condition a `case` label (or several stacked ones) stands for, or undefined for `default`. */
  const caseCondition = (scrutinee: string, labels: string[]): string | undefined => {
    if (labels.some((label) => label === 'default')) return undefined
    return labels.map((label) => {
      const [pattern, guard] = label.split(/\s+when\s+/, 2)
      const value = pattern.trim()
      const simple = /^(?:"[^"]*"|'[^']*'|[\w.+-]+)$/.test(value)
      // `Foo f` is the type pattern `Foo`.
      const typePattern = /^([\w.<>?]+)\s+\w+$/.exec(value)?.[1]
      const test = simple ? `${scrutinee} == ${value}` : `${scrutinee} is ${typePattern ?? value}`
      return guard ? `${test} when ${guard.trim()}` : test
    }).join(' || ')
  }

  /** Read `switch (x) { case A: ... default: ... }` starting at the `switch` at `statementStart`. */
  const readSwitchStatement = (statementStart: number): { pre: WorkflowNode[]; clauses: Clause[]; end: number } | undefined => {
    const open = masked.indexOf('(', statementStart)
    const close = open === -1 ? -1 : findCloseParen(masked, open)
    if (close === -1) return undefined
    const braceOpen = skipSpace(close + 1)
    if (masked[braceOpen] !== '{') return undefined
    const blockEnd = findBlockEnd(masked, braceOpen + 1)
    const pre = conditionNodes(open + 1, close)
    const scrutinee = conditionText(open + 1, close)

    // The labels at the top of the block, each with the offset where its text ends.
    const labels: { pos: number; colon: number; text: string }[] = []
    let depth = 0
    for (let k = braceOpen + 1; k < blockEnd; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
      else if (depth === 0 && !/[\w.]/.test(masked[k - 1] ?? ' ') && (isWordAt(masked, k, 'case') || (isWordAt(masked, k, 'default') && masked[skipSpace(k + 7)] === ':')) && !/\bgoto\s+$/.test(masked.slice(Math.max(0, k - 12), k))) {
        const isCase = masked.startsWith('case', k)
        let m = k + (isCase ? 4 : 7)
        let nested = 0
        for (; m < blockEnd; m++) {
          const c = masked[m]
          if (c === '(' || c === '[' || c === '{') nested++
          else if (c === ')' || c === ']' || c === '}') nested--
          else if (nested === 0 && c === ':' && masked[m + 1] !== ':' && masked[m - 1] !== ':') break
        }
        labels.push({ pos: k, colon: m, text: isCase ? body.slice(k + 4, m).replace(/\s+/g, ' ').trim() : 'default' })
        k = m
      }
    }

    // Labels with nothing between them share a section.
    const sections: { labels: string[]; from: number; to: number; line: number }[] = []
    labels.forEach((label, index) => {
      const to = index + 1 < labels.length ? labels[index + 1].pos : blockEnd
      const last = sections[sections.length - 1]
      if (last && masked.slice(last.from, last.to).trim() === '') {
        last.labels.push(label.text)
        last.from = label.colon + 1
        last.to = to
      } else {
        sections.push({ labels: [label.text], from: label.colon + 1, to, line: lineOfOffset(label.pos) })
      }
    })

    // A `break` in a section leaves the switch, not the loop around it.
    const sectionScope: CSharpScope = { inSwitch: true, ...(loopScope ? {} : { noLoop: true }) }
    const frame: SwitchFrame = { targets: new Map() }
    switchFrames.push(frame)
    // The sections are read with this switch as the one a `goto case` in them names.
    const clauses: Clause[] = []
    try {
      for (const section of sections) {
        const text = masked.slice(section.from, section.to)
        const end = branchEnd(text, sectionScope, true)
        const jump = end && end.kind !== 'exit' ? end.kind : undefined
        const condition = caseCondition(scrutinee, section.labels)
        clauses.push({
          labels: section.labels,
          ...(end?.gotoSpan ? { gotoLabel: gotoLabelOf(end, body, section.from), gotoFrame: frame } : {}),
          kind: condition === undefined ? 'else' : 'if',
          condition: condition ?? 'default',
          nodes: extractNodes(body.slice(section.from, section.to), contextNames, source, lineOfOffset(section.from), resolving, makeOuter(section.from), sectionScope),
          returns: end !== undefined,
          ...(end?.throws ? { throws: true } : {}),
          line: section.line,
          ...(jump && (loopScope || end?.leavesSwitch) ? { loopJump: { kind: jump, scope: loopScope ?? sectionScope, ...(end?.leavesSwitch ? { leavesSwitch: true } : {}) } } : {}),
        })
      }
    } finally {
      switchFrames.pop()
    }
    // The first node of each section, for a `goto case` or `goto default` to jump to. A section with no durable
    // work that is only a `goto` hands on to the section it names.
    const sectionOf = (label: string): Clause | undefined => clauses.find((clause) => clause.labels?.includes(label))
    for (const clause of clauses) {
      let target: Clause | undefined = clause
      for (let hops = 0; target && target.nodes.length === 0 && target.gotoLabel && hops < clauses.length; hops++) target = sectionOf(target.gotoLabel)
      if (target && target.nodes.length > 0) for (const label of clause.labels ?? []) frame.targets.set(label, target.nodes[0])
    }
    // A default can stand anywhere in a switch, but an else ends a chain.
    clauses.sort((a, b) => Number(a.kind === 'else') - Number(b.kind === 'else'))
    const first = clauses.findIndex((clause) => clause.kind !== 'else')
    clauses.forEach((clause, index) => {
      if (clause.kind === 'if' && index > first) clause.kind = 'elseif'
    })
    return { pre, clauses, end: blockEnd + 1 }
  }

  /**
   * When the text at `pos` is in an arm of a switch expression (`x switch { A => ..., _ => ... }`),
   * the chain of its arms, and where the expression ends (DV-55).
   */
  const findSwitchExpression = (pos: number): { clauses: Clause[]; start: number; end: number } | undefined => {
    let depth = 0
    let braceOpen = -1
    for (let k = pos - 1; k >= 0; k--) {
      const ch = masked[k]
      if (ch === ')' || ch === ']' || ch === '}') depth++
      else if (ch === '(' || ch === '[' || ch === '{') {
        if (depth === 0) {
          if (ch === '{') braceOpen = k
          break
        }
        depth--
      } else if (ch === ';' && depth === 0) break
    }
    if (braceOpen === -1) return undefined
    const before = masked.slice(0, braceOpen).trimEnd()
    if (!/(?<![\w.])switch$/.test(before)) return undefined
    const switchPos = before.length - 'switch'.length
    const close = findBlockEnd(masked, braceOpen + 1)
    const { startBound } = expressionBounds(switchPos)
    const scrutinee = conditionText(conditionStart(startBound, switchPos), switchPos).replace(/^return\b\s*/, '')

    const clauses: Clause[] = []
    for (const part of splitOperands(braceOpen + 1, close)) {
      if (masked.slice(part.start, part.end).trim() === '') continue
      // The first `=>` at the top of the arm separates the pattern from the result.
      let arrow = -1
      let nested = 0
      for (let k = part.start; k < part.end && arrow === -1; k++) {
        const ch = masked[k]
        if (ch === '(' || ch === '[' || ch === '{') nested++
        else if (ch === ')' || ch === ']' || ch === '}') nested--
        else if (nested === 0 && ch === '=' && masked[k + 1] === '>') arrow = k
      }
      if (arrow === -1) continue
      const pattern = body.slice(part.start, arrow).replace(/\s+/g, ' ').trim()
      const result = masked.slice(arrow + 2, part.end).trim()
      const throws = /^throw\b/.test(result)
      const [value, guard] = pattern.split(/\s+when\s+/, 2)
      const discard = value === '_' && !guard
      clauses.push({
        kind: discard ? 'else' : clauses.some((clause) => clause.kind !== 'else') ? 'elseif' : 'if',
        condition: discard ? 'default' : `${scrutinee} is ${value}${guard ? ` when ${guard}` : ''}`,
        nodes: nodesInRange(arrow + 2, part.end),
        returns: throws,
        ...(throws ? { throws: true } : {}),
        line: lineOfOffset(part.start),
      })
    }
    return clauses.length > 0 ? { clauses, start: braceOpen, end: close + 1 } : undefined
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

  /** Whether the text at `offset` sits in the block of a loop, or of a `ForEach` callback. */
  const insideLoop = (offset: number): boolean => {
    let depth = 0
    for (let k = offset - 1; k >= 0; k--) {
      const ch = masked[k]
      if (ch === '}') depth++
      else if (ch === '{') {
        if (depth > 0) {
          depth--
          continue
        }
        const head = masked.slice(Math.max(0, k - 200), k).trimEnd()
        if (/\b(?:for|foreach|while)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)$/.test(head) || /\bdo$/.test(head) || /\.\s*For(?:Each)?(?:Async)?\s*\([^{}]*=>$/.test(head)) return true
      }
    }
    return false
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
      // A branch added in a loop is added once per pass (DV-58).
      if (branch && insideLoop(found.index)) branch.dynamic = true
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
      label: primitiveLabel(method, nameArg),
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

  /** The loops at this level whose body holds the node at `index`, innermost first, with the index of each loop node. */
  const loopsAround = (index: number): { loop: WorkflowNode; at: number }[] => {
    const found: { loop: WorkflowNode; at: number }[] = []
    for (let at = index - 1; at >= 0; at--) {
      const candidate = nodes[at]
      if (candidate.kind === 'loop' && at + Math.max(candidate.bodyCount ?? 1, 1) >= index) found.push({ loop: candidate, at })
    }
    return found
  }

  /** The operation in the body of a loop that was read on this level, when its call starts at `offset`. */
  const loopMemberAt = (offset: number): WorkflowNode | undefined => {
    const line = lineOfOffset(offset)
    return nodes.find((node, index) =>
      !['condition', 'loop', 'try'].includes(node.kind) && node.sourceLine === line && loopsAround(index).length > 0)
  }

  /** Take a node out of this level's list. A loop that is left with no body goes too. */
  const removeNode = (member: WorkflowNode): boolean => {
    const index = nodes.indexOf(member)
    if (index === -1) return false
    const around = loopsAround(index)
    nodes.splice(index, 1)
    for (const { loop } of around) loop.bodyCount = Math.max(loop.bodyCount ?? 1, 1) - 1
    for (const { loop } of around) {
      if (loop.bodyCount === 0) nodes.splice(nodes.indexOf(loop), 1)
    }
    return true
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
        let dynamic = false
        if (existing) {
          if (nodes.includes(existing)) {
            node = existing
            result.remove.push(existing)
          }
        } else if (fresh) {
          node = buildPrimitive(call[1], start, start + call[0].length - 1)
          result.spans.push({ start, end })
        } else {
          // Added to the list in a loop that was read before: each pass adds one, so it's a dynamic branch (DV-58).
          node = loopMemberAt(start)
          if (node) {
            result.remove.push(node)
            dynamic = true
          }
        }
        if (node) result.branches.push({ name: node.label, dynamic, nodes: [node] })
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
      if (!removeNode(member)) outer?.remove(member)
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
   * Where the expression that holds `pos` starts and ends: the innermost brackets around it, cut at
   * the last `;` or unmatched `{` or `}` before it, and at the statement's `;`.
   */
  const expressionBounds = (pos: number): { startBound: number; endBound: number } => {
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
    return { startBound, endBound: findStatementEnd(masked, pos) }
  }

  /** Where the part of an expression that holds a condition starts, after `var id =`, `return` and earlier call arguments. */
  const conditionStart = (startBound: number, to: number): number => {
    let cut = startBound
    let nesting = 0
    for (let k = startBound; k < to; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '{') nesting++
      else if (ch === ')' || ch === ']' || ch === '}') nesting--
      else if (nesting === 0 && ch === ',') cut = k + 1
      else if (nesting === 0 && ch === '=' && !'=!<>'.includes(masked[k - 1] ?? '') && masked[k + 1] !== '=' && masked[k + 1] !== '>') cut = k + 1
    }
    return cut
  }

  interface Conditional {
    condition: string
    /** The text that runs when the condition holds (for `a && b`, `b`). */
    trueRange: [number, number]
    /** The text that runs when it doesn't, for `cond ? a : b`. */
    falseRange?: [number, number]
    /** The condition of the false branch, when it is not just the negation of `condition` (inside an outer conditional). */
    elseCondition?: string
    /** Where the conditional part starts, and where its statement or brackets end. */
    questionPos: number
    end: number
  }

  /**
   * The logic under which the operation at `at` runs, given the `&&`, `||`, `??` and `??=` operators of
   * its argument (DV-53). The lowest operator splits the argument into operands, and the operation
   * runs when the operands before its own let it: all true for `&&`, all false for `||`, all null for
   * `??`. Then the same inside that operand, so `a || b && X` is `not (a) && b`.
   */
  const operatorCondition = (
    start: number,
    end: number,
    at: number,
    operators: { at: number; text: '&&' | '||' | '??' | '??='; after: number }[],
  ): string => {
    const text = (from: number, to: number): string => conditionText(from, to).replace(/^return\b\s*/, '')
    const present = operators.filter((candidate) => candidate.text !== '??=' && candidate.at >= start && candidate.at < end)
    const lowest = (['??', '||', '&&'] as const).find((name) => present.some((candidate) => candidate.text === name))
    if (!lowest) return ''
    const splits = present.filter((candidate) => candidate.text === lowest)
    const bounds = [start, ...splits.flatMap((split) => [split.at, split.after]), end]
    const operands: { from: number; to: number }[] = []
    for (let k = 0; k < bounds.length; k += 2) operands.push({ from: bounds[k], to: bounds[k + 1] })
    const index = operands.findIndex((operand) => at >= operand.from && at < operand.to)
    if (index === -1) return ''
    const before = operands.slice(0, index).map((operand) => text(operand.from, operand.to))
    const own = operators.filter((candidate) => candidate.at >= operands[index].from && candidate.after <= operands[index].to)
    const inner = own.length > 0 ? operatorCondition(operands[index].from, operands[index].to, at, own) : ''
    const here = before.length === 0 ? ''
      : lowest === '&&' ? before.join(' && ')
      : lowest === '||' ? `not (${before.join(' || ')})`
      : before.length === 1 ? `${before[0]} is null` : `(${before.join(' ?? ')}) is null`
    return [here, inner].filter((part) => part !== '').join(' && ')
  }

  /**
   * When the text at `pos` only runs in some cases, the parts of the expression around it (DV-27,
   * DV-53): a branch of `cond ? a : b`, or the right side of `&&`, `||`, `??` and `??=`. An operation
   * nested in the arguments of another call takes the condition of the call.
   */
  const findConditional = (pos: number): Conditional | undefined => {
    let at = pos
    for (let level = 0; level < 8; level++) {
      const { startBound, endBound } = expressionBounds(at)
      // Pair each top-level `?` with its `:`. A nullable type's `?` stays unpaired.
      const open: number[] = []
      const pairs: { question: number; colon: number }[] = []
      const operators: { at: number; text: '&&' | '||' | '??' | '??='; after: number }[] = []
      let depth = 0
      for (let k = startBound; k < endBound; k++) {
        const ch = masked[k]
        if (ch === '(' || ch === '[' || ch === '{') depth++
        else if (ch === ')' || ch === ']' || ch === '}') depth--
        else if (depth === 0 && ch === '?') {
          const next = masked[k + 1]
          if (next === '?') {
            const assign = masked[k + 2] === '='
            operators.push({ at: k, text: assign ? '??=' : '??', after: k + (assign ? 3 : 2) })
            k += assign ? 2 : 1
          } else if (next !== '.' && next !== '[' && masked[k - 1] !== '?') open.push(k)
        } else if (depth === 0 && ch === ':' && masked[k + 1] !== ':' && masked[k - 1] !== ':') {
          const question = open.pop()
          if (question !== undefined) pairs.push({ question, colon: k })
        } else if (depth === 0 && (ch === '&' || ch === '|') && masked[k + 1] === ch) {
          operators.push({ at: k, text: ch === '&' ? '&&' : '||', after: k + 2 })
          k++
        } else if (depth === 0 && ch === ',') {
          // The operators before a comma belong to the argument before it.
          operators.length = 0
        }
      }
      const pair = pairs.filter((candidate) => candidate.question < at).sort((a, b) => a.question - b.question)[0]
      if (pair && at < endBound) {
        let condition = conditionText(conditionStart(startBound, pair.question), pair.question).replace(/^return\b\s*/, '')
        let elseCondition: string | undefined
        // Inside brackets of an outer conditional (`a && (c ? X : y)`), the operation needs that one too.
        if (startBound > 0 && (masked[startBound - 1] === '(' || masked[startBound - 1] === '[')) {
          const outer = findConditional(startBound - 1)
          if (outer) {
            const outerSide = outer.falseRange && at >= outer.falseRange[0] ? `not (${outer.condition})` : outer.condition
            elseCondition = `${outerSide} && not (${condition})`
            condition = `${outerSide} && ${condition}`
          }
        }
        return {
          condition,
          ...(elseCondition ? { elseCondition } : {}),
          trueRange: [pair.question + 1, pair.colon],
          falseRange: [pair.colon + 1, endBound],
          questionPos: pair.question,
          end: endBound,
        }
      }
      // The operators before the operation, in its argument: it runs only when they let it.
      const argumentStart = conditionStart(startBound, at)
      let argumentEnd = endBound
      {
        let nesting = 0
        for (let k = at; k < endBound; k++) {
          const ch = masked[k]
          if (ch === '(' || ch === '[' || ch === '{') nesting++
          else if (ch === ')' || ch === ']' || ch === '}') nesting--
          else if (nesting === 0 && ch === ',') {
            argumentEnd = k
            break
          }
        }
      }
      const inArgument = operators.filter((candidate) => (candidate.at >= argumentStart || candidate.text === '??=') && candidate.at < argumentEnd)
      const operator = inArgument.filter((candidate) => candidate.after <= at).pop()
      if (operator && at < endBound) {
        // `x ??= op` assigns, so the operation runs when x is null; the assignment cuts the argument, so read x from the bounds.
        let condition = operator.text === '??='
          ? `${conditionText(conditionStart(startBound, operator.at), operator.at).replace(/^return\b\s*/, '')} is null`
          : operatorCondition(argumentStart, argumentEnd, at, inArgument.filter((candidate) => candidate.text !== '??='))
        // Inside brackets of an outer conditional, the operation needs that one too.
        if (startBound > 0 && (masked[startBound - 1] === '(' || masked[startBound - 1] === '[')) {
          const outer = findConditional(startBound - 1)
          if (outer) {
            const outerSide = outer.falseRange && at >= outer.falseRange[0] ? `not (${outer.condition})` : outer.condition
            condition = `${outerSide} && ${condition}`
          }
        }
        return { condition, trueRange: [operator.after, endBound], questionPos: operator.at, end: endBound }
      }
      // Nothing here: the operation may be an argument of a call that is itself conditional.
      if (startBound > 0 && (masked[startBound - 1] === '(' || masked[startBound - 1] === '[')) at = startBound - 1
      else return undefined
    }
    return undefined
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
        const tryStart = statement.tryStart
        const finallyBody = statement.finallyBody
        const finallyNodes = statement.finallyNodes
        // The finally block is drawn once, after the clauses (`finallyCount`): a return or throw in the block or
        // a catch goes through it before the run ends (DV-60).
        const finallyCount = hasFinally ? { finallyCount: finallyNodes.length } : {}
        const endOf = (clause: Clause): BranchEnd => ({ kind: clause.loopJump?.kind ?? 'exit', throws: clause.throws === true, ...(clause.loopJump?.leavesSwitch ? { leavesSwitch: true } : {}) })
        const gotoOfClause = (clause: Clause): { target: string; frame: SwitchFrame } | undefined => clause.gotoLabel && clause.gotoFrame ? { target: clause.gotoLabel, frame: clause.gotoFrame } : undefined
        const blockGoto = (end: BranchEnd | undefined, base: number): { target: string; frame: SwitchFrame } | undefined => {
          const label = gotoLabelOf(end, body, base)
          const frame = switchFrames[switchFrames.length - 1]
          return label && frame ? { target: label, frame } : undefined
        }
        // A finally that ends with `return` or `throw` overrides the path: its last unit ends the run on every path.
        const finallyEnd = hasFinally && finallyBody ? branchEnd(masked.slice(finallyBody.start, finallyBody.end), loopScope) : undefined
        const markFinally = (pathEnd?: BranchEnd) => {
          const end = finallyEnd ?? pathEnd
          if (end && hasFinally) markEnd(finallyNodes, end)
        }
        if (statement.tryNodes.length === 0) {
          // A try with no durable work inside has no group to draw. A catch that holds durable work
          // stays an "on error" decision so its operations are not lost. A catch that holds none (a
          // guard that only returns) is not a decision of the workflow.
          const catches = statement.catches.filter((clause) => clause.nodes.length > 0)
          const blockEnd = statement.tryEnd
          // Every path ends the same way: the try block and all catch clauses.
          const allEnd = blockEnd !== undefined && statement.catches.every((clause) => clause.returns && endOf(clause).kind === blockEnd.kind)
          if (!hasFinally) {
            // The try block ended the run, or left the loop or switch: the "no" side of the last condition does too.
            const pathEnds = blockEnd !== undefined && statement.catches.every((clause) => clause.returns)
            nodes.push(...emitClauseChain(catches, blockEnd && pathEnds && blockEnd.kind !== 'exit'
              ? { elseJump: blockEnd.kind, elseSwitch: blockEnd.leavesSwitch === true }
              : { elseReturns: pathEnds }))
          } else if (allEnd || catches.length === 0) {
            // With no try node to carry `finallyCount` the paths meet at the finally block, drawn once, which ends the run
            // when the try block does (a return in the try block goes through it).
            for (const clause of catches) if (allEnd) { clause.returns = false; clause.loopJump = undefined; clause.throws = false }
            nodes.push(...emitClauseChain(catches))
            nodes.push(...finallyNodes)
            if (finallyEnd) markFinally()
            else if (blockEnd) markEnd(finallyNodes, blockEnd, blockGoto(blockEnd, tryStart))
          } else {
            // The try block and the catch clauses leave differently. With no try block to group, a try node
            // (`catches: []`) holds the "on error" conditions and the catch nodes as its block, and the
            // `no` side of the last one is the try block that ran without error. One finally, drawn once (DV-60).
            const chain = emitClauseChain(catches)
            const last = [...chain].reverse().find((node) => node.kind === 'condition')
            if (last && blockEnd) {
              if (blockEnd.kind === 'exit') {
                last.elseReturns = true
                if (blockEnd.throws) last.elseThrows = true
              } else {
                last.elseJump = blockEnd.kind
                if (blockEnd.leavesSwitch) {
                  last.breaksSwitch = true
                  const jump = blockGoto(blockEnd, tryStart)
                  if (jump) gotoJumps.push({ node: last, label: 'no', ...jump })
                }
              }
            }
            markFinally()
            nodes.push({
              id: nextId('try'),
              kind: 'try',
              label: 'try',
              bodyCount: chain.length,
              catches: [],
              ...finallyCount,
              sourceLine: absLine,
            }, ...chain, ...finallyNodes)
          }
        } else {
          const caught = statement.catches.length > 0
          const blockEnd = statement.tryEnd
          const tryCatches: TryCatch[] = statement.catches.map((clause) => {
            const end = endOf(clause)
            if (clause.nodes.length > 0 && clause.returns) markEnd(clause.nodes, end, gotoOfClause(clause))
            return {
              label: clause.errorLabel ?? 'error',
              count: clause.nodes.length,
              ...(clause.nodes.length === 0 && clause.returns
                ? end.kind === 'exit' ? { exits: true, ...(end.throws ? { throws: true } : {}) } : { loopJump: end.kind, ...(end.leavesSwitch ? { breaksSwitch: true } : {}) }
                : {}),
              sourceLine: clause.line,
            }
          })
          // A try with no catch clause catches nothing. It gets a try node only to send a return or throw before
          // the end of the block through its finally block; otherwise its block and finally just follow.
          const leaves = caught || (hasFinally && statement.tryNodes.some((node) => node.exits || node.thenExits || node.elseReturns))
          if (blockEnd && leaves) markEnd(statement.tryNodes, blockEnd, blockGoto(blockEnd, tryStart))
          markFinally()
          if (leaves) {
            nodes.push({
              id: nextId('try'),
              kind: 'try',
              label: 'try',
              bodyCount: statement.tryNodes.length,
              catches: tryCatches,
              ...finallyCount,
              sourceLine: absLine,
            })
            nodes.push(...statement.tryNodes)
            for (const clause of statement.catches) nodes.push(...clause.nodes)
            nodes.push(...finallyNodes)
          } else {
            // The block runs on into the finally block: an end at the very end of the block ends the run after it.
            const flat = [...statement.tryNodes, ...finallyNodes]
            if (finallyEnd) markFinally()
            else if (blockEnd) markEnd(flat, blockEnd, blockGoto(blockEnd, tryStart))
            nodes.push(...flat)
          }
        }
        i = Math.max(i, lineIndexOf(statement.end - 1))
        continue
      }
    }

    // switch (x) { case A: ... break; default: ... } → one condition per section, like an if chain (DV-55)
    if (!insideConsumed && /^switch\s*\(/.test(line)) {
      const switched = readSwitchStatement(statementStart)
      if (switched) {
        const flat = emitClauseChain(switched.clauses)
        // A switch of only `if (x) break;` guards and the conditions around them has nothing to draw.
        const onlyBreaks = flat.length > 0 && flat.every((node) => node.kind === 'condition' && !node.exits && !node.elseReturns && !node.elseJump
          && (node.thenExits ? node.breaksSwitch === true && !node.throws : true))
        nodes.push(...switched.pre)
        if (!onlyBreaks) {
          markBreakable(flat)
          nodes.push(...flat)
        }
        i = Math.max(i, lineIndexOf(switched.end - 1))
        continue
      }
    }

    // for / foreach / while / do-while → loop node followed by the loop body. The body is a block,
    // whose opening brace can be on the next line, or one statement with no braces (DV-62).
    const loopHead = insideConsumed ? undefined : parseCStyleLoopHead(line)
    if (loopHead) {
      let bodyStart = -1
      let bodyEnd = -1
      let next = -1
      let headerNodes: WorkflowNode[] = []
      // The header as written, or with each durable call in it shown by its name.
      let headerText = loopHead.header
      if (loopHead.keyword === 'do') {
        // `do {` with the brace on the same line or the next one.
        let braceIdx = -1
        if (loopHead.rest === '{') {
          braceIdx = lineStarts[i] + lines[i].replace(/\s*\/\/.*$/, '').trimEnd().length - 1
        } else if (loopHead.rest === '') {
          const brace = skipSpace(lineStarts[i] + lines[i].length)
          if (masked[brace] === '{') braceIdx = brace
        }
        if (braceIdx >= 0) {
          bodyStart = braceIdx + 1
          bodyEnd = findBlockEnd(masked, bodyStart)
          next = bodyEnd + 1
        }
      } else {
        const open = masked.indexOf('(', statementStart)
        const close = open === -1 ? -1 : findCloseParen(masked, open)
        if (close !== -1 && skipSpace(close + 1) < body.length) {
          const clauseBody = readClauseBody(close + 1)
          bodyStart = clauseBody.start
          bodyEnd = clauseBody.end
          next = clauseBody.next
          headerNodes = conditionNodes(open + 1, close)
          if (headerNodes.length > 0) headerText = conditionText(open + 1, close)
        }
      }

      if (bodyStart >= 0) {
        const scope: CSharpScope = {}
        const bodyNodes = extractNodes(body.slice(bodyStart, bodyEnd), contextNames, source, lineOfOffset(bodyStart), resolving, makeOuter(bodyStart), scope)

        if (bodyNodes.length > 0) {
          const header = loopHead.keyword === 'do'
            ? doWhileCondition(body, bodyEnd)
            : headerText
          const iterations = cStyleLoopIterations(loopHead)
          // What a loop header reads runs before a foreach, and on every pass of the other loops.
          const beforeLoop = loopHead.keyword === 'foreach' ? headerNodes : []
          const loopBody = loopHead.keyword === 'foreach' ? bodyNodes : [...headerNodes, ...bodyNodes]
          const loopNode: WorkflowNode = {
            id: nextId('loop'),
            kind: 'loop',
            label: loopLabel(header, iterations),
            loopHeader: header,
            bodyCount: loopBody.length,
            iterations,
            sourceLine: absLine,
          }
          scope.loop = loopNode
          nodes.push(...beforeLoop, loopNode, ...loopBody)
          // Land on the last line of the loop; the for loop's i++ moves past it.
          i = Math.max(i, lineIndexOf(Math.max(next - 1, bodyStart)))
          continue
        }
      }
    }

    // items.ForEach(item => ...): a loop over the items, drawn like a foreach (DV-62)
    const forEach = insideConsumed ? undefined : /\.\s*(ForEach|For)(?:Async)?\s*(?:<[^()]*>)?\s*\(/.exec(maskedLines[i])
    if (forEach) {
      const open = lineStarts[i] + forEach.index + forEach[0].length - 1
      const close = findCloseParen(masked, open)
      const receiver = body.slice(statementStart, lineStarts[i] + forEach.index).replace(/^(?:await\s+)?/, '').replace(/\s+/g, ' ').trim()
      // `Parallel.ForEach(items, item => ...)` and `Parallel.ForEachAsync(items, options, async (item, ct) => ...)`:
      // the items are the first argument, the callback the last one.
      const parallel = /^(?:System\.Threading\.Tasks\.)?Parallel$/.test(receiver)
      // `Parallel.For(0, n, i => ...)` and `Parallel.ForAsync(0, n, async (i, token) => ...)` count from the first
      // argument up to the second, and are drawn as a loop over that range (DV-62). `For` on anything else is no loop.
      const counted = forEach[1] === 'For'
      const callArguments = close === -1 ? [] : parseCallArguments(body, masked, open, close)
      const skipped = counted ? 2 : 1
      const lambdaArg = (parallel ? callArguments.slice(skipped) : callArguments).filter((arg) => arg.value.includes('=>')).pop()
      const argumentText = (index: number) => callArguments[index]?.value.replace(/\s+/g, ' ').trim() ?? ''
      const source = counted ? `${argumentText(0)}..${argumentText(1)}` : parallel ? argumentText(0) : receiver
      const lambda = lambdaArg ? parseLambda(masked.slice(lambdaArg.start, lambdaArg.start + lambdaArg.value.length), lambdaArg.start) : undefined
      if (lambda && (parallel || !counted) && (!counted || callArguments.length >= 3)) {
        // A return ends one pass of the loop, as a continue does.
        const scope: CSharpScope = { endsPass: true }
        const bodyNodes = extractNodes(body.slice(lambda.bodyStart, lambda.bodyEnd), contextNames, source, lineOfOffset(lambda.bodyStart), resolving, makeOuter(lambda.bodyStart), scope)
        if (bodyNodes.length > 0) {
          const header = `${lambda.contextName ?? (counted ? 'i' : 'item')} in ${source}`
          const from = /^\d+$/.test(argumentText(0)) ? Number(argumentText(0)) : undefined
          const to = /^\d+$/.test(argumentText(1)) ? Number(argumentText(1)) : undefined
          const iterations = counted && from !== undefined && to !== undefined && to > from ? to - from : undefined
          const loopNode: WorkflowNode = {
            id: nextId('loop'),
            kind: 'loop',
            label: loopLabel(header, iterations),
            loopHeader: header,
            bodyCount: bodyNodes.length,
            ...(iterations !== undefined ? { iterations } : {}),
            sourceLine: absLine,
          }
          scope.loop = loopNode
          nodes.push(loopNode, ...bodyNodes)
          i = Math.max(i, lineIndexOf(close))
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
        // An operation in an arm of a switch expression runs only when that arm is taken.
        const armed = findSwitchExpression(event.start)
        if (armed) {
          consumedSpans.push({ start: armed.start, end: armed.end })
          nodes.push(...emitClauseChain(armed.clauses))
          continue
        }
        // An operation in a branch of `cond ? a : b`, or on the right of `&&`, `||` or `??`, runs only in some cases.
        const conditional = findConditional(event.start)
        if (conditional) {
          const line = lineOfOffset(conditional.questionPos)
          const trueNodes = nodesInRange(conditional.trueRange[0], conditional.trueRange[1])
          const falseNodes = conditional.falseRange ? nodesInRange(conditional.falseRange[0], conditional.falseRange[1]) : []
          consumedSpans.push({ start: conditional.questionPos, end: conditional.end })
          nodes.push(...emitClauseChain([
            { kind: 'if', condition: conditional.condition, nodes: trueNodes, returns: false, line },
            ...(conditional.falseRange ? [{ kind: 'else' as const, nodes: falseNodes, returns: false, line, ...(conditional.elseCondition ? { condition: conditional.elseCondition } : {}) }] : []),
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

  groupStartedTogether(nodes, taskStarts, masked, offsetOfNode, (offset) => lineOfOffset(offset))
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
 * awaited only afterwards run at the same time. They are drawn like the branches of a combinator.
 * A start is `var t = ctx.StepAsync(...);` at the top of this block, and it counts when `await t`
 * is the first use of `t` and also sits at the top of this block.
 *
 * Operations whose spans (from the start to its own await) overlap, directly or through another
 * one, make a group, which takes the place of the first start (DV-50). A condition, loop or try
 * between two starts ends the group. The durable work that runs between the group's first start and
 * its last await, and isn't a member, is one more branch of the group, in order.
 */
function groupStartedTogether(
  nodes: WorkflowNode[],
  starts: TaskStart[],
  mask: string,
  offsets: ReadonlyMap<WorkflowNode, number>,
  lineAt: (offset: number) => number,
): void {
  if (starts.length < 1) return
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
    // The group stays open while the next start comes before the last await so far.
    let lastAwait = eligible[from].awaitAt
    for (let next = from + 1; next < eligible.length && eligible[next].start.offset < lastAwait && !controlBetween(nodes, group[group.length - 1].start.node, eligible[next].start.node); next++) {
      group.push(eligible[next])
      lastAwait = Math.max(lastAwait, eligible[next].awaitAt)
    }
    from += group.length

    const members = group.map((entry) => entry.start.node)
    const at = nodes.indexOf(members[0])
    // Work between the first start and the last await that isn't a member runs at the same time.
    const lastAwaitLine = lineAt(lastAwait)
    let between: WorkflowNode[] = []
    for (let index = at + 1; index < nodes.length; index++) {
      const node = nodes[index]
      if (members.includes(node)) continue
      const offset = offsets.get(node)
      const before = offset !== undefined ? offset < lastAwait : (node.sourceLine ?? Infinity) < lastAwaitLine
      if (!before) break
      between.push(node)
    }
    if (group.length < 2) {
      // One start: the work before its await joins it, but not across a condition, loop or try (DV-68).
      const control = between.findIndex((node) => ['condition', 'loop', 'try'].includes(node.kind))
      if (control >= 0) between = between.slice(0, control)
      if (!hasOperation(between)) continue
    }
    const branches: WorkflowBranch[] = members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] }))
    if (between.length > 0) {
      const first = between.find((node) => !['condition', 'loop', 'try'].includes(node.kind)) ?? between[0]
      branches.push({ name: first.label, dynamic: false, nodes: between })
    }
    const together: WorkflowNode = {
      id: nextId('combinator'),
      kind: 'promiseAll',
      label: 'started together',
      noOperation: true,
      startedTogether: true,
      sourceLine: members[0].sourceLine,
      branches,
    }
    for (const node of [...members, ...between]) nodes.splice(nodes.indexOf(node), 1)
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
    switchFrames = []
    gotoJumps = []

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
    moveGotoEdges(allNodes, edges)

    return {
      name,
      nodes: allNodes,
      edges,
      ...(workflowFile !== filePath ? { sourceFile: workflowFile } : {}),
    }
  }
}
