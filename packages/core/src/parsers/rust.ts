/**
 * Rust parser for AWS Durable Execution SDK for Rust 1.0 (GA).
 *
 * Uses regex-based parsing to find `durable::run(handler)` entry points and
 * extract the fluent builder API. The Rust SDK uses snake_case methods on
 * `DurableContext` terminated by `.await?`, with names set on the builder
 * chain rather than as an argument:
 *
 *   ctx.step(|_| async { Ok(()) }).name("greet").await?
 *   ctx.wait(Duration::from_secs(1)).name("cooldown").await?
 *   ctx.parallel(branches).name("fanout").nesting(NestingMode::Flat).await?
 *   ctx.run_in_child_context(body).name("child").virtual_context().await?
 *
 * Combinators are detected too: join_all, try_join_all, select_ok, race, and
 * `tokio::join!` and `tokio::try_join!` over spawned handles. Each gets one branch per operation it
 * waits on, taken from an array or `vec![...]` (inline or in a variable) or
 * from a `.map(...)` over items (one dynamic branch).
 */

import { readFileSync } from 'node:fs'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph } from '../graph.js'
import { COMBINATOR_KINDS, applyHandlerDefaults, buildEdges, controlBetween, hasOperation, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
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
// Primitive mapping: Rust method name → graph NodeKind
// ---------------------------------------------------------------------------

interface PrimitiveInfo {
  kind: WorkflowNode['kind']
  idPrefix: string
}

const PRIMITIVES: Record<string, PrimitiveInfo> = {
  'step': { kind: 'step', idPrefix: 'step' },
  'invoke': { kind: 'invoke', idPrefix: 'invoke' },
  'parallel': { kind: 'parallel', idPrefix: 'parallel' },
  'parallel_mixed': { kind: 'parallel', idPrefix: 'parallel' },
  'map': { kind: 'map', idPrefix: 'map' },
  'wait': { kind: 'wait', idPrefix: 'wait' },
  'wait_for_callback': { kind: 'waitForCallback', idPrefix: 'callback' },
  'create_callback': { kind: 'createCallback', idPrefix: 'createcb' },
  'wait_for_condition': { kind: 'waitForCondition', idPrefix: 'waitcond' },
  'run_in_child_context': { kind: 'runInChildContext', idPrefix: 'child' },
  'with_retry': { kind: 'withRetry', idPrefix: 'retry' },
  'join_all': { kind: 'promiseAllSettled', idPrefix: 'allsettled' },
  'try_join_all': { kind: 'promiseAll', idPrefix: 'all' },
  'select_ok': { kind: 'promiseAny', idPrefix: 'any' },
  'race': { kind: 'promiseRace', idPrefix: 'race' },
}

// ---------------------------------------------------------------------------
// Text scanning helpers (comments, literals and brackets)
// ---------------------------------------------------------------------------

/**
 * Return the index just after the string, raw string or char literal that
 * starts at `index`, or -1 when no literal starts there. A lifetime such as
 * `'a` is not a literal.
 */
function literalEnd(text: string, index: number): number {
  const ch = text[index]
  if (ch === '"') {
    for (let i = index + 1; i < text.length; i++) {
      if (text[i] === '\\') i++
      else if (text[i] === '"') return i + 1
    }
    return text.length
  }
  if (ch === 'r' && (index === 0 || !/\w/.test(text[index - 1]))) {
    const raw = /^r(#*)"/.exec(text.slice(index, index + 20))
    if (raw) {
      const closing = `"${raw[1]}`
      const end = text.indexOf(closing, index + raw[0].length)
      return end === -1 ? text.length : end + closing.length
    }
  }
  if (ch === "'") {
    const char = /^'(?:\\[^']*|[^\\'])'/.exec(text.slice(index, index + 16))
    if (char) return index + char[0].length
  }
  return -1
}

/**
 * Blank out `//` and nested block comments. Newlines and offsets are kept, so
 * line numbers and character positions stay valid. String contents are left
 * alone, so a `//` inside a URL string survives.
 */
function stripComments(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      out += text.slice(i, literal)
      i = literal
    } else if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') {
        out += ' '
        i++
      }
    } else if (text.startsWith('/*', i)) {
      let depth = 0
      while (i < text.length) {
        if (text.startsWith('/*', i)) {
          depth++
          out += '  '
          i += 2
        } else if (text.startsWith('*/', i)) {
          depth--
          out += '  '
          i += 2
          if (depth === 0) break
        } else {
          out += text[i] === '\n' ? '\n' : ' '
          i++
        }
      }
    } else {
      out += text[i]
      i++
    }
  }
  return out
}

/** Index of the bracket that closes the one at `openIndex`, or -1. */
function matchingClose(text: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Index of the `{` that opens the block after an `if` or fn header, skipping
 * braces nested in parentheses. Returns -1 when a `;` or `}` comes first.
 */
function findBlockOpen(text: string, fromIndex: number): number {
  let depth = 0
  for (let i = fromIndex; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && ch === '{') return i
    else if (depth === 0 && (ch === ';' || ch === '}')) return -1
  }
  return -1
}

/** The text inside the brace block whose `{` is at `openIndex`. */
function extractBraceBlock(text: string, openIndex: number): string {
  const close = matchingClose(text, openIndex)
  return text.slice(openIndex + 1, close === -1 ? text.length : close)
}

/** 1-based line number of a character offset. */
function lineOfOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++
  }
  return line
}

interface SplitPart {
  text: string
  /** Offset of the part within the text it was split from, plus the base offset. */
  start: number
}

/**
 * Split call arguments on top-level commas. Brackets, literals and closure
 * parameter lists such as `|child, idx|` do not split.
 */
function splitArguments(text: string, baseOffset = 0): SplitPart[] {
  const parts: SplitPart[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (depth === 0 && ch === '|' && /^(?:move)?$/.test(text.slice(start, i).trim())) {
      const closing = text.indexOf('|', i + 1)
      if (closing !== -1) i = closing
    } else if (depth === 0 && ch === ',') {
      parts.push({ text: text.slice(start, i), start: baseOffset + start })
      start = i + 1
    }
  }
  parts.push({ text: text.slice(start), start: baseOffset + start })
  return parts.filter((part) => part.text.trim() !== '')
}

/**
 * Offset where the last top-level statement or tail expression of a block
 * starts. A statement ends at a top-level `;`, or at a closing brace that is
 * not followed by `else`, a method call or an operator that continues it.
 */
function lastStatementStart(text: string): number {
  let depth = 0
  let current = -1
  let last = 0
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue
    if (depth === 0 && current === -1) {
      current = i
      last = i
    }
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0 && ch === '}' && !/^\s*(?:else\b|as\b|[.?;,)\]}])/.test(text.slice(i + 1, i + 12))) {
        current = -1
      }
    } else if (depth === 0 && ch === ';') {
      current = -1
    }
  }
  return last
}

// ---------------------------------------------------------------------------
// Rust-specific parsing
// ---------------------------------------------------------------------------

/** Find the crate alias: `use aws_durable_execution_sdk as durable;`. */
function findCrateAlias(source: string): string {
  const match = source.match(/use\s+aws_durable_execution_sdk\s+as\s+(\w+)\s*;/)
  return match?.[1] ?? 'durable'
}

/** Names of parameters typed `DurableContext` in a parameter list. */
function contextParamsOf(parameters: string): string[] {
  return [...parameters.matchAll(/(\w+)\s*:\s*(?:&\s*(?:mut\s+)?)?(?:\w+::)*DurableContext/g)].map((match) => match[1])
}

/** Find DurableContext parameter names from `ctx: durable::DurableContext` signatures. */
function findContextParam(source: string): string[] {
  const names = new Set<string>(contextParamsOf(source))
  if (names.size === 0) {
    names.add('ctx')
    names.add('context')
  }
  return [...names]
}

interface RustFunction {
  /** 1-based line of the `fn` keyword. */
  line: number
  /** Names of the parameters typed DurableContext. */
  contextNames: string[]
  /** Offset of the opening brace of the body. */
  bodyOpen: number
}

/** Find `fn name(...) { ... }` anywhere in the file. */
function findFunction(source: string, name: string): RustFunction | undefined {
  const match = new RegExp(`\\bfn\\s+${name}\\s*(?:<[^>(]*>)?\\s*\\(`).exec(source)
  if (!match) return undefined
  const open = match.index + match[0].length - 1
  const close = matchingClose(source, open)
  if (close === -1) return undefined
  const bodyOpen = findBlockOpen(source, close + 1)
  if (bodyOpen === -1) return undefined
  return {
    line: lineOfOffset(source, match.index),
    contextNames: contextParamsOf(source.slice(open + 1, close)),
    bodyOpen,
  }
}

/** Find the handler body: either a named fn or an inline closure. */
function extractHandlerBody(
  source: string,
  alias: string,
): { body: string; offset: number } | null {
  const entryPattern = new RegExp(`${alias}::(?:run_with_options|run|wrap)\\s*\\(`)
  const entry = entryPattern.exec(source)
  if (!entry) return null

  const argStart = entry.index + entry[0].length
  const argHead = source.slice(argStart, argStart + 120)

  // Inline closure: run(|event, ctx| async move { ... }), or a closure that
  // forwards to a named fn: run(move |event, ctx| handler(client.clone(), ctx))
  if (/^\s*(?:move\s+)?\|/.test(argHead)) {
    const closureTail = source.slice(argStart)
    const paramsOpen = closureTail.indexOf('|')
    const paramsClose = closureTail.indexOf('|', paramsOpen + 1)
    const afterParams = paramsClose === -1 ? '' : closureTail.slice(paramsClose + 1)
    const forwarded = afterParams.match(/^\s*(\w+)\s*\(/)
    if (forwarded && forwarded[1] !== 'async') {
      const target = findFunction(source, forwarded[1])
      if (target) {
        return {
          body: extractBraceBlock(source, target.bodyOpen),
          offset: lineOfOffset(source, target.bodyOpen),
        }
      }
    }
    const asyncBlock = closureTail.match(/async(?:\s+move)?\s*\{/)
    if (!asyncBlock || asyncBlock.index == null) return null
    const braceIdx = argStart + asyncBlock.index + asyncBlock[0].length - 1
    return { body: extractBraceBlock(source, braceIdx), offset: lineOfOffset(source, braceIdx) }
  }

  // Named function: run(handler) → async fn handler(...) { ... }
  const nameMatch = argHead.match(/^\s*(\w+)\s*[,)]/)
  if (!nameMatch) return null
  const handlerFn = findFunction(source, nameMatch[1])
  if (!handlerFn) return null

  return {
    body: extractBraceBlock(source, handlerFn.bodyOpen),
    offset: lineOfOffset(source, handlerFn.bodyOpen),
  }
}

// ---------------------------------------------------------------------------
// Builder chains
// ---------------------------------------------------------------------------

/** One `.method(args)` call of a builder chain. Offsets are in the chain's text. */
interface ChainSegment {
  name: string
  /** Offset of the `.` that starts the call. */
  start: number
  /** Offset just after the opening parenthesis (equal to `argsEnd` when there are none). */
  argsStart: number
  /** Offset of the closing parenthesis. */
  argsEnd: number
  /** Offset just after the call. */
  end: number
}

/** Read the `.method::<T>(args)` call whose `.` is at `dotIndex`. */
function readSegment(text: string, dotIndex: number): ChainSegment | undefined {
  let i = dotIndex + 1
  while (/\s/.test(text[i] ?? '')) i++
  const ident = /^[A-Za-z_]\w*/.exec(text.slice(i, i + 64))
  if (!ident) return undefined
  const name = ident[0]
  i += name.length
  const identEnd = i

  let j = i
  while (/\s/.test(text[j] ?? '')) j++
  if (text.startsWith('::', j)) {
    j += 2
    while (/\s/.test(text[j] ?? '')) j++
    if (text[j] === '<') {
      let angleDepth = 0
      for (; j < text.length; j++) {
        if (text[j] === '<') angleDepth++
        else if (text[j] === '>' && --angleDepth === 0) {
          j++
          break
        }
      }
      while (/\s/.test(text[j] ?? '')) j++
    }
  }
  if (text[j] === '(') {
    const close = matchingClose(text, j)
    if (close === -1) return undefined
    return { name, start: dotIndex, argsStart: j + 1, argsEnd: close, end: close + 1 }
  }
  // A field access or `.await`: no argument list.
  return { name, start: dotIndex, argsStart: identEnd, argsEnd: identEnd, end: identEnd }
}

/**
 * Read a whole builder chain starting at the `.` of its first call, following
 * `.method(...)`, `.await` and `?` across lines until the chain stops. Nested
 * closures sit inside the argument parentheses, so their `.await` calls and
 * `.name(...)` calls never become segments of this chain.
 */
function readChain(text: string, dotIndex: number): ChainSegment[] {
  const first = readSegment(text, dotIndex)
  if (!first) return []
  const segments = [first]
  let position = first.end
  for (;;) {
    let next = position
    while (/[\s?]/.test(text[next] ?? '')) next++
    if (text[next] !== '.' || text[next + 1] === '.') break
    const segment = readSegment(text, next)
    if (!segment) break
    segments.push(segment)
    position = segment.end
  }
  return segments
}

/**
 * Resolve the node's name from the last `.name(...)` of its own chain.
 * Resolution layers: string literal, local constant propagation, identifier
 * fallback.
 */
function extractNameArg(text: string, segments: ChainSegment[], source: string): string | undefined {
  const nameSegment = segments.filter((segment) => segment.name === 'name').pop()
  if (!nameSegment) return undefined
  const argument = text.slice(nameSegment.argsStart, nameSegment.argsEnd).trim()
  const literal = argument.match(/^"([^"]+)"$/)
  if (literal) return literal[1]
  const ident = argument.match(/^&?\s*(\w+)$/)
  if (ident) return resolveConstBinding(source, ident[1]) ?? ident[1]
  return undefined
}

/** Resolve `let ident = "literal";` (or `let ident: &str = "literal";`). */
function resolveConstBinding(source: string, ident: string): string | undefined {
  const pattern = new RegExp(`\\blet\\s+${ident}\\s*(?::\\s*&?\\s*str)?\\s*=\\s*"([^"]+)"`)
  return pattern.exec(source)?.[1]
}

interface RustConfigFlags {
  nestingType?: string
  completionConfig?: string
  stepSemantics?: string
  tenantId?: string
  subType?: string
  maxConcurrency?: number
  retryStrategy?: string
  /** The step names its semantics explicitly, but the name is the default (at least once). */
  semanticsExplicit?: boolean
  /** An `on_pause` hook, or a retry strategy that pauses the execution. */
  pauses?: boolean
}

function extractRustConfig(chain: string): RustConfigFlags {
  const flags: RustConfigFlags = {}

  const nesting = chain.match(/\.nesting\(\s*(?:\w+::)*NestingMode::(\w+)/)
  if (nesting) flags.nestingType = nesting[1] === 'Flat' ? 'FLAT' : 'NESTED'

  // A virtual child context (or virtual with_retry block) writes no record of
  // its own, which is the child-context equivalent of NestingMode::Flat.
  if (/\.virtual_context\(\s*\)/.test(chain)) flags.nestingType = 'FLAT'

  if (/\.completion\(/.test(chain)) {
    const parts: string[] = []
    const min = chain.match(/\.min_successful\(\s*(\d+)/)
    if (min) parts.push(`minSuccessful:${min[1]}`)
    const count = chain.match(/\.tolerated_failure_count\(\s*(\d+)/)
    if (count) parts.push(`toleratedFailures:${count[1]}`)
    const pct = chain.match(/\.tolerated_failure_percentage\(\s*(\d+)/)
    if (pct) parts.push(`toleratedPct:${pct[1]}%`)
    flags.completionConfig = parts.length > 0 ? parts.join(' ') : 'completion'
  }

  const semantics = chain.match(/\.semantics\(\s*(?:\w+::)*StepSemantics::(\w+)/)
  if (semantics) {
    flags.stepSemantics = normalizeStepSemantics(semantics[1])
    if (!flags.stepSemantics) flags.semanticsExplicit = true
  }

  const tenant = chain.match(/\.tenant_id\(\s*"([^"]+)"/)
  if (tenant) flags.tenantId = tenant[1]

  const subTypeLiteral = chain.match(/\.sub_type\(\s*(?:[\w:]+::)?OperationSubType::(?:new|try_from)\(\s*"([^"]+)"/)
    ?? chain.match(/\.sub_type\(\s*"([^"]+)"\s*\.parse\(\)/)
  if (subTypeLiteral) {
    flags.subType = subTypeLiteral[1]
  } else {
    const subTypeConst = chain.match(/\.sub_type\(\s*(?:[\w:]+::)?OperationSubType::(\w+)\s*\)/)
    if (subTypeConst && !['new', 'try_from'].includes(subTypeConst[1])) flags.subType = subTypeConst[1]
  }

  const concurrency = chain.match(/\.max_concurrency\(\s*(\d+)/)
  if (concurrency) flags.maxConcurrency = Number(concurrency[1])

  if (/\.retry_strategy(?:_config)?\(/.test(chain)) flags.retryStrategy = 'retry_strategy'

  // Experimental pause-on-retry: a hook that runs when the execution pauses, or a retry
  // strategy that pauses (`pause_every(n)` on the config, `RetryDecision::with_pause`).
  // `pause_every(0)` switches pausing off.
  const everyCalls = [...chain.matchAll(/\.pause_every\(\s*([^)]*?)\s*\)/g)]
  const pausesEvery = everyCalls.some((call) => !/^0(?:_?[iu](?:8|16|32|64|128|size))?$/.test(call[1]))
  if (/\.(?:on_pause|submitter_on_pause)\(|\bwith_pause\b/.test(chain) || pausesEvery) flags.pauses = true

  return flags
}

/**
 * Read the handler-level defaults from the `Options::builder()` expression passed to
 * `run_with_options`. The expression is inline, a local variable, or a function that returns it.
 */
function findHandlerDefaults(source: string, alias: string): { stepSemantics?: string; retryStrategy?: string } {
  const entry = new RegExp(`${alias}::run_with_options\\s*\\(`).exec(source)
  if (!entry) return {}
  const open = entry.index + entry[0].length - 1
  const close = matchingClose(source, open)
  const args = splitArguments(source.slice(open + 1, close === -1 ? source.length : close))
  const options = args[1]?.text.trim()
  if (!options) return {}

  let expression = options
  if (!/\bOptions\s*::\s*builder\b/.test(expression)) {
    const ident = options.match(/^(\w+)\s*(?:\(\s*\))?\s*\??\s*(?:\.clone\(\s*\))?$/)?.[1]
    if (!ident) return {}
    const variable = new RegExp(`\\blet\\s+(?:mut\\s+)?${ident}\\b[^=;]*=`).exec(source)
    const fn = findFunction(source, ident)
    if (variable && !/^\w+\s*\(/.test(options)) {
      const start = variable.index + variable[0].length
      expression = source.slice(start, findStatementEnd(source, start))
    } else if (fn) {
      expression = extractBraceBlock(source, fn.bodyOpen)
    } else {
      return {}
    }
  }

  const defaults: { stepSemantics?: string; retryStrategy?: string } = {}
  const semantics = expression.match(/\.default_step_semantics\(\s*(?:\w+::)*StepSemantics::(\w+)/)
  if (semantics) defaults.stepSemantics = semantics[1]
  if (/\.default_retry_strategy(?:_config)?\(/.test(expression)) defaults.retryStrategy = 'retry_strategy'
  return defaults
}


// ---------------------------------------------------------------------------
// Parallel branches
// ---------------------------------------------------------------------------

/** A `Branch::new(name, body)` or `set.add(name, body)` call found in the source. */
interface BranchSpec {
  name: string
  /** The body expression: a closure, a function name or a factory call. */
  bodyExpression?: string
  /** 1-based line where the body expression starts, or the call line when there is none. */
  bodyLine: number
}

/** Names bound to a `BranchSet::new()` in the file. */
function findBranchSetNames(source: string): string[] {
  const pattern = /\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]+)?=\s*(?:[\w:]*::)?BranchSet::new\b/g
  return [...source.matchAll(pattern)].map((match) => match[1])
}

/** Collect the calls matched by `pattern` (which ends at the opening parenthesis) as branch specs. */
function collectBranchSpecs(
  text: string,
  from: number,
  to: number,
  pattern: RegExp,
  lineAt: (offset: number) => number,
  source: string,
): BranchSpec[] {
  const specs: BranchSpec[] = []
  pattern.lastIndex = from
  let skipUntil = -1
  let match
  while ((match = pattern.exec(text)) !== null && match.index < to) {
    if (match.index < skipUntil) continue
    const open = match.index + match[0].length - 1
    const close = matchingClose(text, open)
    if (close === -1) continue
    skipUntil = close
    const args = splitArguments(text.slice(open + 1, close), open + 1)
    if (args.length === 0) continue

    const nameText = args[0].text.trim()
    const nameLiteral = nameText.match(/^"([^"]*)"$/)
    const nameIdent = nameText.match(/^&?\s*(\w+)$/)
    const name = nameLiteral?.[1]
      ?? (nameIdent ? resolveConstBinding(source, nameIdent[1]) ?? nameIdent[1] : 'branch')

    const body = args[1]
    specs.push({
      name,
      bodyExpression: body?.text.trim(),
      bodyLine: lineAt(body ? body.start + (body.text.length - body.text.trimStart().length) : match.index),
    })
  }
  return specs
}

interface ResolvedBody {
  nodes: WorkflowNode[]
  /** Line of the function definition, when the body came from a named function. */
  definitionLine?: number
}

/** Functions and closures currently being resolved, to stop recursive references. */
const resolving = new Set<string>()

/**
 * Turn a branch or child-context body expression into nodes: an inline
 * closure (`|child| async move { ... }`), the name of an `async fn`, or a
 * factory call that returns a closure.
 */
function resolveBodyExpression(
  expression: string,
  expressionLine: number,
  contextNames: string[],
  source: string,
): ResolvedBody {
  const closure = /^(?:async\s+)?(?:move\s+)?\|([^|]*)\|\s*(?:->[^{]*)?/.exec(expression)
  if (closure) {
    const param = closure[1].split(',')[0].trim().replace(/^mut\s+/, '').split(':')[0].trim()
    const rest = expression.slice(closure[0].length)
    const restLine = expressionLine + (closure[0].match(/\n/g)?.length ?? 0)
    const block = /^\s*(?:async(?:\s+move)?\s*)?\{/.exec(rest)
    const names = [...new Set([...(param && param !== '_' ? [param] : []), ...contextNames])]
    if (block) {
      const open = block[0].length - 1
      const inner = extractBraceBlock(rest, open)
      const innerLine = restLine + (rest.slice(0, open).match(/\n/g)?.length ?? 0)
      return { nodes: extractNodes(inner, names, source, innerLine) }
    }
    return { nodes: extractNodes(rest, names, source, restLine) }
  }

  const reference = /^(?:\w+::)*(\w+)\s*(\(|$)/.exec(expression)
  if (!reference) return { nodes: [] }
  const fnName = reference[1]
  const definition = findFunction(source, fnName)
  if (!definition) return { nodes: [] }
  if (resolving.has(fnName)) return { nodes: [], definitionLine: definition.line }

  resolving.add(fnName)
  try {
    const bodyText = extractBraceBlock(source, definition.bodyOpen)
    const bodyLine = lineOfOffset(source, definition.bodyOpen)
    const names = definition.contextNames.length > 0 ? definition.contextNames : contextNames

    // A factory such as `make_branch(x)` returns the closure that holds the durable calls.
    if (reference[2] === '(') {
      const returned = /(?:move\s+)?\|[^|]*\|\s*(?:->[^{]*)?\s*(?:async|\{)/.exec(bodyText)
      if (returned) {
        const closureText = bodyText.slice(returned.index)
        const closureLine = bodyLine + (bodyText.slice(0, returned.index).match(/\n/g)?.length ?? 0)
        const fromClosure = resolveBodyExpression(closureText, closureLine, names, source)
        if (fromClosure.nodes.length > 0) return { nodes: fromClosure.nodes, definitionLine: definition.line }
      }
    }
    return { nodes: extractNodes(bodyText, names, source, bodyLine), definitionLine: definition.line }
  } finally {
    resolving.delete(fnName)
  }
}

/** Build one parallel branch from its spec. */
function buildBranch(
  spec: BranchSpec,
  contextNames: string[],
  source: string,
): WorkflowBranch {
  const resolved: ResolvedBody = spec.bodyExpression
    ? resolveBodyExpression(spec.bodyExpression, spec.bodyLine, contextNames, source)
    : { nodes: [] }
  return {
    name: spec.name,
    dynamic: false,
    nodes: resolved.nodes.length > 0
      ? resolved.nodes
      : [{
        id: nextId('step'),
        kind: 'step',
        label: spec.name,
        sourceLine: resolved.definitionLine ?? spec.bodyLine,
      }],
  }
}

/** Count iterations for `for _ in 0..3` / `0..=3` ranges with literal bounds. */
function rustLoopIterations(header: string): number | undefined {
  const range = header.match(/\bin\s+(\d+)\s*\.\.(=?)\s*(\d+)$/)
  if (!range) return undefined
  const count = Number(range[3]) - Number(range[1]) + (range[2] ? 1 : 0)
  return count > 0 ? count : undefined
}

/** A `let name = ...;` statement at the top level of a block. Offsets are in the block's text. */
interface LetStatement {
  name: string
  /** Offset of the `let` keyword. */
  from: number
  /** Offset of the `;` that ends the statement. */
  to: number
}

/** The `let name ...` statements of a block, not counting the ones in nested blocks or closures. */
function topLevelLets(text: string): LetStatement[] {
  const lets: LetStatement[] = []
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (depth === 0 && ch === 'l' && text.startsWith('let', i) && !/\w/.test(text[i - 1] ?? '')) {
      const match = /^let\s+(?:mut\s+)?(\w+)\s*[:=]/.exec(text.slice(i, i + 300))
      if (match) lets.push({ name: match[1], from: i, to: findStatementEnd(text, i) })
    }
  }
  return lets
}

/** Argument range of the last top-level `.map(...)` call in an expression, as offsets in `text`. */
function lastMapCall(text: string): { argsStart: number; argsEnd: number } | undefined {
  let found: { argsStart: number; argsEnd: number } | undefined
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (depth === 0 && ch === '.') {
      const match = /^\.\s*map\s*\(/.exec(text.slice(i, i + 40))
      if (!match) continue
      const open = i + match[0].length - 1
      const close = matchingClose(text, open)
      if (close === -1) break
      found = { argsStart: open + 1, argsEnd: close }
      i = close
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// Statement scanning
// ---------------------------------------------------------------------------

type ClauseKind = 'if' | 'elif' | 'else'

interface Clause {
  kind: ClauseKind
  condition?: string
  nodes: WorkflowNode[]
  returns: boolean
  /** Absolute source line of the clause header. */
  line: number
  /** The clause ends with a `continue` or `break` of the loop in `scope`. */
  loopJump?: { kind: 'continue' | 'break'; scope: LoopScope }
  /** The clause holds no durable calls and only passes an `Err` on, which `?` does too. */
  propagates?: boolean
}

/** The loop a `continue` or `break` in the block being read refers to. */
interface JumpContext {
  scope: LoopScope
}

/** A closure declared with `let`, whose operations are drawn where it is called. */
interface LocalClosure {
  /** Text of the body, without the braces. */
  text: string
  /** Source line of the first character of `text`. */
  line: number
}

/**
 * Turn an if / else if / else chain into flat nodes. A condition node is
 * followed by its body. A body that does not return skips the later clauses
 * through `thenSkip` and rejoins the flow after the last one. An else body
 * follows the last condition as plain nodes, reached by its "no" edge. When no
 * if or else if body has durable calls, the else gets a `not (...)` condition.
 */
function emitClauseChain(chain: Clause[]): WorkflowNode[] {
  const guarded = chain.filter((clause) => clause.kind !== 'else')
  // A clause with no durable calls that ends the run still becomes a condition (a guard clause).
  // An `Err` arm that only returns the error is what `?` does, so it is not drawn as a condition.
  const isGuard = (clause: Clause) =>
    clause.kind !== 'else' && clause.nodes.length === 0 && clause.returns && !clause.propagates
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
 * What a nested block can see of the blocks around it: the operation a variable
 * holds (`null` when the nearest declaration holds none, which also stops the search),
 * and a way to take a node out of the sequence that holds it.
 */
interface OuterScope {
  find(name: string): { node?: WorkflowNode } | undefined
  remove(node: WorkflowNode): void
  /** Closures declared in the enclosing blocks, by name. */
  locals(): ReadonlyMap<string, LocalClosure>
}

function extractNodes(
  body: string,
  contextNames: string[],
  source: string,
  baseLineOffset: number,
  outer?: OuterScope,
  jump?: JumpContext,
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

  /** Index in `lines` of the line that holds a character offset. */
  const lineIndexAt = (charOffset: number): number => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (lineStarts[middle] <= charOffset) low = middle
      else high = middle - 1
    }
    return low
  }
  const lineAt = (charOffset: number): number => baseLineOffset + lineIndexAt(charOffset)

  // Calls that are read as branches below: their text must not be scanned again as statements.
  const consumed: Array<[number, number]> = []
  const branchSetNames = findBranchSetNames(source)
  const consumePatterns = [
    /\bBranch::new\s*\(/g,
    ...branchSetNames.map((name) => new RegExp(`(?<![\\w.])${name}\\s*\\.\\s*add\\s*\\(`, 'g')),
  ]
  for (const pattern of consumePatterns) {
    for (const match of body.matchAll(pattern)) {
      const close = matchingClose(body, match.index + match[0].length - 1)
      if (close !== -1) consumed.push([match.index, close])
    }
  }
  const isConsumed = (charOffset: number): boolean =>
    consumed.some(([from, to]) => charOffset >= from && charOffset <= to)

  /** Read an if / else if / else chain whose `if` keyword is at `ifOffset`. */
  /** How a block or expression ends: by a return, by a continue or break of the loop, or by passing an `Err` on. */
  const endingOf = (text: string): { returns: boolean; loopJump?: Clause['loopJump']; propagates: boolean } => {
    const last = text.slice(lastStatementStart(text)).trim()
    const kind = jump ? /^(continue|break)\s*;?$/.exec(last)?.[1] as 'continue' | 'break' | undefined : undefined
    return {
      returns: /^return\b/.test(last) || kind !== undefined,
      ...(kind && jump ? { loopJump: { kind, scope: jump.scope } } : {}),
      propagates: /^return\s+Err\b/.test(last) || /^Err\s*\(.*\)\s*\?\s*;?$/s.test(last),
    }
  }

  /** The label of a header that holds a durable call: the pattern of `let Err(e) = ctx.step(...)` with the operation's label. */
  const headerLabel = (header: string, headerNodes: WorkflowNode[]): string => {
    const text = header.replace(/\s+/g, ' ').trim()
    if (headerNodes.length === 0) return text
    const pattern = /^let\s+(.*?)\s*=\s/.exec(text)?.[1]
    return pattern ? `let ${pattern} = ${headerNodes[0].label}` : text
  }

  const readClauseChain = (ifOffset: number): { chain: Clause[]; endOffset: number; headerNodes: WorkflowNode[] } | undefined => {
    const chain: Clause[] = []
    let cursor = ifOffset
    let endOffset = ifOffset
    let headerNodes: WorkflowNode[] = []

    for (;;) {
      const open = findBlockOpen(body, cursor + 2)
      if (open === -1) break
      const close = matchingClose(body, open)
      if (close === -1) break
      const clauseBody = body.slice(open + 1, close)
      // A durable call in the header (`if let Err(e) = ctx.step(...).await`) runs before the condition is decided.
      if (chain.length === 0) headerNodes = extractNodes(body.slice(cursor + 2, open), contextNames, source, lineAt(cursor), scopeAt(cursor))
      const ending = endingOf(clauseBody)
      chain.push({
        kind: chain.length === 0 ? 'if' : 'elif',
        condition: chain.length === 0
          ? headerLabel(body.slice(cursor + 2, open), headerNodes)
          : body.slice(cursor + 2, open).replace(/\s+/g, ' ').trim(),
        nodes: extractNodes(clauseBody, contextNames, source, lineAt(open), scopeAt(open), jump),
        returns: ending.returns,
        line: lineAt(cursor),
        ...(ending.loopJump ? { loopJump: ending.loopJump } : {}),
        ...(ending.propagates ? { propagates: true } : {}),
      })
      endOffset = close

      const elseMatch = /^\s*else\b\s*/.exec(body.slice(close + 1))
      if (!elseMatch) break
      const afterElse = close + 1 + elseMatch[0].length
      if (/^if[\s(]/.test(body.slice(afterElse, afterElse + 3))) {
        cursor = afterElse
        continue
      }
      if (body[afterElse] === '{') {
        const elseClose = matchingClose(body, afterElse)
        if (elseClose !== -1) {
          const elseBody = body.slice(afterElse + 1, elseClose)
          const elseEnding = endingOf(elseBody)
          chain.push({
            kind: 'else',
            nodes: extractNodes(elseBody, contextNames, source, lineAt(afterElse), scopeAt(afterElse), jump),
            returns: elseEnding.returns,
            line: lineAt(close + 1 + elseMatch[0].search(/\S/)),
            ...(elseEnding.loopJump ? { loopJump: elseEnding.loopJump } : {}),
          })
          endOffset = elseClose
        }
      }
      break
    }
    return chain.length > 0 ? { chain, endOffset, headerNodes } : undefined
  }

  /**
   * Read a `match` whose keyword is at `matchOffset`: one clause per arm. A durable call in the
   * scrutinee (`match ctx.step(...).await { Ok(..) => .., Err(..) => .. }`) is drawn before the arms.
   */
  const readMatch = (matchOffset: number): { chain: Clause[]; endOffset: number; headerNodes: WorkflowNode[] } | undefined => {
    const open = findBlockOpen(body, matchOffset + 5)
    if (open === -1) return undefined
    const close = matchingClose(body, open)
    if (close === -1) return undefined
    const scrutineeText = body.slice(matchOffset + 5, open)
    const headerNodes = extractNodes(scrutineeText, contextNames, source, lineAt(matchOffset), scopeAt(matchOffset))
    const scrutinee = headerNodes.length > 0 ? headerNodes[0].label : scrutineeText.replace(/\s+/g, ' ').trim()

    // Offset of the first top-level `=>` or `,` at or after `from`, skipping brackets and literals.
    const findTop = (from: number, stop: string): number => {
      let depth = 0
      for (let k = from; k < close; k++) {
        const literal = literalEnd(body, k)
        if (literal > k) {
          k = literal - 1
          continue
        }
        const ch = body[k]
        if (ch === '(' || ch === '[' || ch === '{') depth++
        else if (ch === ')' || ch === ']' || ch === '}') depth--
        else if (depth === 0 && stop === '=>' && ch === '=' && body[k + 1] === '>') return k
        else if (depth === 0 && stop === ',' && ch === ',') return k
      }
      return close
    }

    const arms: { pattern: string; armStart: number; armEnd: number; line: number }[] = []
    let cursor = open + 1
    while (cursor < close) {
      while (cursor < close && /[\s,]/.test(body[cursor])) cursor++
      if (cursor >= close) break
      const arrow = findTop(cursor, '=>')
      if (arrow >= close) break
      const pattern = body.slice(cursor, arrow).replace(/\s+/g, ' ').trim()
      let bodyStart = arrow + 2
      while (bodyStart < close && /\s/.test(body[bodyStart])) bodyStart++
      let armStart = bodyStart
      let armEnd: number
      let next: number
      if (body[bodyStart] === '{') {
        const blockClose = matchingClose(body, bodyStart)
        if (blockClose === -1) break
        armStart = bodyStart + 1
        armEnd = blockClose
        next = blockClose + 1
      } else {
        armEnd = findTop(bodyStart, ',')
        next = armEnd + 1
      }
      arms.push({ pattern, armStart, armEnd, line: lineAt(cursor) })
      cursor = next
    }
    if (arms.length === 0) return undefined

    const armNodes = arms.map((arm) => extractNodes(body.slice(arm.armStart, arm.armEnd), contextNames, source, lineAt(arm.armStart), scopeAt(arm.armStart), jump))
    const chainNodes = armNodes.map((list) => list.length)
    const chainReturns = arms.map((arm) => endingOf(body.slice(arm.armStart, arm.armEnd)).returns)
    const chain: Clause[] = arms.map((arm, index) => {
      const armText = body.slice(arm.armStart, arm.armEnd)
      const ending = endingOf(armText)
      const wildcard = index === arms.length - 1 && /^(?:_|[a-z_]\w*)$/.test(arm.pattern)
      // A default arm that follows an arm with nothing to draw must say which values it takes.
      const skipped = arms.slice(0, index).filter((_, before) => chainNodes[before] === 0 && !chainReturns[before]).length > 0
      const others = arms.slice(0, index).map((previous) => previous.pattern).join(' | ')
      const asCondition = wildcard && skipped
      return {
        kind: wildcard && !skipped ? 'else' : index === 0 ? 'if' : 'elif',
        condition: wildcard && !skipped ? undefined : asCondition ? `${scrutinee} is not ${others}` : `${scrutinee} is ${arm.pattern}`,
        nodes: armNodes[index],
        returns: ending.returns,
        line: arm.line,
        ...(ending.loopJump ? { loopJump: ending.loopJump } : {}),
        ...(ending.propagates ? { propagates: true } : {}),
      }
    })
    // The first clause of an emitted chain is an `if`, whatever arm it came from.
    const firstGuarded = chain.findIndex((clause) => clause.kind !== 'else')
    if (firstGuarded !== -1) chain[firstGuarded].kind = 'if'
    return { chain, endOffset: close, headerNodes }
  }

  /**
   * Find the durable call that starts on line `index`: `ctx.step(` on one line,
   * or rustfmt's split form with `ctx` ending the previous line and `.step(`
   * starting this one. When several calls share a line the first one wins.
   */
  const findCall = (index: number): { method: string; dotIndex: number } | undefined => {
    const line = lines[index]
    let best: { method: string; dotIndex: number } | undefined
    for (const method of Object.keys(PRIMITIVES)) {
      for (const contextName of contextNames) {
        const sameLine = new RegExp(`(?<![\\w.])${contextName}\\s*\\.\\s*${method}\\s*(?:::\\s*<|\\()`).exec(line)
        let dotIndex = -1
        if (sameLine) {
          dotIndex = lineStarts[index] + sameLine.index + sameLine[0].indexOf('.')
        } else if (
          index > 0
          && new RegExp(`^\\s*\\.\\s*${method}\\s*(?:::\\s*<|\\()`).test(line)
          && new RegExp(`(?<![\\w.])${contextName}$`).test(lines[index - 1].trim())
        ) {
          dotIndex = lineStarts[index] + line.indexOf('.')
        }
        if (dotIndex === -1 || isConsumed(dotIndex)) continue
        if (!best || dotIndex < best.dotIndex) best = { method, dotIndex }
      }
    }
    return best
  }

  // Offset of the call that produced each node, to tell which node a `let` statement holds.
  const offsetOf = new Map<WorkflowNode, number>()
  const letStatements = topLevelLets(body)

  // Members of a combinator that were found in an enclosing block.
  const outerUsed: WorkflowNode[] = []

  // Operations started with `.spawn()` and held in a `let` (DV-3), for the ones awaited later.
  const spawned: Array<{ node: WorkflowNode; variable: string; statement: LetStatement; start: number }> = []

  // Closures declared with `let` in this block (`let compensate = || async { ... };`). One that holds
  // durable calls and is called by name is drawn where it is called, so a closure that only an error
  // branch calls sits on that branch. A closure without durable calls (a retry or wait strategy kept
  // in a variable) is not the workflow's flow, so the `if` statements in it are skipped.
  const allLocals = new Map<string, LocalClosure>(outer?.locals() ?? [])
  const closureSkips = new Map<number, number>()
  {
    const durableCall = new RegExp(`(?<![\\w.])(?:${contextNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\.\\s*(?:${Object.keys(PRIMITIVES).join('|')})\\s*(?:::\\s*<|\\()`)
    for (const statement of letStatements) {
      const head = /^let\s+(?:mut\s+)?(\w+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:move\s+)?\|[^|]*\|\s*(?:->\s*[^{]+?)?\s*(?:async\s+)?(?:move\s+)?(\{)?/.exec(body.slice(statement.from, statement.to + 1))
      if (!head) continue
      let text: string
      let textStart: number
      if (head[2] === '{') {
        const open = statement.from + head[0].length - 1
        const close = matchingClose(body, open)
        if (close === -1 || close > statement.to) continue
        text = body.slice(open + 1, close)
        textStart = open + 1
      } else {
        textStart = statement.from + head[0].length
        text = body.slice(textStart, statement.to)
      }
      const callPattern = new RegExp(`(?<![\\w.])${head[1]}\\s*\\(`, 'g')
      const outside = body.slice(0, statement.from) + ' '.repeat(statement.to + 1 - statement.from) + body.slice(statement.to + 1)
      const hasDurable = contextNames.length > 0 && durableCall.test(text)
      if (hasDurable && !callPattern.test(outside)) continue
      if (hasDurable) allLocals.set(head[1], { text, line: lineAt(textStart) })
      closureSkips.set(lineIndexAt(statement.from), lineIndexAt(statement.to))
      consumed.push([statement.from, statement.to])
    }
  }

  const nodesIn = (from: number, to: number): WorkflowNode[] =>
    nodes.filter((node) => {
      const at = offsetOf.get(node)
      return at !== undefined && at >= from && at <= to
    })
  /** The scope a block that opens at `offset` in this body sees: this body's lets before it, then the outer ones. */
  const scopeAt = (offset: number): OuterScope => ({
    find: (name) => {
      const statement = lastLet(name, offset)
      return statement ? { node: nodesIn(statement.from, statement.to)[0] } : outer?.find(name)
    },
    remove: (node) => {
      const index = nodes.indexOf(node)
      if (index !== -1) nodes.splice(index, 1)
      else outer?.remove(node)
    },
    locals: () => allLocals,
  })
  const lastLet = (name: string, before: number): LetStatement | undefined =>
    [...letStatements].reverse().find((statement) => statement.name === name && statement.from < before)
  const letInitializer = (statement: LetStatement): { text: string; start: number } | undefined => {
    const head = /^let\s+(?:mut\s+)?\w+\s*(?::[^=]*)?=(?!=)/.exec(body.slice(statement.from, statement.to))
    if (!head) return undefined
    const start = statement.from + head[0].length
    return { text: body.slice(start, statement.to), start }
  }

  /** The operation node for one member of a combinator: a variable, or a call written in place. */
  const resolveMember = (text: string, start: number, before: number): WorkflowNode | undefined => {
    const trimmed = text.trim()
    const from = start + (text.length - text.trimStart().length)
    const variable = /^&?\s*(?:mut\s+)?(\w+)$/.exec(trimmed)
    if (variable) {
      const statement = lastLet(variable[1], before)
      if (statement) return nodesIn(statement.from, statement.to)[0]
      const found = outer?.find(variable[1])?.node
      if (found) outerUsed.push(found)
      return found
    }
    const existing = nodesIn(from, from + trimmed.length)[0]
    if (existing) return existing
    return extractNodes(trimmed, contextNames, source, lineAt(from))[0]
  }

  /**
   * The branches of a combinator's list argument: an array or `vec![...]`, a variable
   * that holds one, or a `.map(...)` over items (one dynamic branch). `used` are the
   * nodes that now sit in a branch and must leave the sequence.
   */
  const resolveList = (
    text: string,
    start: number,
    before: number,
    depth = 0,
    own?: LetStatement,
  ): { branches: WorkflowBranch[]; used: WorkflowNode[] } => {
    const none = { branches: [], used: [] }
    if (depth > 4) return none
    const trimmed = text.trim()
    const from = start + (text.length - text.trimStart().length)

    const literal = /^(?:vec\s*!\s*)?\[/.exec(trimmed)
    if (literal) {
      const open = literal[0].length - 1
      if (matchingClose(trimmed, open) === trimmed.length - 1) {
        const inner = trimmed.slice(open + 1, -1)
        if (findStatementEnd(inner, 0) < inner.length) return none
        const branches: WorkflowBranch[] = []
        const used: WorkflowNode[] = []
        for (const element of splitArguments(inner, from + open + 1)) {
          const member = resolveMember(element.text, element.start, before)
          if (!member) continue
          branches.push({ name: member.label, dynamic: false, nodes: [member] })
          used.push(member)
        }
        return { branches, used }
      }
    }

    const variable = /^&?\s*(?:mut\s+)?(\w+)$/.exec(trimmed)
    if (variable) {
      const statement = lastLet(variable[1], before)
      const initializer = statement && letInitializer(statement)
      return statement && initializer
        ? resolveList(initializer.text, initializer.start, statement.from, depth + 1, statement)
        : none
    }

    const mapCall = lastMapCall(trimmed)
    if (mapCall) {
      const argument = trimmed.slice(mapCall.argsStart, mapCall.argsEnd).trim()
      if (/^(?:move\s+)?\|/.test(argument)) {
        const mapped = own
          ? nodesIn(own.from, own.to)
          : resolveBodyExpression(argument, lineAt(from + mapCall.argsStart), contextNames, source).nodes
        if (mapped.length > 0) {
          return {
            branches: [{ name: mapped[0].label, dynamic: true, nodes: mapped }],
            used: own ? mapped : [],
          }
        }
      }
      // `builders.into_iter().map(ChildBuilder::spawn)`: the mapped items come from the receiver.
      const root = /^(\w+)\s*\./.exec(trimmed)?.[1]
      if (root && lastLet(root, before)) return resolveList(root, from, before, depth + 1)
    }
    return none
  }

  const withoutUsed = (used: WorkflowNode[]): void => {
    for (const node of used) {
      const index = nodes.indexOf(node)
      if (index !== -1) nodes.splice(index, 1)
    }
    // Members started in an enclosing block leave the sequence that holds them.
    for (const node of outerUsed.splice(0)) outer?.remove(node)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const absLine = baseLineOffset + i

    if (line === '') continue

    // A `let` closure that is drawn at its call sites, or holds no durable calls.
    if (closureSkips.has(i)) {
      i = Math.max(i, closureSkips.get(i) as number)
      continue
    }

    // if / else if / else chain → one condition node per clause with durable calls. The chain can
    // also be the value of a `let` (`let id = if cond { ctx.step(..).await? } else { .. };`).
    const valueOf = /^(?:let\s+(?:mut\s+)?[^=;]+?=(?!=)\s*|[\w.]+\s*=(?!=)\s*)(if|match)\b/.exec(line)
    const keyword = valueOf ? valueOf[1] : /^(if|match)\b/.exec(line)?.[1]
    if (keyword) {
      const lineIndent = lines[i].length - lines[i].trimStart().length
      const keywordOffset = lineStarts[i] + lineIndent + (valueOf ? valueOf[0].length - keyword.length : 0)
      const chainRead = keyword === 'if' ? readClauseChain(keywordOffset) : readMatch(keywordOffset)
      if (chainRead) {
        nodes.push(...chainRead.headerNodes, ...emitClauseChain(chainRead.chain))
        // Land on the closing brace line; the for loop's i++ moves past it.
        i = lineIndexAt(chainRead.endOffset)
        continue
      }
    }

    // for / while / loop → loop node followed by the loop body. The block opens
    // at the trailing brace; labeled loops (`'outer: for ...`) are supported.
    const loopMatch = line.match(/^(?:'\w+:\s*)?(for|while|loop)\b\s*(.*?)\s*\{$/)
    if (loopMatch) {
      const header = loopMatch[1] === 'loop' ? '' : loopMatch[2].trim()
      const braceIdx = lineStarts[i] + lines[i].trimEnd().length - 1
      const loopBody = extractBraceBlock(body, braceIdx)
      const loopScope: LoopScope = {}
      const bodyNodes = extractNodes(loopBody, contextNames, source, absLine, scopeAt(braceIdx), { scope: loopScope })

      if (bodyNodes.length > 0) {
        const iterations = loopMatch[1] === 'for' ? rustLoopIterations(header) : undefined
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

    // Durable primitive calls: ctx.<method>( with the full builder chain read
    // as one unit, so the name and config come from this call and no other.
    const call = findCall(i)

    // tokio::join!(a, b) and tokio::try_join!(a, b) over spawned handles: a combinator that records
    // no operation. try_join! returns at the first error (DV-39).
    const join = /(?<![\w])(?:\w+::)*(try_)?join!\s*\(/.exec(lines[i])
    if (join && !isConsumed(lineStarts[i] + join.index) && (!call || lineStarts[i] + join.index < call.dotIndex)) {
      const open = lineStarts[i] + join.index + join[0].length - 1
      const close = matchingClose(body, open)
      if (close !== -1) {
        const branches: WorkflowBranch[] = []
        const used: WorkflowNode[] = []
        for (const element of splitArguments(body.slice(open + 1, close), open + 1)) {
          const member = resolveMember(element.text, element.start, open)
          if (!member) continue
          branches.push({ name: member.label, dynamic: false, nodes: [member] })
          used.push(member)
        }
        if (branches.length > 0) {
          withoutUsed(used)
          const joined: WorkflowNode = {
            id: nextId('all'),
            kind: 'promiseAll',
            label: join[1] ? 'try_join!' : 'join!',
            branches,
            noOperation: true,
            sourceLine: lineAt(open),
          }
          offsetOf.set(joined, open)
          nodes.push(joined)
          i = Math.max(i, lineIndexAt(close))
          continue
        }
      }
    }

    if (!call) {
      // A call to a closure declared in this or an enclosing block: its operations run here.
      for (const [localName, local] of allLocals) {
        const localCall = new RegExp(`(?<![\\w.])${localName}\\s*\\(`).exec(lines[i])
        if (!localCall || isConsumed(lineStarts[i] + localCall.index) || resolving.has(`closure:${localName}`)) continue
        resolving.add(`closure:${localName}`)
        try {
          nodes.push(...extractNodes(local.text, contextNames, source, local.line, undefined, jump))
        } finally {
          resolving.delete(`closure:${localName}`)
        }
        break
      }
      continue
    }

    const info = PRIMITIVES[call.method]
    const segments = readChain(body, call.dotIndex)
    if (segments.length === 0) continue
    const primary = segments[0]
    const ownSegments = segments.slice(1)
    const chainText = ownSegments.map((segment) => body.slice(segment.start, segment.end)).join('\n')
    const primaryText = body.slice(primary.start, primary.end)
    const label = extractNameArg(body, ownSegments, source)
    const config = extractRustConfig(chainText)
    const callLine = lineAt(call.dotIndex)

    const node: WorkflowNode = {
      id: nextId(info.idPrefix),
      kind: info.kind,
      label: label ?? call.method.replace(/_/g, ' '),
      sourceLine: callLine,
    }

    if (info.kind === 'invoke') {
      const fnMatch = primaryText.match(/\.invoke::<[^>]*>\s*\(\s*&?\s*([^,\s]+)/)
        ?? primaryText.match(/\.invoke\s*\(\s*&?\s*([^,\s]+)/)
      if (fnMatch) node.target = fnMatch[1].replace(/^"|"$/g, '')
      if (config.tenantId) node.tenantId = config.tenantId
    }

    if (info.kind === 'parallel' || info.kind === 'map') {
      if (info.kind === 'map') {
        // map(items, callback): the callback is the one dynamic branch, run once per item.
        const callback = splitArguments(body.slice(primary.argsStart, primary.argsEnd), primary.argsStart)[1]
        const resolved = callback
          ? resolveBodyExpression(
            callback.text.trim(),
            lineAt(callback.start + (callback.text.length - callback.text.trimStart().length)),
            contextNames,
            source,
          )
          : undefined
        node.branches = resolved && hasOperation(resolved.nodes)
          ? [{ name: resolved.nodes[0].label, dynamic: true, nodes: resolved.nodes }]
          : extractRustBranches(body, primary, lineAt, source, contextNames)
      } else {
        node.branches = extractRustBranches(body, primary, lineAt, source, contextNames)
      }
      if (config.nestingType) node.nestingType = config.nestingType
      if (config.completionConfig) node.completionConfig = config.completionConfig
      if (config.maxConcurrency != null) node.maxConcurrency = config.maxConcurrency
    }

    if (info.kind === 'runInChildContext' || info.kind === 'withRetry') {
      if (config.nestingType) node.nestingType = config.nestingType
      const closureArgument = splitArguments(body.slice(primary.argsStart, primary.argsEnd), primary.argsStart)[0]
      node.children = closureArgument
        ? resolveBodyExpression(
          closureArgument.text.trim(),
          lineAt(closureArgument.start + (closureArgument.text.length - closureArgument.text.trimStart().length)),
          contextNames,
          source,
        ).nodes
        : []
    }

    if (info.kind === 'step' || info.kind === 'withRetry') {
      if (config.stepSemantics) node.stepSemantics = config.stepSemantics
      if (config.semanticsExplicit && info.kind === 'step') node.semanticsExplicit = true
      if (config.retryStrategy) node.retryStrategy = config.retryStrategy
      if (config.subType) node.subType = config.subType
    }

    if (info.kind === 'runInChildContext' && config.subType) {
      node.subType = config.subType
    }

    if (info.kind === 'createCallback' || info.kind === 'waitForCallback') {
      if (config.subType) node.subType = config.subType
    }

    if (config.pauses && (info.kind === 'step' || info.kind === 'waitForCallback')) node.pauses = true

    if (COMBINATOR_KINDS.has(info.kind)) {
      // One branch per operation the combinator waits on; those leave the main sequence.
      const list = splitArguments(body.slice(primary.argsStart, primary.argsEnd), primary.argsStart)[0]
      const resolved = list ? resolveList(list.text, list.start, call.dotIndex) : undefined
      if (resolved && resolved.branches.length > 0) {
        node.branches = resolved.branches
        withoutUsed(resolved.used)
      }
    }

    offsetOf.set(node, call.dotIndex)
    nodes.push(node)

    // `let handle = ctx.step(..).spawn();` starts the operation here and holds it for a later await.
    const chainEnd = segments[segments.length - 1].end
    if (!COMBINATOR_KINDS.has(info.kind) && segments[segments.length - 1].name === 'spawn') {
      const statement = letStatements.find((candidate) => candidate.from < call.dotIndex && call.dotIndex < candidate.to)
      const initializer = statement && letInitializer(statement)
      if (
        statement
        && initializer
        && /^\s*[\w.]+\s*$/.test(body.slice(initializer.start, call.dotIndex))
        && body.slice(chainEnd, statement.to).trim() === ''
      ) {
        spawned.push({ node, variable: statement.name, statement, start: call.dotIndex })
      }
    }

    // The chain and its arguments were read above: do not scan them again.
    i = Math.max(i, lineIndexAt(chainEnd - 1))
  }

  groupStartedTogether()
  return nodes

  /**
   * Operations started one after another with `.spawn()` and awaited one at a time run at the same
   * time (DV-3). Two or more that are all started before the first of them is awaited become the
   * branches of one `started together` node, placed where the first one starts. Operations between
   * the starts and the awaits stay in the sequence after it.
   */
  function groupStartedTogether(): void {
    // The body with string and char literals blanked, so a name inside a label is not a use.
    let masked = ''
    for (let k = 0; k < body.length; k++) {
      const literal = literalEnd(body, k)
      if (literal > k) {
        masked += body.slice(k, literal).replace(/[^\n]/g, ' ')
        k = literal - 1
      } else {
        masked += body[k]
      }
    }
    const braceDepthAt = (target: number): number => {
      let depth = 0
      for (let k = 0; k < target; k++) {
        if (masked[k] === '{') depth++
        else if (masked[k] === '}') depth--
      }
      return depth
    }

    const handles: Array<{ node: WorkflowNode; start: number; awaitAt: number }> = []
    for (const handle of spawned) {
      if (!nodes.includes(handle.node)) continue
      // The handle's first use must be `.await` in this block itself, up to the statement that declares the name again (`let quote = quote.await?;` still awaits it).
      const shadow = letStatements.find((statement) => statement.name === handle.variable && statement.from > handle.statement.to)
      const searchEnd = shadow ? shadow.to + 1 : masked.length
      const use = new RegExp(`(?<![\\w.])${handle.variable}\\b`, 'g')
      use.lastIndex = handle.statement.to + 1
      let first = use.exec(masked)
      // The name in a `let` that declares it again is not a use.
      while (first && /\blet\s+(?:mut\s+)?$/.test(masked.slice(0, first.index))) first = use.exec(masked)
      if (!first || first.index >= searchEnd) continue
      if (!/^\s*\.\s*await\b/.test(masked.slice(first.index + handle.variable.length))) continue
      if (braceDepthAt(first.index) !== 0) continue
      handles.push({ node: handle.node, start: handle.start, awaitAt: first.index })
    }
    handles.sort((a, b) => a.start - b.start)

    const groups: typeof handles[] = []
    let current: typeof handles = []
    for (const handle of handles) {
      if (current.length > 0 && (current.some((member) => member.awaitAt < handle.start) || controlBetween(nodes, current[current.length - 1].node, handle.node))) {
        groups.push(current)
        current = []
      }
      current.push(handle)
    }
    groups.push(current)

    for (const group of groups) {
      if (group.length < 2) continue
      const together: WorkflowNode = {
        id: nextId('all'),
        kind: 'promiseAll',
        label: 'started together',
        branches: group.map((member) => ({ name: member.node.label, dynamic: false, nodes: [member.node] })),
        noOperation: true,
        startedTogether: true,
        sourceLine: group[0].node.sourceLine,
      }
      offsetOf.set(together, group[0].start)
      nodes.splice(nodes.indexOf(group[0].node), 1, together)
      for (const member of group.slice(1)) nodes.splice(nodes.indexOf(member.node), 1)
    }
  }
}

/**
 * Branches of a `parallel` / `parallel_mixed` call. Each `Branch::new("name", body)`
 * in the call arguments, in the initializer of the variable passed to the call,
 * or each `set.add("name", body)` on a `BranchSet`, becomes a branch holding the
 * steps of its body.
 */
function extractRustBranches(
  body: string,
  primary: ChainSegment,
  lineAt: (offset: number) => number,
  source: string,
  contextNames: string[],
): WorkflowBranch[] {
  const branchPattern = (): RegExp => /\bBranch::new\s*\(/g
  let specs = collectBranchSpecs(body, primary.argsStart, primary.argsEnd, branchPattern(), lineAt, source)

  const variable = body.slice(primary.argsStart, primary.argsEnd).trim().match(/^&?\s*(?:mut\s+)?(\w+)$/)?.[1]
  if (specs.length === 0 && variable) {
    const sourceLineAt = (offset: number): number => lineOfOffset(source, offset)
    if (findBranchSetNames(source).includes(variable)) {
      const addPattern = new RegExp(`(?<![\\w.])${variable}\\s*\\.\\s*add\\s*\\(`, 'g')
      specs = collectBranchSpecs(source, 0, source.length, addPattern, sourceLineAt, source)
    } else {
      const binding = new RegExp(`\\blet\\s+(?:mut\\s+)?${variable}\\b[^=;]*=`).exec(source)
      if (binding) {
        const from = binding.index + binding[0].length
        const to = findStatementEnd(source, from)
        specs = collectBranchSpecs(source, from, to, branchPattern(), sourceLineAt, source)
      }
    }
  }

  return specs.map((spec) => buildBranch(spec, contextNames, source))
}

/** Offset of the `;` that ends the statement starting at `from`. */
function findStatementEnd(text: string, from: number): number {
  let depth = 0
  for (let i = from; i < text.length; i++) {
    const literal = literalEnd(text, i)
    if (literal > i) {
      i = literal - 1
      continue
    }
    const ch = text[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (depth === 0 && ch === ';') return i
  }
  return text.length
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class RustParser implements Parser {
  extensions = ['.rs']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    resolving.clear()

    const source = stripComments(readFileSync(filePath, 'utf-8'))
    const fileName = basename(filePath, '.rs')
    const name = options?.name ?? fileName

    const alias = findCrateAlias(source)
    const handler = extractHandlerBody(source, alias)
    if (!handler) {
      throw new Error(`No ${alias}::run() entry point found in ${filePath}`)
    }

    const contextNames = findContextParam(source)
    const workflowNodes = extractNodes(handler.body, contextNames, source, handler.offset)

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
      sourceLine: handler.offset + lineOfOffset(handler.body, lastStatementStart(handler.body)) - 1,
    }
    applyHandlerDefaults(workflowNodes, findHandlerDefaults(source, alias))
    const allNodes = [startNode, ...workflowNodes, endNode]
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    applyFlowPatches(allNodes, edges)

    return { name, nodes: allNodes, edges }
  }
}
