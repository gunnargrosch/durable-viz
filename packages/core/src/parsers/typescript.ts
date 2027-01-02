/**
 * TypeScript/JavaScript parser for durable function handlers.
 *
 * Uses ts-morph to find durable primitives and build a WorkflowGraph.
 * Follows function references: if the handler calls a helper function
 * that accepts a DurableContext and contains durable calls, those calls
 * are inlined at the call site in the graph.
 */

import {
  Project,
  SyntaxKind,
  type CallExpression,
  Node,
  type Block,
  type IfStatement,
  type BreakStatement,
  type ContinueStatement,
  type ConditionalExpression,
  type ForStatement,
  type ForOfStatement,
  type ForInStatement,
  type WhileStatement,
  type DoStatement,
  type SourceFile,
  type FunctionDeclaration,
  type ArrowFunction,
  type FunctionExpression,
  type MethodDeclaration,
  type TryStatement,
} from 'ts-morph'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph, TryCatch } from '../graph.js'
import { applyHandlerDefaults, catchCount, buildEdges, controlBetween, loopLabel, normalizeStepSemantics, keepFirstUse } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { detectTypeScriptOtel } from '../otel.js'

// ---------------------------------------------------------------------------
// ID generation (reset per parse call)
// ---------------------------------------------------------------------------

let nodeCounter = 0

function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}

function resetIds(): void {
  nodeCounter = 0
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

/** Extract a string label from a call argument. Handles string literals, template literals, property access, identifiers, and function calls. */
function getStringArg(call: CallExpression, index: number): string | undefined {
  const arg = call.getArguments()[index]
  if (!arg) return undefined
  const kind = arg.getKind()
  if (kind === SyntaxKind.StringLiteral) {
    return arg.getText().replace(/^['"]|['"]$/g, '')
  }
  if (arg.getKind() === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return arg.getText().replace(/^`|`$/g, '')
  }
  if (kind === SyntaxKind.TemplateExpression) {
    return arg.getText().replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '?')
  }
  if (kind === SyntaxKind.CallExpression) {
    const callee = arg.asKind(SyntaxKind.CallExpression)?.getExpression()
    if (callee) return callee.getText()
  }
  if (kind === SyntaxKind.PropertyAccessExpression || kind === SyntaxKind.Identifier) {
    return arg.getText()
  }
  return undefined
}

/** An inline function: the argument that follows an operation's optional name. */
function isInlineFunction(node: Node | undefined): boolean {
  if (!node) return false
  const target = unwrapExpression(node)
  return Node.isArrowFunction(target) || Node.isFunctionExpression(target)
}

/** Whether the type checker can tell the expression is a string. */
function isStringTyped(node: Node): boolean {
  const type = node.getType()
  return type.isString() || type.isStringLiteral()
}

/**
 * Whether the call is `invoke(name, functionId, input, config)` rather than the
 * unnamed `invoke(functionId, input, config)`. The second argument is the function
 * id when it is a string. It is the input when it is missing, an object or array
 * literal, or has a known object type. When the type is unknown (an import, `any`),
 * the named form is assumed.
 */
function invokeIsNamed(call: CallExpression): boolean {
  const [, second] = call.getArguments()
  if (!second) return false
  const target = unwrapExpression(second)
  if (Node.isStringLiteral(target) || Node.isNoSubstitutionTemplateLiteral(target) || Node.isTemplateExpression(target)) return true
  if (Node.isObjectLiteralExpression(target) || Node.isArrayLiteralExpression(target)) return false
  if (isStringTyped(second)) return true
  return !second.getType().isObject()
}

/**
 * The name an operation was given, or undefined when it has none.
 *
 * Every operation takes an optional leading name, so the first argument is a
 * name only when a later argument that is not a config object follows it:
 * `step(name, fn)` against `step(fn, config)`. A string literal is always a
 * name. `map` takes its items next: `map(name, items, fn)` against
 * `map(items, fn, config)`. `offset` skips leading arguments such as the
 * context in `withRetry(context, name, fn)`.
 */
function operationName(call: CallExpression, offset = 0, kind?: 'map' | 'wait' | 'callback'): string | undefined {
  const args = call.getArguments()
  const arg = args[offset]
  if (!arg) return undefined
  const unwrapped = unwrapExpression(arg)
  if (Node.isStringLiteral(unwrapped) || Node.isNoSubstitutionTemplateLiteral(unwrapped) || Node.isTemplateExpression(unwrapped)) {
    return getStringArg(call, offset)
  }
  if (isInlineFunction(arg) || Node.isObjectLiteralExpression(unwrapped) || Node.isArrayLiteralExpression(unwrapped)) return undefined
  if (isStringTyped(arg)) return getStringArg(call, offset)
  // A function held in a variable is the work, not a name.
  if (arg.getType().getCallSignatures().length > 0) return undefined
  const next = args[offset + 1]
  const configShaped = (node: Node | undefined) => !node || Node.isObjectLiteralExpression(unwrapExpression(node))
  if (kind === 'map') {
    // map(name, items, fn, config?): the items and the function follow the name.
    const third = args[offset + 2]
    return next && !isInlineFunction(next) && !configShaped(third) ? getStringArg(call, offset) : undefined
  }
  // createCallback(name?, config?): a lone argument is a name unless it is an object.
  if (kind === 'callback') return next || !arg.getType().isObject() ? getStringArg(call, offset) : undefined
  // wait(name, duration): the duration is an object, so any second argument follows a name.
  if (kind === 'wait') return next ? getStringArg(call, offset) : undefined
  return configShaped(next) ? undefined : getStringArg(call, offset)
}

/**
 * Check if a call expression targets <obj>.<method>() where obj
 * is any of the known context parameter names.
 */
function isDurableCall(node: Node, method: string, contextNames: Set<string>): boolean {
  if (node.getKind() !== SyntaxKind.CallExpression) return false
  const call = node as CallExpression
  const expr = call.getExpression()
  if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
    const text = expr.getText()
    for (const name of contextNames) {
      if (text === `${name}.${method}`) return true
    }
  }
  return false
}

/** Check if a call is withRetry(context, ...) — a top-level helper. */
function isWithRetryCall(node: Node, contextNames: Set<string>): boolean {
  if (node.getKind() !== SyntaxKind.CallExpression) return false
  const call = node as CallExpression
  const expr = call.getExpression()
  if (expr.getText() !== 'withRetry') return false
  const firstArg = call.getArguments()[0]
  if (!firstArg) return false
  return contextNames.has(firstArg.getText())
}

/**
 * Remove comments from source text while leaving string and template literals
 * alone, so regexes over call arguments are not confused by brackets, braces or
 * `name:` pairs that appear inside a comment.
 */
function stripComments(text: string): string {
  let result = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (char === '"' || char === "'" || char === '`') {
      let end = index + 1
      while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1
      result += text.slice(index, end + 1)
      index = end + 1
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index++
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end < 0 ? text.length : end + 2
      result += ' '
    } else {
      result += char
      index++
    }
  }
  return result
}

/** Source text of a node with comments removed. */
function codeText(node: Node): string {
  return stripComments(node.getText())
}

/** Extract retry strategy info from options argument. */
function getRetryStrategy(call: CallExpression): string | undefined {
  const args = call.getArguments()
  const lastArg = args[args.length - 1]
  if (!lastArg) return undefined
  const text = codeText(lastArg)
  const match = text.match(/retryStrategy\s*:\s*(\w+)/)
  return match?.[1]
}

/** Extract timeout info from options argument. */
function getTimeoutInfo(call: CallExpression): string | undefined {
  const args = call.getArguments()
  for (const arg of args) {
    const text = codeText(arg)
    const match = text.match(/timeout\s*:\s*\{([^}]+)\}/)
    if (match) return match[1].trim()
  }
  return undefined
}

/** Extract a property value from an object literal argument by property name. */
function getConfigProp(call: CallExpression, propName: string): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const match = codeText(lastArg).match(new RegExp(`${propName}\\s*:\\s*([^,\\n}]+)`))
  return match?.[1]?.trim().replace(/['"]/g, '')
}

/** Extract nesting type from a config object. Detects both `nestingType: NestingType.FLAT` and `isVirtual: true`. */
function getNestingType(call: CallExpression): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const text = codeText(lastArg)
  if (text.includes('NestingType.FLAT') || text.includes('nestingType\\s*:\\s*[\'"]FLAT[\'"]') || text.match(/nestingType\s*:\s*['"]FLAT['"]/)) return 'FLAT'
  if (text.match(/isVirtual\s*:\s*true/)) return 'FLAT'
  if (text.includes('virtualContext') && text.match(/virtualContext\s*:\s*true/)) return 'FLAT'
  // withRetry in SDK 3.x: attempts stay in the parent context unless wrapped in a child context.
  if (text.match(/wrapWithRunInChildContext\s*:\s*false/)) return 'FLAT'
  return undefined
}

/** Extract completion config from a config object. */
function getCompletionConfig(call: CallExpression): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const text = codeText(lastArg)
  const methodMatch = text.match(/CompletionConfig\.(\w+)\(/)
  if (methodMatch) return methodMatch[1].replace(/([A-Z])/g, ' $1').toLowerCase().trim()
  const propMatch = text.match(/completionConfig\s*:\s*\{([^}]*?)\}/)
  if (propMatch) {
    // SDK 3.x threshold form, for example { minSuccessful: 1 } becomes "min successful: 1".
    const fields = [...propMatch[1].matchAll(/(\w+)\s*:\s*([^,]+)/g)]
      .map(([, key, value]) => `${key.replace(/([A-Z])/g, ' $1').toLowerCase()}: ${value.trim()}`)
    return fields.length > 0 ? fields.join(', ') : propMatch[0].replace(/\s+/g, ' ')
  }
  return undefined
}

/** Extract maxConcurrency from a config object. */
function getMaxConcurrency(call: CallExpression): number | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const match = codeText(lastArg).match(/maxConcurrency\s*:\s*(\d+)/)
  return match ? Number(match[1]) : undefined
}

/** Get 1-based source line number for an AST node. */
function lineOf(node: Node): number {
  return node.getStartLineNumber()
}

/** Mark all descendant call expressions as consumed. */
function markDescendants(call: CallExpression, consumed: Set<number>): void {
  for (const desc of call.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    consumed.add(desc.getStart())
  }
}

/** Get child statements from a block or single statement. */
function getChildStatements(node: Node): Node[] {
  if (node.getKind() === SyntaxKind.Block) {
    return (node as Block).getStatements()
  }
  return [node]
}

// ---------------------------------------------------------------------------
// Loop helpers
// ---------------------------------------------------------------------------

type LoopStatement = ForStatement | ForOfStatement | ForInStatement | WhileStatement | DoStatement

const LOOP_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
])

/** Count iterations for `for (let i = 0; i < 3; i++)` style loops with literal bounds. */
function getForIterations(loop: ForStatement): number | undefined {
  const init = loop.getInitializer()?.getText().match(/^(?:let|var)\s+(\w+)\s*=\s*(\d+)$/)
  const condition = loop.getCondition()?.getText().match(/^(\w+)\s*(<=|<)\s*(\d+)$/)
  const increment = loop.getIncrementor()?.getText().match(/^(?:(\w+)\+\+|\+\+(\w+)|(\w+)\s*\+=\s*1)$/)
  if (!init || !condition || !increment) return undefined
  const variable = init[1]
  if (condition[1] !== variable || ![increment[1], increment[2], increment[3]].includes(variable)) return undefined
  const count = Number(condition[3]) - Number(init[2]) + (condition[2] === '<=' ? 1 : 0)
  return count > 0 ? count : undefined
}

/** Describe a loop statement: its header text, iteration count, and the expression evaluated once before it starts. */
function describeLoop(loop: LoopStatement): { header: string; iterations?: number; iterable?: Node } {
  switch (loop.getKind()) {
    case SyntaxKind.ForStatement: {
      const forLoop = loop as ForStatement
      const header = [forLoop.getInitializer()?.getText(), forLoop.getCondition()?.getText(), forLoop.getIncrementor()?.getText()]
        .map((part) => part ?? '')
        .join('; ')
      return { header, iterations: getForIterations(forLoop) }
    }
    case SyntaxKind.ForOfStatement: {
      const forOf = loop as ForOfStatement
      const iterable = forOf.getExpression()
      const array = iterable.asKind(SyntaxKind.ArrayLiteralExpression)
      return {
        header: `${forOf.isAwaited() ? 'await ' : ''}${forOf.getInitializer().getText()} of ${iterable.getText()}`,
        iterations: array ? array.getElements().length || undefined : undefined,
        iterable,
      }
    }
    case SyntaxKind.ForInStatement: {
      const forIn = loop as ForInStatement
      return { header: `${forIn.getInitializer().getText()} in ${forIn.getExpression().getText()}`, iterable: forIn.getExpression() }
    }
    case SyntaxKind.WhileStatement:
      return { header: (loop as WhileStatement).getExpression().getText() }
    default:
      return { header: (loop as DoStatement).getExpression().getText() }
  }
}

// ---------------------------------------------------------------------------
// Function-reference resolution
// ---------------------------------------------------------------------------

type FunctionLike = FunctionDeclaration | ArrowFunction | FunctionExpression

/**
 * Build a map of function name → function body for all functions in the
 * source file that accept a DurableContext parameter.
 *
 * This enables following calls like `closeTicket(context, ...)` where
 * `closeTicket` is defined in the same file and uses context.parallel() etc.
 */
function buildDurableFunctionMap(sourceFile: SourceFile): Map<string, { body: Block; contextParam: string }> {
  const map = new Map<string, { body: Block; contextParam: string }>()

  // Named function declarations
  for (const fn of sourceFile.getFunctions()) {
    const entry = extractDurableFunction(fn)
    if (entry) {
      const name = fn.getName()
      if (name) map.set(name, entry)
    }
  }

  // Variable declarations: const foo = async (...) => { ... }
  for (const varDecl of sourceFile.getVariableDeclarations()) {
    const init = varDecl.getInitializer()
    if (!init) continue
    const fn = init.getKind() === SyntaxKind.ArrowFunction
      ? init as ArrowFunction
      : init.getKind() === SyntaxKind.FunctionExpression
        ? init as FunctionExpression
        : undefined
    if (!fn) continue
    const entry = extractDurableFunction(fn)
    if (entry) map.set(varDecl.getName(), entry)
  }

  return map
}

/** Check if a function-like node has a DurableContext parameter and a body. */
function extractDurableFunction(fn: FunctionLike): { body: Block; contextParam: string } | undefined {
  const params = fn.getParameters()
  for (const param of params) {
    const typeText = param.getTypeNode()?.getText() ?? ''
    if (typeText.includes('DurableContext')) {
      const body = fn.getBody()
      if (body && body.getKind() === SyntaxKind.Block) {
        return { body: body as Block, contextParam: param.getName() }
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// MicroVM extension detection
// ---------------------------------------------------------------------------

/** The extension families that run a job elsewhere. Each has a one-job call and a session call. */
type ComputeFamily = 'microvm' | 'agentcore'

/** Subtype and default step name of the `decider` and `llm` extension operations. */
const AI_OPERATIONS: Record<string, { subType: string; defaultName: string; factory: 'decider' | 'llm' }> = {
  check: { subType: 'DeciderCheck', defaultName: 'decider.check', factory: 'decider' },
  classify: { subType: 'DeciderClassify', defaultName: 'decider.classify', factory: 'decider' },
  label: { subType: 'DeciderLabel', defaultName: 'decider.label', factory: 'decider' },
  score: { subType: 'DeciderScore', defaultName: 'decider.score', factory: 'decider' },
  ask: { subType: 'LlmAsk', defaultName: 'llm.ask', factory: 'llm' },
}

interface MicrovmInfo {
  microvmNames: Set<string>
  sessionNames: Set<string>
  agentcoreNames: Set<string>
  agentcoreSessionNames: Set<string>
  /** Variables holding a `decider()` or `llm()` object, mapped to the factory. */
  aiHandles: Map<string, 'decider' | 'llm'>
  handlers: Map<string, FunctionLike>
}

/** Collect the local names for imported MicroVM operations and named handlers. */
function collectMicrovmInfo(sourceFile: SourceFile): MicrovmInfo {
  const microvmNames = new Set<string>()
  const sessionNames = new Set<string>()
  const agentcoreNames = new Set<string>()
  const agentcoreSessionNames = new Set<string>()
  const aiFactories = new Map<string, 'decider' | 'llm'>()

  for (const imp of sourceFile.getImportDeclarations()) {
    const specifier = imp.getModuleSpecifierValue()
    const isMicrovm = /\/compute\/microvm$/.test(specifier)
    const isAgentcore = /\/compute\/agentcore$/.test(specifier)
    const isAi = /-extensions\/ai$/.test(specifier)
    if (!isMicrovm && !isAgentcore && !isAi) continue
    // import { agentcore as run } from '...'  and  import * as ac from '...' (used as ac.agentcore)
    const members: [string, string][] = imp.getNamedImports().map((named) => [named.getName(), named.getAliasNode()?.getText() ?? named.getName()])
    const namespace = imp.getNamespaceImport()?.getText()
    if (namespace) {
      for (const name of ['microvm', 'microvmSession', 'agentcore', 'agentcoreSession', 'decider', 'llm']) {
        members.push([name, `${namespace}.${name}`])
      }
    }
    for (const [original, local] of members) {
      if (isMicrovm && original === 'microvm') microvmNames.add(local)
      if (isMicrovm && original === 'microvmSession') sessionNames.add(local)
      if (isAgentcore && original === 'agentcore') agentcoreNames.add(local)
      if (isAgentcore && original === 'agentcoreSession') agentcoreSessionNames.add(local)
      if (isAi && (original === 'decider' || original === 'llm')) aiFactories.set(local, original)
    }
  }

  // const decide = decider(...) and const model = llm(...)
  const aiHandles = new Map<string, 'decider' | 'llm'>()
  for (const varDecl of sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = varDecl.getInitializer()
    if (init?.getKind() !== SyntaxKind.CallExpression) continue
    const callee = (init as CallExpression).getExpression()
    const factory = aiFactories.get(callee.getText())
    if (factory) aiHandles.set(varDecl.getName(), factory)
  }

  const handlers = new Map<string, FunctionLike>()
  for (const fn of sourceFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    const name = fn.getName()
    if (name) handlers.set(name, fn)
  }
  for (const varDecl of sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = varDecl.getInitializer()
    if (!init) continue
    if (init.getKind() === SyntaxKind.ArrowFunction) {
      handlers.set(varDecl.getName(), init as ArrowFunction)
    } else if (init.getKind() === SyntaxKind.FunctionExpression) {
      handlers.set(varDecl.getName(), init as FunctionExpression)
    }
  }

  return { microvmNames, sessionNames, agentcoreNames, agentcoreSessionNames, aiHandles, handlers }
}

/** Check for a call to one of the imported MicroVM functions. */
function isMicrovmFunctionCall(call: CallExpression, names: Set<string>): boolean {
  const expr = call.getExpression()
  return (expr.getKind() === SyntaxKind.Identifier || expr.getKind() === SyntaxKind.PropertyAccessExpression) && names.has(expr.getText())
}

/** Check for a `vm.invoke(...)` call on a MicroVM session handle. */
function microvmJobFamily(call: CallExpression, handles: Map<string, ComputeFamily>): ComputeFamily | undefined {
  const expr = call.getExpression()
  if (expr.getKind() !== SyntaxKind.PropertyAccessExpression) return undefined
  const text = expr.getText()
  const dot = text.lastIndexOf('.')
  if (dot < 0 || text.slice(dot + 1) !== 'invoke') return undefined
  return handles.get(text.slice(0, dot))
}

/** Check for `decide.check(context, ...)` or `model.ask(context, ...)` on a `decider()` or `llm()` object. */
function aiOperationOf(
  call: CallExpression,
  microvm: MicrovmInfo,
  contextNames: Set<string>,
): { subType: string; defaultName: string } | undefined {
  const expr = call.getExpression()
  if (expr.getKind() !== SyntaxKind.PropertyAccessExpression) return undefined
  const text = expr.getText()
  const dot = text.lastIndexOf('.')
  if (dot < 0) return undefined
  const operation = AI_OPERATIONS[text.slice(dot + 1)]
  if (!operation || microvm.aiHandles.get(text.slice(0, dot)) !== operation.factory) return undefined
  const first = call.getArguments()[0]
  return first && contextNames.has(first.getText()) ? operation : undefined
}

/** Which extension family a call belongs to, and whether it is the session call. */
function computeCall(call: CallExpression, microvm: MicrovmInfo): { family: ComputeFamily; session: boolean } | undefined {
  if (isMicrovmFunctionCall(call, microvm.microvmNames)) return { family: 'microvm', session: false }
  if (isMicrovmFunctionCall(call, microvm.sessionNames)) return { family: 'microvm', session: true }
  if (isMicrovmFunctionCall(call, microvm.agentcoreNames)) return { family: 'agentcore', session: false }
  if (isMicrovmFunctionCall(call, microvm.agentcoreSessionNames)) return { family: 'agentcore', session: true }
  return undefined
}

/** The `name` option of an AI operation: the last argument, `{ name: "x" }`. */
function aiStepName(call: CallExpression): string | undefined {
  const last = call.getArguments()[call.getArguments().length - 1]
  if (!last || last.getKind() !== SyntaxKind.ObjectLiteralExpression) return undefined
  return getConfigProp(call, 'name')
}

/** Resolve a MicroVM session handler argument to a function-like node. */
function resolveMicrovmHandler(call: CallExpression, microvm: MicrovmInfo): FunctionLike | undefined {
  const args = call.getArguments()
  const arg = args[args.length - 1]
  if (!arg) return undefined
  if (arg.getKind() === SyntaxKind.ArrowFunction || arg.getKind() === SyntaxKind.FunctionExpression) {
    return arg as FunctionLike
  }
  if (arg.getKind() === SyntaxKind.Identifier) {
    return microvm.handlers.get(arg.getText())
  }
  return undefined
}

/** Extract the user-written operations inside a MicroVM session handler. */
function extractMicrovmHandlerNodes(
  handler: FunctionLike,
  family: ComputeFamily,
  durableFunctions: Map<string, { body: Block; contextParam: string }>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
): WorkflowNode[] {
  const body = handler.getBody()
  if (!body || body.getKind() !== SyntaxKind.Block) return []

  const params = handler.getParameters()
  const vmParam = params[0]?.getName()
  const contextParam = params[1]?.getName()
  const contextNames = new Set<string>()
  const handles = new Map<string, ComputeFamily>()
  if (contextParam) contextNames.add(contextParam)
  if (vmParam) handles.set(vmParam, family)

  return extractFromBlock(
    (body as Block).getStatements(),
    contextNames,
    durableFunctions,
    new Set(),
    sourceFile,
    microvm,
    handles,
  )
}

// ---------------------------------------------------------------------------
// Registry resolution for dynamic parallel branches
// ---------------------------------------------------------------------------

/**
 * Try to resolve the keys of a registry object used inside a .map() callback.
 *
 * Looks for patterns like `REGISTRY[item.prop]` where REGISTRY is a
 * module-scope object literal, and returns its keys.
 */
function resolveRegistryKeys(mapArg: Node, sourceFile: SourceFile): { key: string; line: number }[] {
  // Find element access expressions like REGISTRY[spec.name]
  const elementAccesses = mapArg.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)

  for (const access of elementAccesses) {
    const objName = access.getExpression().getText()
    // Skip if it's a complex expression (only want simple identifiers like SPECIALISTS)
    if (objName.includes('.') || objName.includes('(')) continue

    // Try to find a module-scope variable declaration with this name
    const varDecl = sourceFile.getVariableDeclaration(objName)
    if (!varDecl) continue

    const init = varDecl.getInitializer()
    if (!init) continue

    // Check if it's an object literal
    if (init.getKind() === SyntaxKind.ObjectLiteralExpression) {
      const objLiteral = init.asKind(SyntaxKind.ObjectLiteralExpression)
      if (!objLiteral) continue

      const keys: { key: string; line: number }[] = []
      for (const prop of objLiteral.getProperties()) {
        if (prop.getKind() === SyntaxKind.PropertyAssignment) {
          const propName = prop.asKind(SyntaxKind.PropertyAssignment)?.getName()
          if (propName) keys.push({ key: propName.replace(/^['"]|['"]$/g, ''), line: lineOf(prop) })
        }
      }
      if (keys.length > 0) return keys
    }
  }

  return []
}

/** Parse operations inside a child-context or with-retry function body. */
function extractNestedFunctionNodes(
  call: CallExpression,
  durableFunctions: Map<string, { body: Block; contextParam: string }>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Map<string, ComputeFamily>,
): WorkflowNode[] {
  const fnArg = [...call.getArguments()].reverse().find((arg) =>
    arg.getKind() === SyntaxKind.ArrowFunction || arg.getKind() === SyntaxKind.FunctionExpression
  )
  if (!fnArg) return []

  const fn = fnArg as ArrowFunction | FunctionExpression
  const body = fn.getBody()
  if (!body) return []
  // An expression body (`async (ctx) => ctx.step(...)`) is one statement.
  const statements = body.getKind() === SyntaxKind.Block ? (body as Block).getStatements() : [body]

  const childContextNames = new Set<string>()
  const params = fn.getParameters()
  for (const param of params) {
    const typeText = param.getTypeNode()?.getText() ?? ''
    if (typeText.includes('DurableContext')) childContextNames.add(param.getName())
  }
  if (childContextNames.size === 0 && params.length > 0) {
    childContextNames.add(params[0].getName())
  }
  if (childContextNames.size === 0) return []

  return extractFromBlock(
    statements,
    childContextNames,
    durableFunctions,
    new Set(),
    sourceFile,
    microvm,
    microvmHandles,
  )
}

// ---------------------------------------------------------------------------
// Parallel branch extraction
// ---------------------------------------------------------------------------

/** A function that can hold the durable calls of one branch. */
type BranchFunction = FunctionLike | MethodDeclaration

/** Skip parentheses and `as` casts around an expression. */
function unwrapExpression(node: Node): Node {
  let current = node
  while (
    Node.isParenthesizedExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isNonNullExpression(current) ||
    Node.isAwaitExpression(current)
  ) {
    current = current.getExpression()
  }
  return current
}

/** The expression a function returns: an expression body, or its last top-level return. */
function returnedExpression(fn: BranchFunction): Node | undefined {
  const body = fn.getBody()
  if (!body) return undefined
  if (!Node.isBlock(body)) return body
  const lastReturn = body.getStatements().filter(Node.isReturnStatement).pop()
  return lastReturn?.getExpression()
}

/** Line of the `function` keyword or the `const name =` that defines a function. */
function definitionLine(fn: BranchFunction): number {
  const declaration = fn.getParent()
  return declaration && Node.isVariableDeclaration(declaration) ? lineOf(declaration) : lineOf(fn)
}

/**
 * Resolve an expression to the function that holds a branch's durable calls.
 * Accepts an inline function, a name defined in the file, or a factory call
 * such as `makeBranch(config)` whose body returns a function.
 */
function resolveBranchFunction(
  node: Node,
  microvm: MicrovmInfo,
  depth = 0,
): { fn: BranchFunction; name?: string } | undefined {
  if (depth > 3) return undefined
  const target = unwrapExpression(node)
  if (Node.isArrowFunction(target) || Node.isFunctionExpression(target) || Node.isMethodDeclaration(target)) {
    return { fn: target }
  }
  if (Node.isIdentifier(target)) {
    const fn = microvm.handlers.get(target.getText())
    return fn ? { fn, name: target.getText() } : undefined
  }
  if (Node.isCallExpression(target) && Node.isIdentifier(target.getExpression())) {
    const factoryName = target.getExpression().getText()
    const factory = microvm.handlers.get(factoryName)
    const returned = factory ? returnedExpression(factory) : undefined
    if (!factory || !returned) return undefined
    const resolved = resolveBranchFunction(returned, microvm, depth + 1)
    return resolved ? { fn: resolved.fn, name: resolved.name ?? factoryName } : undefined
  }
  return undefined
}

/** Context names inside a branch function: the outer ones plus its own context parameter. */
function branchContextNames(fn: BranchFunction, outerContextNames: Set<string>): Set<string> {
  const names = new Set(outerContextNames)
  const params = fn.getParameters()
  let typed = false
  for (const param of params) {
    if ((param.getTypeNode()?.getText() ?? '').includes('DurableContext')) {
      names.add(param.getName())
      typed = true
    }
  }
  if (!typed && params.length > 0) names.add(params[0].getName())
  return names
}

/** Value of a string literal node, or undefined for anything else. */
function literalValue(node: Node | undefined): string | undefined {
  if (!node) return undefined
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralText()
  return undefined
}

/** Shared state for resolving branches. */
interface BranchScope {
  contextNames: Set<string>
  durableFunctions: Map<string, { body: Block; contextParam: string }>
  visited: Set<string>
  sourceFile: SourceFile
  microvm: MicrovmInfo
  microvmHandles: Map<string, ComputeFamily>
}

/** Nodes for the durable calls inside a branch function body. */
function extractBranchFunctionNodes(fn: BranchFunction, scope: BranchScope): WorkflowNode[] {
  const guard = `branch:${fn.getStart()}`
  if (scope.visited.has(guard)) return []
  const body = fn.getBody()
  if (!body) return []
  scope.visited.add(guard)
  const statements = Node.isBlock(body) ? body.getStatements() : [body]
  const nodes = extractFromBlock(
    statements,
    branchContextNames(fn, scope.contextNames),
    scope.durableFunctions,
    scope.visited,
    scope.sourceFile,
    scope.microvm,
    scope.microvmHandles,
  )
  scope.visited.delete(guard)
  return nodes
}

/** Build one branch from an array element: a branch object, a function, or a reference to one. */
function buildStaticBranch(element: Node, scope: BranchScope, dynamic: boolean): WorkflowBranch {
  let explicitName: string | undefined
  let funcNode: Node = element

  if (Node.isObjectLiteralExpression(element)) {
    funcNode = element
    for (const prop of element.getProperties()) {
      if (Node.isPropertyAssignment(prop)) {
        const propName = prop.getName().replace(/^['"]|['"]$/g, '')
        if (propName === 'name') explicitName = literalValue(prop.getInitializer())
        if ((propName === 'func' || propName === 'fn') && prop.getInitializer()) funcNode = prop.getInitializer() as Node
      } else if (Node.isShorthandPropertyAssignment(prop) && (prop.getName() === 'func' || prop.getName() === 'fn')) {
        funcNode = prop.getNameNode()
      } else if (Node.isMethodDeclaration(prop) && (prop.getName() === 'func' || prop.getName() === 'fn')) {
        funcNode = prop
      }
    }
  }

  const resolved = funcNode === element && Node.isObjectLiteralExpression(element)
    ? undefined
    : resolveBranchFunction(funcNode, scope.microvm)
  let branchName = explicitName ?? resolved?.name ?? 'branch'

  let nodes: WorkflowNode[]
  if (resolved) {
    nodes = extractBranchFunctionNodes(resolved.fn, scope)
  } else {
    // An unrecognised shape: read whatever durable calls the element contains.
    nodes = extractFromBlock(
      [element],
      scope.contextNames,
      scope.durableFunctions,
      scope.visited,
      scope.sourceFile,
      scope.microvm,
      scope.microvmHandles,
    )
  }

  // An unnamed branch takes the name of the operation it runs.
  if (!explicitName && !resolved?.name && nodes.length > 0 && nodes[0].label) branchName = nodes[0].label

  if (nodes.length === 0) {
    nodes = [{
      id: nextId('branch'),
      kind: 'step',
      label: resolved?.name ?? branchName,
      sourceLine: resolved ? definitionLine(resolved.fn) : lineOf(element),
    }]
  }
  return { name: branchName, dynamic, nodes }
}

/** The branch list an identifier refers to, e.g. `const branches = [...]`. */
function resolveArrayLiteral(node: Node, sourceFile: SourceFile): Node | undefined {
  if (Node.isArrayLiteralExpression(node)) return node
  if (Node.isIdentifier(node)) {
    const initializer = sourceFile.getVariableDeclaration(node.getText())?.getInitializer()
    if (initializer && Node.isArrayLiteralExpression(unwrapExpression(initializer))) return unwrapExpression(initializer)
  }
  return node.getFirstDescendantByKind(SyntaxKind.ArrayLiteralExpression)
}

/**
 * Whether an expression builds its branch list by calling `.map(...)`, such as
 * `items.map((item) => ...)`. An array literal of functions does not count when
 * a `.map(` call appears somewhere inside one of the branches.
 */
function buildsBranchesWithMap(node: Node): boolean {
  let current = unwrapExpression(node)
  while (Node.isCallExpression(current)) {
    const callee = current.getExpression()
    if (!Node.isPropertyAccessExpression(callee)) return false
    if (callee.getName() === 'map') return true
    current = unwrapExpression(callee.getExpression())
  }
  return false
}

function extractParallelBranches(
  call: CallExpression,
  kind: 'parallel' | 'map',
  contextNames: Set<string>,
  durableFunctions: Map<string, { body: Block; contextParam: string }>,
  visited: Set<string>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Map<string, ComputeFamily>,
): WorkflowBranch[] {
  const branches: WorkflowBranch[] = []
  const scope: BranchScope = { contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles }
  const args = call.getArguments()
  // `parallel(name, branches)` or the unnamed `parallel(branches)`.
  const secondArg = args[0] && literalValue(args[0]) === undefined && args.length > 0 &&
    (Node.isArrayLiteralExpression(unwrapExpression(args[0])) || buildsBranchesWithMap(args[0]))
    ? args[0]
    : args[1]

  // Pattern: items.map(...) building the branch list: dynamic branches
  if (kind === 'parallel' && secondArg && buildsBranchesWithMap(secondArg)) {
    const invokeCalls = secondArg.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((c) => {
        const expr = c.getExpression().getText()
        return expr.endsWith('.invoke')
      })

    if (invokeCalls.length > 0) {
      // Try to resolve the registry object that the .map() iterates over.
      // Pattern: REGISTRY[item.key] inside the .map() callback, where
      // REGISTRY is a module-scope object with known keys.
      const registryKeys = resolveRegistryKeys(secondArg, sourceFile)

      if (registryKeys.length > 0) {
        // We know all possible branches: enumerate them
        for (const { key, line } of registryKeys) {
          branches.push({
            name: key,
            dynamic: true,
            nodes: [{
              id: nextId('invoke'),
              kind: 'invoke',
              label: key,
              sourceLine: line,
            }],
          })
        }
      } else {
        // Fallback: single representative branch
        const seen = new Set<string>()
        for (const invokeCall of invokeCalls) {
          const named = invokeIsNamed(invokeCall)
          const stepName = named ? getStringArg(invokeCall, 0) : undefined
          const refIndex = named ? 1 : 0
          const functionRef = getStringArg(invokeCall, refIndex) ?? invokeCall.getArguments()[refIndex]?.getText()
          const key = `${stepName}:${functionRef}`
          if (seen.has(key)) continue
          seen.add(key)
          branches.push({
            name: stepName ?? 'specialist',
            dynamic: true,
            nodes: [{
              id: nextId('invoke'),
              kind: 'invoke',
              label: stepName ?? 'invoke',
              target: functionRef,
              sourceLine: lineOf(invokeCall),
            }],
          })
        }
      }
    }

    const stepCalls = secondArg.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((c) => {
        const expr = c.getExpression().getText()
        return expr.endsWith('.step')
      })

    if (stepCalls.length > 0 && invokeCalls.length === 0) {
      for (const stepCall of stepCalls) {
        const stepName = operationName(stepCall)
        branches.push({
          name: stepName ?? 'step',
          dynamic: true,
          nodes: [{
            id: nextId('step'),
            kind: 'step',
            label: stepName ?? 'step',
            sourceLine: lineOf(stepCall),
          }],
        })
      }
    }

    if (branches.length > 0) return branches
  }

  // Pattern: static array of branches (objects, functions, or names of functions)
  const arrayLiteral = kind === 'parallel' && secondArg
    ? resolveArrayLiteral(secondArg, sourceFile)?.asKind(SyntaxKind.ArrayLiteralExpression)
    : undefined
  if (arrayLiteral) {
    for (const element of arrayLiteral.getElements()) {
      branches.push(buildStaticBranch(element, scope, false))
    }
  }

  if (branches.length === 0) {
    // A map callback often carries the work directly, including a `microvm`
    // call. It may be written inline, named, or returned by a factory. Parse it
    // as one dynamic branch when no other branch shape matched.
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      if (index === 0 && literalValue(arg) !== undefined) continue
      const resolved = resolveBranchFunction(arg, microvm)
      if (!resolved) continue
      const nodes = extractBranchFunctionNodes(resolved.fn, scope)
      const inline = resolved.name === undefined
      if (nodes.length > 0) {
        branches.push({
          name: nodes.find((n) => n.kind === 'microvm')?.label ?? resolved.name ?? 'each item',
          dynamic: true,
          nodes,
        })
      } else if (!inline) {
        branches.push({
          name: resolved.name as string,
          dynamic: true,
          nodes: [{
            id: nextId('branch'),
            kind: 'step',
            label: resolved.name as string,
            sourceLine: definitionLine(resolved.fn),
          }],
        })
      }
      break
    }
  }

  return branches
}

// ---------------------------------------------------------------------------
// Core extraction logic
// ---------------------------------------------------------------------------

/** One clause of an if / else if / else chain or a catch block. */
interface Clause {
  kind: 'if' | 'elseif' | 'else' | 'catch'
  condition?: string
  nodes: WorkflowNode[]
  /** Whether the clause body ends by returning or throwing. */
  returns: boolean
  /** Source line of the clause header. */
  line: number
}

/** Closures whose durable calls are drawn where the catch block calls them, not where they are defined. */
let deferredClosures: Set<Node> | undefined
/** Closure name (property or variable) to function, for the catch block being read. */
let calledClosures: Map<string, FunctionLike> | undefined

/** The name a call goes by: `run()` gives "run", `comp.fn()` gives "fn". */
function calleeName(call: CallExpression): string | undefined {
  const expr = call.getExpression()
  if (Node.isIdentifier(expr)) return expr.getText()
  if (Node.isPropertyAccessExpression(expr)) return expr.getName()
  return undefined
}

/**
 * Functions defined in the try block as an object property or a variable
 * (`{ fn: async () => ... }`, `const undo = () => ...`) that the catch block calls by name.
 */
function findDeferredClosures(tryBlock: Block, catchBlock: Block): Map<string, FunctionLike> {
  const called = new Set(catchBlock.getDescendantsOfKind(SyntaxKind.CallExpression).map(calleeName).filter((n): n is string => !!n))
  const found = new Map<string, FunctionLike>()
  if (called.size === 0) return found
  const consider = (name: string | undefined, init: Node | undefined) => {
    if (!name || !init || !called.has(name) || found.has(name)) return
    const fn = unwrapExpression(init)
    if (Node.isArrowFunction(fn) || Node.isFunctionExpression(fn)) found.set(name, fn)
  }
  for (const prop of tryBlock.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) consider(prop.getName(), prop.getInitializer())
  for (const decl of tryBlock.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) consider(decl.getName(), decl.getInitializer())
  return found
}

/** Whether a call sits inside a closure that runs later, somewhere else. */
function insideDeferredClosure(call: CallExpression): boolean {
  if (!deferredClosures) return false
  return call.getAncestors().some((ancestor) => deferredClosures!.has(ancestor))
}

/**
 * Conditional expressions in a statement that sit in the statement's own flow (not inside
 * a function or another call's arguments) and hold a durable-looking call on either side.
 */
function ternariesWithOperations(stmt: Node): ConditionalExpression[] {
  const found: ConditionalExpression[] = []
  for (const ternary of stmt.getDescendantsOfKind(SyntaxKind.ConditionalExpression)) {
    const ancestors = ternary.getAncestors()
    const limit = ancestors.indexOf(stmt)
    const between = limit < 0 ? ancestors : ancestors.slice(0, limit)
    if (between.some((a) => Node.isCallExpression(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isConditionalExpression(a))) continue
    const sides = [ternary.getWhenTrue(), ternary.getWhenFalse()]
    const hasCall = (n: Node) => Node.isCallExpression(n) || n.getDescendantsOfKind(SyntaxKind.CallExpression).length > 0
    if (sides.some(hasCall)) found.push(ternary)
  }
  return found
}

/**
 * `continue` or `break` that jumps a loop: unlabeled, and for `break` not inside a `switch`
 * that sits within the loop (that break leaves the switch).
 */
function loopJumpOf(statement: Node | undefined): 'continue' | 'break' | undefined {
  if (!statement) return undefined
  const kind = statement.getKind()
  if (kind === SyntaxKind.ContinueStatement) {
    return (statement as ContinueStatement).getLabel() ? undefined : 'continue'
  }
  if (kind !== SyntaxKind.BreakStatement || (statement as BreakStatement).getLabel()) return undefined
  for (let parent = statement.getParent(); parent; parent = parent.getParent()) {
    if (LOOP_KINDS.has(parent.getKind())) return 'break'
    if (parent.getKind() === SyntaxKind.SwitchStatement) return undefined
    if (Node.isFunctionLikeDeclaration(parent) || Node.isArrowFunction(parent)) return undefined
  }
  return undefined
}

/** Whether a block or single statement ends with return or throw. */
function endsRun(body: Node): boolean {
  const statements = getChildStatements(body)
  const last = statements[statements.length - 1]
  return last?.getKind() === SyntaxKind.ReturnStatement || last?.getKind() === SyntaxKind.ThrowStatement
}

/** The last statement of a block or single statement. */
function lastStatement(body: Node): Node | undefined {
  const statements = getChildStatements(body)
  return statements[statements.length - 1]
}

/**
 * Mark the last node of a try block or catch clause that ends the run (or jumps a loop), the way a
 * then-branch that returns is marked. A last node inside a condition's branch, a loop body or a
 * nested try is left alone: the run does not end there for every path.
 */
function markEnd(nodes: WorkflowNode[], jump?: 'continue' | 'break'): void {
  const spanOf = (node: WorkflowNode): number => {
    if (node.kind === 'condition' && !node.thenExits) return (node.thenCount ?? 1) + (node.thenSkip ?? 0)
    if (node.kind === 'loop') return node.bodyCount ?? 0
    if (node.kind === 'try') return (node.bodyCount ?? 1) + catchCount(node)
    return 0
  }
  // The last top-level unit: a node and the nodes its branch, loop body or try holds.
  let start = 0
  for (let i = 0; i < nodes.length; i += 1 + spanOf(nodes[i])) start = i
  const unit = nodes[start]
  if (unit.kind === 'condition') {
    // A guard at the end: carrying on past it ends the run too. An if with work at the end is left
    // alone: marking its branch as returning would make the block's own jump land on a terminal.
    if (unit.thenExits && !jump) unit.elseReturns = true
    return
  }
  if (start !== nodes.length - 1) return
  unit.exits = true
  if (jump) unit.loopJump = jump
}

/** Condition text for a label: comments removed, whitespace collapsed. */
function conditionLabel(expression: Node): string {
  return codeText(expression).replace(/\s+/g, ' ').trim()
}

/** Read an if / else if / else chain starting at `first`, extracting each body. */
function readIfChain(first: IfStatement, extractClause: (body: Node) => { nodes: WorkflowNode[] }): Clause[] {
  const chain: Clause[] = []
  let current: IfStatement | undefined = first
  while (current) {
    const thenStatement = current.getThenStatement()
    chain.push({
      kind: current === first ? 'if' : 'elseif',
      condition: conditionLabel(current.getExpression()),
      nodes: extractClause(thenStatement).nodes,
      returns: endsRun(thenStatement),
      line: lineOf(current),
    })
    const elseStatement: Node | undefined = current.getElseStatement()
    if (!elseStatement) break
    if (Node.isIfStatement(elseStatement)) {
      current = elseStatement
      continue
    }
    chain.push({
      kind: 'else',
      nodes: extractClause(elseStatement).nodes,
      returns: endsRun(elseStatement),
      line: lineOf(elseStatement),
    })
    break
  }
  return chain
}

/**
 * Turn a clause chain into flat nodes. A condition node is followed by its
 * body. A body that does not return skips the later clauses via `thenSkip`, so
 * it rejoins the flow after the last one. An `else` body is plain nodes after
 * the last condition's body, reached by that condition's "no" edge. When no
 * earlier clause has durable calls, the `else` gets its own `not (...)` condition.
 */
function emitClauseChain(chain: Clause[]): WorkflowNode[] {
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
    if (clause.kind === 'else' && hasCondition) {
      segments.push({ nodes: clause.nodes, returns: clause.returns })
      continue
    }
    const label = clause.kind === 'else'
      ? `not (${guarded.map((c) => c.condition).join(' or ')})`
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

const COMBINATORS: Record<string, { kind: 'promiseAll' | 'promiseAny' | 'promiseRace' | 'promiseAllSettled'; prefix: string }> = {
  all: { kind: 'promiseAll', prefix: 'pall' },
  any: { kind: 'promiseAny', prefix: 'pany' },
  race: { kind: 'promiseRace', prefix: 'prace' },
  allSettled: { kind: 'promiseAllSettled', prefix: 'psettled' },
}

/** The combinator method of a call: `<context>.promise.<m>()` (durable) or `Promise.<m>()` (plain). */
function combinatorOf(call: CallExpression, contextNames: Set<string>): { method: string; plain: boolean } | undefined {
  const callee = call.getExpression()
  if (!Node.isPropertyAccessExpression(callee)) return undefined
  const method = callee.getName()
  if (!(method in COMBINATORS)) return undefined
  const text = callee.getExpression().getText()
  if (text === 'Promise') return { method, plain: true }
  for (const name of contextNames) {
    if (text === `${name}.promise`) return { method, plain: false }
  }
  return undefined
}

/** True for `xs.map(fn)` that is not a durable `context.map`. */
function isPlainMapCall(node: Node, contextNames: Set<string>): boolean {
  if (!Node.isCallExpression(node)) return false
  const callee = node.getExpression()
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'map') return false
  if (isDurableCall(node, 'map', contextNames)) return false
  const first = node.getArguments()[0]
  return !!first && (Node.isArrowFunction(first) || Node.isFunctionExpression(first))
}

/** The array literal an identifier was declared with, in the same file. */
function declaredArrayLiteral(node: Node): Node | undefined {
  if (!Node.isIdentifier(node)) return undefined
  const declaration = node.getSymbol()?.getValueDeclaration()
  if (!declaration || !Node.isVariableDeclaration(declaration)) return undefined
  const initializer = declaration.getInitializer()
  if (!initializer) return undefined
  const unwrapped = unwrapExpression(initializer)
  return Node.isArrayLiteralExpression(unwrapped) ? unwrapped : undefined
}

/** A started operation held in a variable, with the node list it sits in. */
interface StartedEntry {
  node: WorkflowNode
  owner: WorkflowNode[]
  dynamic: boolean
}

/** A `const x = context.op(...)` statement of one block: where it sits and the node it made. */
interface StartedStatement {
  name: string
  node: WorkflowNode
  index: number
}

/** Variables of one block: null marks a declaration that is not a started operation. */
type StartedScope = Map<string, StartedEntry | null>

/**
 * Walk statements and extract durable primitives in order.
 *
 * @param statements - AST statements to scan
 * @param contextNames - parameter names that refer to the DurableContext
 * @param durableFunctions - map of helper function names → bodies
 * @param visited - prevents infinite recursion for recursive helpers
 * @param sourceFile - the source file (for resolving registry objects)
 * @param microvm - imported MicroVM operations and named handlers
 * @param microvmHandles - MicroVM session handle names in scope
 */
function extractFromBlock(
  statements: Node[],
  contextNames: Set<string>,
  durableFunctions: Map<string, { body: Block; contextParam: string }>,
  visited: Set<string>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Map<string, ComputeFamily>,
  outerScopes: StartedScope[] = [],
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []
  const startedStatements: StartedStatement[] = []

  // Variables declared in this block. A declaration that is not a started
  // operation is stored as null so it shadows an outer variable of the same name.
  const started: StartedScope = new Map()
  const scopes = [started, ...outerScopes]
  const lookup = (name: string): StartedEntry | undefined => {
    for (const scope of scopes) {
      if (scope.has(name)) return scope.get(name) ?? undefined
    }
    return undefined
  }

  const extractClause = (clauseBody: Node): { nodes: WorkflowNode[] } => ({
    nodes: extractFromBlock(
      getChildStatements(clauseBody),
      contextNames,
      durableFunctions,
      visited,
      sourceFile,
      microvm,
      microvmHandles,
      scopes,
    ),
  })

  /**
   * Build a combinator node with one branch per member it waits on. Members
   * held in variables move out of the sequence into their branch.
   * Returns undefined for a plain `Promise.*` call that waits on no durable operation.
   */
  const buildCombinator = (call: CallExpression): WorkflowNode | undefined => {
    const info = combinatorOf(call, contextNames)
    if (!info) return undefined
    const { kind, prefix } = COMBINATORS[info.method]
    const args = call.getArguments()
    const listArg = args.length >= 2 ? args[1] : args[0]
    const name = info.plain ? undefined : operationName(call)

    const branches: WorkflowBranch[] = []
    const leftover: WorkflowNode[] = []
    const fromVariables: StartedEntry[] = []
    const extract = (node: Node) =>
      extractFromBlock([node], contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles)

    const list = listArg ? unwrapExpression(listArg) : undefined
    const addDynamic = (memberNodes: WorkflowNode[]) => {
      if (memberNodes.length > 0) branches.push({ name: memberNodes[0].label, dynamic: true, nodes: memberNodes })
    }

    if (list && Node.isIdentifier(list) && lookup(list.getText())?.dynamic) {
      const entry = lookup(list.getText())!
      fromVariables.push(entry)
      addDynamic([entry.node])
    } else if (list && isPlainMapCall(list, contextNames)) {
      addDynamic(extract(list))
    } else if (list) {
      const array = Node.isArrayLiteralExpression(list) ? list : declaredArrayLiteral(list)
      for (const element of array && Node.isArrayLiteralExpression(array) ? array.getElements() : []) {
        const member = unwrapExpression(element)
        if (Node.isIdentifier(member)) {
          const entry = lookup(member.getText())
          if (entry && !entry.dynamic) {
            fromVariables.push(entry)
            branches.push({ name: entry.node.label, dynamic: false, nodes: [entry.node] })
          }
        } else if (Node.isCallExpression(member) || Node.isAwaitExpression(member)) {
          const memberNodes = extract(member)
          if (memberNodes.length === 1) {
            branches.push({ name: memberNodes[0].label, dynamic: false, nodes: memberNodes })
          } else {
            leftover.push(...memberNodes)
          }
        }
      }
    }

    // A plain Promise.* call only counts when it waits on a durable operation
    if (info.plain && branches.length === 0 && leftover.length === 0) return undefined

    for (const { node: moved, owner } of fromVariables) {
      const index = owner.indexOf(moved)
      if (index >= 0) owner.splice(index, 1)
      else {
        // Already claimed or not in its block any more: it gets no branch
        for (let b = branches.length - 1; b >= 0; b--) {
          if (branches[b].nodes.includes(moved)) branches.splice(b, 1)
        }
      }
    }
    nodes.push(...leftover)

    return {
      id: nextId(prefix),
      kind,
      label: name ?? (info.plain ? `Promise.${info.method}` : `promise.${info.method}`),
      ...(branches.length > 0 ? { branches } : {}),
      ...(info.plain ? { noOperation: true } : {}),
      sourceLine: lineOf(call),
    }
  }

  /** Read a loop body. */
  const extractLoopBody = (body: Node[]): WorkflowNode[] => {
    const nodes = extractFromBlock(body, contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles, scopes)
    // A loop whose only nodes are guards that jump has no durable work, so it is not drawn.
    return nodes.every((node) => node.kind === 'condition' && node.thenExits && node.loopJump) ? [] : nodes
  }

  for (const stmt of statements) {
    // `if (x) continue` and `if (x) break` in a loop: the branch goes back to the loop or out of it
    if (Node.isIfStatement(stmt) && !stmt.getElseStatement()) {
      const thenStatements = getChildStatements(stmt.getThenStatement())
      const jump = loopJumpOf(thenStatements[thenStatements.length - 1])
      if (jump) {
        const thenNodes = extractFromBlock(thenStatements.slice(0, -1), contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles, scopes)
        const label = conditionLabel(stmt.getExpression())
        const cond: WorkflowNode = { id: nextId('cond'), kind: 'condition', label, condition: label, sourceLine: lineOf(stmt) }
        const last = thenNodes[thenNodes.length - 1]
        if (thenNodes.length === 0) {
          cond.thenExits = true
          cond.loopJump = jump
        } else {
          cond.thenCount = thenNodes.length
          cond.thenReturns = true
          if (last.kind !== 'condition') last.loopJump = jump
        }
        nodes.push(cond, ...thenNodes)
        continue
      }
    }

    // if / else if / else chains are read as one unit
    if (stmt.getKind() === SyntaxKind.IfStatement) {
      const clauses = readIfChain(stmt as IfStatement, extractClause)
      if (clauses.some((clause) => clause.nodes.length > 0 || (clause.kind !== 'else' && clause.returns))) {
        nodes.push(...emitClauseChain(clauses))
        continue
      }
    }

    // try / catch / finally: the catch block is a branch that may end the run
    if (stmt.getKind() === SyntaxKind.TryStatement) {
      const tryStmt = stmt as TryStatement
      const catchClause = tryStmt.getCatchClause()
      const catchBlock = catchClause?.getBlock()

      // A closure in the try block that only the catch block calls runs on the catch path.
      const deferred = catchBlock ? findDeferredClosures(tryStmt.getTryBlock(), catchBlock) : new Map<string, FunctionLike>()
      const outerDeferred = deferredClosures
      const outerCalled = calledClosures
      deferredClosures = new Set([...(outerDeferred ?? []), ...deferred.values()])
      const tryNodes = extractClause(tryStmt.getTryBlock()).nodes
      deferredClosures = outerDeferred

      let catchNodes: WorkflowNode[] = []
      if (catchClause && catchBlock) {
        calledClosures = deferred.size > 0 ? new Map([...(outerCalled ?? []), ...deferred]) : outerCalled
        catchNodes = extractClause(catchBlock).nodes
        calledClosures = outerCalled
      }

      if (tryNodes.length > 0 && catchClause && catchBlock) {
        // Any operation in the try block can fail into the catch (DV-38): a try node groups the block.
        const blockEnds = endsRun(tryStmt.getTryBlock())
        if (blockEnds) markEnd(tryNodes, loopJumpOf(lastStatement(tryStmt.getTryBlock())))
        const clause: TryCatch = { label: 'error', count: catchNodes.length, sourceLine: lineOf(catchClause) }
        if (endsRun(catchBlock)) {
          if (catchNodes.length > 0) markEnd(catchNodes)
          else clause.exits = true
        } else {
          const jump = loopJumpOf(lastStatement(catchBlock))
          if (jump) {
            if (catchNodes.length > 0) markEnd(catchNodes, jump)
            else clause.loopJump = jump
          }
        }
        nodes.push({
          id: nextId('try'),
          kind: 'try',
          label: 'try',
          bodyCount: tryNodes.length,
          catches: [clause],
          sourceLine: lineOf(tryStmt),
        }, ...tryNodes, ...catchNodes)
      } else if (tryNodes.length > 0) {
        // try/finally with no catch: nothing catches the error, so nothing to draw but the operations.
        nodes.push(...tryNodes)
      } else if (catchClause && catchBlock && catchNodes.length > 0) {
        // A try with no durable work but a catch with work: the catch stays a branch, so its operations are drawn.
        nodes.push(...emitClauseChain([{
          kind: 'catch',
          condition: 'on error',
          nodes: catchNodes,
          returns: endsRun(catchBlock),
          line: lineOf(catchClause),
        }]))
      }
      const finallyBlock = tryStmt.getFinallyBlock()
      if (finallyBlock) nodes.push(...extractClause(finallyBlock).nodes)
      continue
    }

    // Loops that wrap durable calls become a loop node followed by the body
    if (LOOP_KINDS.has(stmt.getKind())) {
      const loop = stmt as LoopStatement
      const { header, iterations, iterable } = describeLoop(loop)

      const bodyNodes = extractLoopBody(getChildStatements(loop.getStatement()))

      if (bodyNodes.length > 0) {
        // A durable call in the iterable (for await ... of await ctx.step(...)) runs once, before the loop
        if (iterable) {
          nodes.push(...extractFromBlock([iterable], contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles))
        }
        nodes.push({
          id: nextId('loop'),
          kind: 'loop',
          label: loopLabel(header, iterations),
          loopHeader: header,
          bodyCount: bodyNodes.length,
          iterations,
          sourceLine: lineOf(loop),
        })
        nodes.push(...bodyNodes)
        continue
      }
    }

    // Find all call expressions in this statement
    const calls = [
      ...(stmt.getKind() === SyntaxKind.CallExpression ? [stmt as CallExpression] : []),
      ...stmt.getDescendantsOfKind(SyntaxKind.CallExpression),
    ]
    const consumed = new Set<number>()

    const countBefore = nodes.length

    // `cond ? await ctx.step(...) : x` runs the operation on one side only.
    const pendingTernaries: { position: number; emit: () => WorkflowNode[] }[] = []
    for (const ternary of ternariesWithOperations(stmt)) {
      const whenTrue = ternary.getWhenTrue()
      const whenFalse = ternary.getWhenFalse()
      const trueNodes = extractClause(whenTrue).nodes
      const falseNodes = extractClause(whenFalse).nodes
      if (trueNodes.length === 0 && falseNodes.length === 0) continue
      for (const side of [whenTrue, whenFalse]) {
        for (const inner of side.getDescendantsOfKind(SyntaxKind.CallExpression)) consumed.add(inner.getStart())
        if (Node.isCallExpression(side)) consumed.add(side.getStart())
      }
      pendingTernaries.push({
        position: whenTrue.getStart(),
        emit: () => emitClauseChain([
          { kind: 'if', condition: conditionLabel(ternary.getCondition()), nodes: trueNodes, returns: false, line: lineOf(ternary) },
          { kind: 'else', nodes: falseNodes, returns: false, line: lineOf(ternary) },
        ]),
      })
    }
    const flushTernaries = (before: number) => {
      while (pendingTernaries.length > 0 && pendingTernaries[0].position <= before) {
        nodes.push(...pendingTernaries.shift()!.emit())
      }
    }

    for (const call of calls) {
      flushTernaries(call.getStart())
      if (consumed.has(call.getStart())) continue
      if (insideDeferredClosure(call)) continue

      // --- Combinators: promise.all and relatives wait on operations that run together ---
      const combinator = buildCombinator(call)
      if (combinator) {
        markDescendants(call, consumed)
        nodes.push(combinator)
        continue
      }

      // --- Durable primitives ---

      if (isDurableCall(call, 'step', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call)
        const semantics = getConfigProp(call, 'semantics')
        const stepSemantics = normalizeStepSemantics(semantics)
        const opaque = hasOpaqueConfig(call)
        nodes.push({
          id: nextId('step'),
          kind: 'step',
          label: name ?? 'step',
          retryStrategy: getRetryStrategy(call),
          stepSemantics,
          ...(opaque || (semantics && !stepSemantics) ? { semanticsExplicit: true } : {}),
          ...(opaque || ownsRetry(call) ? { retryExplicit: true } : {}),
          subType: getConfigProp(call, 'subType'),
          ...pausesProp(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'parallel', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call)
        const branches = extractParallelBranches(call, 'parallel', contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles)
        nodes.push({
          id: nextId('parallel'),
          kind: 'parallel',
          label: name ?? 'parallel',
          branches,
          nestingType: getNestingType(call),
          completionConfig: getCompletionConfig(call),
          maxConcurrency: getMaxConcurrency(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'waitForCallback', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call)
        nodes.push({
          id: nextId('callback'),
          kind: 'waitForCallback',
          label: name ?? 'waitForCallback',
          timeout: getTimeoutInfo(call),
          ...pausesProp(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'wait', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call, 0, 'wait')
        const hasDuration = call.getArguments()[0]?.getKind() === SyntaxKind.ObjectLiteralExpression
        const durationArg = hasDuration ? call.getArguments()[0] : call.getArguments()[1]
        nodes.push({
          id: nextId('wait'),
          kind: 'wait',
          label: name && !hasDuration ? `wait: ${name}` : 'wait',
          timeout: durationArg?.getText(),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'waitForCondition', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call)
        nodes.push({
          id: nextId('waitcond'),
          kind: 'waitForCondition',
          label: name ?? 'waitForCondition',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'createCallback', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call, 0, 'callback')
        nodes.push({
          id: nextId('createcb'),
          kind: 'createCallback',
          label: name ?? 'createCallback',
          timeout: getTimeoutInfo(call),
          subType: getConfigProp(call, 'subType'),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'runInChildContext', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call)
        nodes.push({
          id: nextId('child'),
          kind: 'runInChildContext',
          label: name ?? 'childContext',
          nestingType: getNestingType(call),
          subType: getConfigProp(call, 'subType'),
          sourceLine: lineOf(call),
          children: extractNestedFunctionNodes(call, durableFunctions, sourceFile, microvm, microvmHandles),
        })
      } else if (isDurableCall(call, 'map', contextNames)) {
        markDescendants(call, consumed)
        const name = operationName(call, 0, 'map')
        const branches = extractParallelBranches(call, 'map', contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles)
        nodes.push({
          id: nextId('map'),
          kind: 'map',
          label: name ?? 'map',
          branches,
          nestingType: getNestingType(call),
          completionConfig: getCompletionConfig(call),
          maxConcurrency: getMaxConcurrency(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'invoke', contextNames)) {
        markDescendants(call, consumed)
        // invoke(name, functionId, input, config) or the unnamed invoke(functionId, input, config)
        const named = invokeIsNamed(call)
        const name = named ? getStringArg(call, 0) : undefined
        const refIndex = named ? 1 : 0
        const functionRef = getStringArg(call, refIndex) ?? call.getArguments()[refIndex]?.getText()
        const tenantId = getConfigProp(call, 'tenantId')
        nodes.push({
          id: nextId('invoke'),
          kind: 'invoke',
          label: name ?? 'invoke',
          target: functionRef,
          tenantId,
          sourceLine: lineOf(call),
        })
      } else if (isWithRetryCall(call, contextNames)) {
        markDescendants(call, consumed)
        // withRetry(context, "name", fn, config) or withRetry(context, fn, config)
        const name = operationName(call, 1)
        nodes.push({
          id: nextId('retry'),
          kind: 'withRetry',
          label: name ?? 'withRetry',
          retryStrategy: getRetryStrategy(call),
          nestingType: getNestingType(call),
          sourceLine: lineOf(call),
          children: extractNestedFunctionNodes(call, durableFunctions, sourceFile, microvm, microvmHandles),
        })
      } else if (aiOperationOf(call, microvm, contextNames)) {
        markDescendants(call, consumed)
        const operation = aiOperationOf(call, microvm, contextNames)!
        nodes.push({
          id: nextId('step'),
          kind: 'step',
          label: aiStepName(call) ?? operation.defaultName,
          subType: operation.subType,
          retryStrategy: getRetryStrategy(call),
          ...pausesProp(call),
          sourceLine: lineOf(call),
        })
      } else if (computeCall(call, microvm)) {
        markDescendants(call, consumed)
        const { family, session } = computeCall(call, microvm)!
        const subType = family === 'agentcore' ? 'Agentcore' : 'Microvm'
        const handler = session ? resolveMicrovmHandler(call, microvm) : undefined
        const children = handler
          ? extractMicrovmHandlerNodes(handler, family, durableFunctions, sourceFile, microvm)
          : []
        nodes.push({
          id: nextId(family),
          kind: family,
          label: getStringArg(call, 1) ?? (session ? `${family} session` : family),
          subType: session ? `${subType}Session` : subType,
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
          ...(children.length > 0 ? { children } : {}),
        })
      } else if (microvmJobFamily(call, microvmHandles)) {
        markDescendants(call, consumed)
        const family = microvmJobFamily(call, microvmHandles)!
        nodes.push({
          id: nextId(family),
          kind: family,
          label: getStringArg(call, 1) ?? `${family} job`,
          subType: `${family === 'agentcore' ? 'Agentcore' : 'Microvm'}SessionJob`,
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else {
        // --- Function-reference following ---
        // Check if this is a call to a helper function that uses DurableContext.
        const calledName = resolveCalledFunctionName(call)
        const closure = calledClosures?.get(calleeName(call) ?? '')
        if (closure && !visited.has(`closure:${closure.getStart()}`)) {
          const guard = `closure:${closure.getStart()}`
          visited.add(guard)
          const closureBody = closure.getBody()
          const previous = deferredClosures
          deferredClosures = undefined
          nodes.push(...extractFromBlock(
            Node.isBlock(closureBody) ? closureBody.getStatements() : closureBody ? [closureBody] : [],
            contextNames, durableFunctions, visited, sourceFile, microvm, microvmHandles,
          ))
          deferredClosures = previous
          visited.delete(guard)
        } else if (calledName && durableFunctions.has(calledName) && !visited.has(calledName)) {
          markDescendants(call, consumed)
          const entry = durableFunctions.get(calledName)!
          visited.add(calledName)

          // The helper's context parameter name becomes a valid context name
          const childContextNames = new Set(contextNames)
          childContextNames.add(entry.contextParam)

          const inlinedNodes = extractFromBlock(
            entry.body.getStatements(),
            childContextNames,
            durableFunctions,
            visited,
            sourceFile,
            microvm,
            microvmHandles,
          )
          nodes.push(...inlinedNodes)

          visited.delete(calledName)
        }
      }
    }

    flushTernaries(Infinity)

    // Remember `const x = context.step(...)` (started, not awaited) so a combinator can claim it
    if (Node.isVariableStatement(stmt)) {
      const declarations = stmt.getDeclarations()
      const declaration = declarations[0]
      const initializer = declaration?.getInitializer()
      if (
        declarations.length === 1 &&
        Node.isIdentifier(declaration.getNameNode()) &&
        initializer &&
        !Node.isAwaitExpression(initializer) &&
        Node.isCallExpression(unwrapExpression(initializer)) &&
        nodes.length - countBefore === 1
      ) {
        const dynamic = isPlainMapCall(unwrapExpression(initializer), contextNames)
        started.set(declaration.getName(), { node: nodes[nodes.length - 1], owner: nodes, dynamic })
        // A node from a helper call sits on another line: only the call's own operation counts as started here.
        if (!dynamic && nodes[nodes.length - 1].sourceLine === lineOf(unwrapExpression(initializer))) {
          startedStatements.push({ name: declaration.getName(), node: nodes[nodes.length - 1], index: statements.indexOf(stmt) })
        }
      } else {
        for (const declared of declarations) {
          const nameNode = declared.getNameNode()
          if (Node.isIdentifier(nameNode)) started.set(nameNode.getText(), null)
        }
      }
    }
  }

  groupStartedTogether(nodes, startedStatements, statements)
  return nodes
}

/**
 * The statement index where a started operation is awaited, when that is its first use:
 * `await x`, `const r = await x` or `return await x` at the top of the block, not in a
 * branch, a loop, a callback or a short-circuit. Undefined for any other first use.
 */
function awaitIndexOf(start: StartedStatement, statements: Node[]): number | undefined {
  for (let j = start.index + 1; j < statements.length; j++) {
    const stmt = statements[j]
    const use = stmt.getDescendantsOfKind(SyntaxKind.Identifier).find((id) => {
      if (id.getText() !== start.name) return false
      const parent = id.getParent()
      return !(parent && Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id)
    })
    if (!use) continue
    if (!Node.isExpressionStatement(stmt) && !Node.isVariableStatement(stmt) && !Node.isReturnStatement(stmt)) return undefined
    let awaited: Node = use
    while (Node.isParenthesizedExpression(awaited.getParent()!) || Node.isNonNullExpression(awaited.getParent()!)) awaited = awaited.getParent()!
    if (!Node.isAwaitExpression(awaited.getParent()!)) return undefined
    for (let up: Node | undefined = awaited.getParent(); up && up !== stmt; up = up.getParent()) {
      if (
        Node.isArrowFunction(up) || Node.isFunctionExpression(up) || Node.isFunctionDeclaration(up) ||
        Node.isMethodDeclaration(up) || Node.isConditionalExpression(up)
      ) return undefined
      if (Node.isBinaryExpression(up)) {
        const op = up.getOperatorToken().getKind()
        if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return undefined
      }
    }
    return j
  }
  return undefined
}

/**
 * DV-3: operations started one after another and awaited only afterwards run at the same time,
 * so they are drawn like a combinator's branches. Two or more `const x = context.op(...)` starts
 * before the first await of any of them make a group, which takes the place of the first start.
 * Operations between the starts and the awaits stay in the sequence after it.
 */
function groupStartedTogether(nodes: WorkflowNode[], starts: StartedStatement[], statements: Node[]): void {
  if (starts.length < 2) return
  const eligible: Array<{ start: StartedStatement; awaitAt: number }> = []
  for (const start of starts) {
    // A combinator already took it
    if (!nodes.includes(start.node)) continue
    const awaitAt = awaitIndexOf(start, statements)
    if (awaitAt !== undefined) eligible.push({ start, awaitAt })
  }

  for (let from = 0; from < eligible.length; ) {
    const group = [eligible[from]]
    let firstAwait = eligible[from].awaitAt
    for (let next = from + 1; next < eligible.length && eligible[next].start.index < firstAwait && !controlBetween(nodes, group[group.length - 1].start.node, eligible[next].start.node); next++) {
      group.push(eligible[next])
      firstAwait = Math.min(firstAwait, eligible[next].awaitAt)
    }
    from += group.length
    if (group.length < 2) continue

    const members = group.map((entry) => entry.start.node)
    const together: WorkflowNode = {
      id: nextId('all'),
      kind: 'promiseAll',
      label: 'started together',
      noOperation: true,
      startedTogether: true,
      sourceLine: members[0].sourceLine,
      branches: members.map((member) => ({ name: member.label, dynamic: false, nodes: [member] })),
    }
    const at = nodes.indexOf(members[0])
    for (const member of members) nodes.splice(nodes.indexOf(member), 1)
    nodes.splice(at, 0, together)
  }
}

/** The initializer of an identifier's variable declaration, or the node itself. */
function resolveInitializer(node: Node | undefined): Node | undefined {
  if (!node) return undefined
  const expr = unwrapExpression(node)
  if (!Node.isIdentifier(expr)) return expr
  const declaration = expr.getSymbol()?.getDeclarations().find((d) => Node.isVariableDeclaration(d))
  const initializer = declaration && Node.isVariableDeclaration(declaration) ? declaration.getInitializer() : undefined
  return initializer ? unwrapExpression(initializer) : expr
}

/** The object literal a call passes as its last argument, if it is one. */
function lastObjectArg(call: CallExpression): Node | undefined {
  const args = call.getArguments()
  const last = args[args.length - 1]
  return last && Node.isObjectLiteralExpression(last) ? last : undefined
}

/**
 * `pauseEvery` with a value that can be on (a number, or a variable the parser cannot read), or a
 * decision with `pause: true`. `pauseEvery: 0`, `undefined`, `null` and `false` switch it off.
 */
const PAUSING_RETRY = /\bpauseEvery\b(?!\s*:\s*(?:0|undefined|null|false)\b)|\bpause\s*:\s*true\b/

/** Does retry strategy code pause the execution: `pauseEvery`, or a decision with `pause: true`? */
function retryStrategyPauses(strategy: Node | undefined): boolean {
  const resolved = resolveInitializer(strategy)
  return resolved ? PAUSING_RETRY.test(codeText(resolved)) : false
}

/**
 * Can this step or waitForCallback call pause the whole execution? True with an `onPause` option,
 * or a `retryStrategy` option built with `pauseEvery` or returning `pause: true` (inline, or a
 * variable in the same file).
 */
function callPauses(call: CallExpression): boolean {
  const config = lastObjectArg(call)
  if (!config || !Node.isObjectLiteralExpression(config)) return false
  if (config.getProperty('onPause')) return true
  const retry = config.getProperty('retryStrategy')
  if (!retry) return false
  if (Node.isShorthandPropertyAssignment(retry)) return retryStrategyPauses(retry.getNameNode())
  return Node.isPropertyAssignment(retry) ? retryStrategyPauses(retry.getInitializer()) : false
}

/**
 * Does the call take a config the parser cannot read: a variable, a call, or an object with a
 * spread? Its semantics and retry strategy are unknown, so a handler default must not fill them in.
 * The config is the third argument, or the second when the name is left out.
 */
function hasOpaqueConfig(call: CallExpression): boolean {
  const args = call.getArguments()
  if (args.length < 2) return false
  const last = args[args.length - 1]
  if (Node.isArrowFunction(last) || Node.isFunctionExpression(last)) return false
  if (Node.isObjectLiteralExpression(last)) return last.getProperties().some((p) => Node.isSpreadAssignment(p))
  const first = args[0]
  const named = Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first) || Node.isTemplateExpression(first)
  return args.length > (named ? 2 : 1)
}

/** Does the call's config object name a `retryStrategy`, with a value the label could not read? */
function ownsRetry(call: CallExpression): boolean {
  const config = lastObjectArg(call)
  return Boolean(config && Node.isObjectLiteralExpression(config) && config.getProperty('retryStrategy'))
}

/** Spread into a node literal: `pauses: true` only when the call can pause. */
function pausesProp(call: CallExpression): { pauses?: true } {
  return callPauses(call) ? { pauses: true } : {}
}

/** Names that call withDurableExecution: the plain name, an alias, and `ns.withDurableExecution`. */
function collectHandlerNames(sourceFile: SourceFile): Set<string> {
  const names = new Set(['withDurableExecution'])
  for (const imp of sourceFile.getImportDeclarations()) {
    for (const named of imp.getNamedImports()) {
      if (named.getName() === 'withDurableExecution') names.add(named.getAliasNode()?.getText() ?? 'withDurableExecution')
    }
    const namespace = imp.getNamespaceImport()?.getText()
    if (namespace && /durable-execution-sdk-js$/.test(imp.getModuleSpecifierValue())) {
      names.add(`${namespace}.withDurableExecution`)
    }
  }
  return names
}

/** Raw value of a property in an object literal, quotes removed. Handles shorthand properties. */
function objectPropText(obj: Node | undefined, name: string): { text: string; node: Node } | undefined {
  if (!obj || !Node.isObjectLiteralExpression(obj)) return undefined
  const prop = obj.getProperty(name)
  if (!prop) return undefined
  if (Node.isShorthandPropertyAssignment(prop)) return { text: name, node: prop.getNameNode() }
  if (!Node.isPropertyAssignment(prop)) return undefined
  const init = prop.getInitializer()
  return init ? { text: codeText(init).replace(/['"]/g, ''), node: init } : undefined
}

/** Read `defaultStepSemantics` and `defaultRetryStrategy` from the withDurableExecution config. */
function readHandlerDefaults(durableCall: CallExpression): { stepSemantics?: string; retryStrategy?: string; pauses: boolean } {
  const config = resolveInitializer(durableCall.getArguments()[1])
  const semantics = objectPropText(config, 'defaultStepSemantics')
  const retry = objectPropText(config, 'defaultRetryStrategy')
  return {
    stepSemantics: semantics?.text,
    retryStrategy: retry ? (retry.text.match(/^\w+/)?.[0] ?? 'custom') : undefined,
    pauses: retry ? retryStrategyPauses(retry.node) : false,
  }
}

/** Mark steps that will inherit a pausing default retry strategy. */
function markInheritedPauses(nodes: WorkflowNode[]): void {
  for (const node of nodes) {
    if (node.kind === 'step' && node.retryStrategy === undefined && !node.retryExplicit) node.pauses = true
    if (node.children) markInheritedPauses(node.children)
    for (const branch of node.branches ?? []) markInheritedPauses(branch.nodes)
  }
}

/** Resolve the function name from a simple call expression (e.g. `closeTicket(...)` → "closeTicket"). */
function resolveCalledFunctionName(call: CallExpression): string | undefined {
  const expr = call.getExpression()
  // Simple identifier: closeTicket(...)
  if (expr.getKind() === SyntaxKind.Identifier) {
    return expr.getText()
  }
  // Could add: this.method(), imported.function(), etc.
  return undefined
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class TypeScriptParser implements Parser {
  extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    const project = new Project({
      compilerOptions: { allowJs: true },
      skipAddingFilesFromTsConfig: true,
    })

    const sourceFile = project.addSourceFileAtPath(filePath)
    const fileName = sourceFile.getBaseNameWithoutExtension()
    const name = options?.name ?? fileName

    // Build map of helper functions that accept DurableContext
    const durableFunctions = buildDurableFunctionMap(sourceFile)
    const microvm = collectMicrovmInfo(sourceFile)

    // Find withDurableExecution() calls, under any import alias or namespace
    const handlerNames = collectHandlerNames(sourceFile)
    const durableCalls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((call) => handlerNames.has(call.getExpression().getText()))

    if (durableCalls.length === 0) {
      throw new Error(`No withDurableExecution() call found in ${filePath}`)
    }

    const durableCall = durableCalls[0]
    const handlerArg = durableCall.getArguments()[0]
    if (!handlerArg) {
      throw new Error('withDurableExecution() has no handler argument')
    }

    let handler = handlerArg
    if (Node.isIdentifier(handlerArg)) {
      const declarations = handlerArg.getSymbol()?.getDeclarations() ?? []
      const declaration = declarations.find((d) => Node.isVariableDeclaration(d) || Node.isFunctionDeclaration(d))
      if (declaration) {
        if (Node.isVariableDeclaration(declaration)) {
          const initializer = declaration.getInitializer()
          if (initializer) handler = initializer
        } else {
          handler = declaration
        }
      }
    }

    const body = handler.getFirstDescendantByKind(SyntaxKind.Block)
    if (!body) {
      throw new Error('Handler function has no body')
    }

    // Determine the context parameter name from the handler signature
    const contextNames = new Set<string>()
    const handlerFn = handler.asKind(SyntaxKind.ArrowFunction)
      ?? handler.asKind(SyntaxKind.FunctionExpression)
      ?? handler.asKind(SyntaxKind.FunctionDeclaration)
    for (const param of handlerFn?.getParameters() ?? []) {
      const typeText = param.getTypeNode()?.getText() ?? ''
      if (typeText.includes('DurableContext')) {
        contextNames.add(param.getName())
      }
    }
    // Fallback: assume common names if no typed parameter found
    if (contextNames.size === 0) {
      contextNames.add('context')
      contextNames.add('ctx')
    }

    const workflowNodes = extractFromBlock(
      body.getStatements(),
      contextNames,
      durableFunctions,
      new Set(),
      sourceFile,
      microvm,
      new Map(),
    )

    const startNode: WorkflowNode = {
      id: 'node_start',
      kind: 'start',
      label: 'Start',
      sourceLine: handlerArg.getStartLineNumber(),
    }
    const statements = body.getStatements()
    const endNode: WorkflowNode = {
      id: 'node_end',
      kind: 'end',
      label: 'End',
      // Land on the start of the final statement, not a closing `)` or `}` line.
      sourceLine: statements.length > 0
        ? lineOf(statements[statements.length - 1])
        : body.getStartLineNumber(),
    }
    const defaults = readHandlerDefaults(durableCall)
    if (defaults.pauses) markInheritedPauses(workflowNodes)
    applyHandlerDefaults(workflowNodes, defaults)
    const allNodes = [startNode, ...workflowNodes, endNode]
    keepFirstUse(allNodes)
    const edges = buildEdges(allNodes)
    const otel = detectTypeScriptOtel(sourceFile.getFullText(), filePath)

    return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
  }
}
