/**
 * Workflow graph model for durable functions.
 *
 * Represents the structure extracted from AST analysis as a directed graph
 * of nodes (durable primitives) connected by edges.
 */

export type NodeKind =
  | 'start'
  | 'end'
  | 'step'
  | 'invoke'
  | 'parallel'
  | 'map'
  | 'wait'
  | 'waitForCallback'
  | 'createCallback'
  | 'waitForCondition'
  | 'runInChildContext'
  | 'withRetry'
  | 'promiseAll'
  | 'promiseAny'
  | 'promiseRace'
  | 'promiseAllSettled'
  | 'condition'
  | 'loop'
  | 'try'
  | 'microvm'
  | 'agentcore'

export interface WorkflowNode {
  id: string
  kind: NodeKind
  label: string
  /**
   * For parallel and map nodes, the child branches. For combinator nodes (promiseAll,
   * promiseAny, promiseRace, promiseAllSettled), one branch per operation the combinator
   * waits on, holding that operation's node. Those operations run at the same time.
   */
  branches?: WorkflowBranch[]
  /**
   * For combinator nodes that record no operation of their own, such as JavaScript's
   * `Promise.all`, Java's `DurableFuture.allOf`, C#'s `Task.WhenAll` and Rust's `join!`.
   * Their operations still run in the enclosing context.
   */
  noOperation?: boolean
  /**
   * For a `promiseAll` node with `noOperation`, whether it stands for operations started one after
   * another with no await in between and awaited later one at a time (DV-3). They run at the same
   * time, like a combinator's, and the node is labelled "started together". It closes where the last
   * one is awaited.
   */
  startedTogether?: boolean
  /** For child contexts and retry blocks, operations inside the body. */
  children?: WorkflowNode[]
  /** For condition nodes, the expression text (e.g. "requireApproval"). */
  condition?: string
  /** For condition nodes, how many subsequent nodes belong to the then-branch. */
  thenCount?: number
  /** For condition nodes, whether the then-branch ends with a return. */
  thenReturns?: boolean
  /**
   * For condition nodes followed by `elif`, `else` or `except` branches, how many
   * nodes after the then-branch belong to those later branches. A then-branch that
   * does not return skips over them and rejoins the flow after the last one.
   */
  thenSkip?: number
  /**
   * For condition nodes, whether the `else` branch has no durable calls and ends
   * the run with a return or throw, so the "no" edge goes to End.
   */
  elseReturns?: boolean
  /**
   * For condition nodes, whether the then-branch has no durable calls and ends the run
   * (a guard clause such as `if (!id) return`). No nodes follow it for that branch: the
   * "yes" edge goes to End and the "no" edge continues with the next node.
   */
  thenExits?: boolean
  /** Whether the run ends after this node (the branch it closes returns or throws), so the flow goes to End. */
  exits?: boolean
  /**
   * Set with `exits`, or on a guard with `thenExits`, when the branch ends with a `throw` (`raise`).
   * Inside a try block the error goes to the try's catch clauses, not to End (DV-47).
   */
  throws?: boolean
  /** For condition nodes, a `continue` or `break` that the "no" side ends with, when it has no durable work (DV-48). */
  elseJump?: 'continue' | 'break'
  /** For condition nodes, whether the "no" side with no durable work ends with a `throw`, which an enclosing try catches (DV-47). */
  elseThrows?: boolean
  /**
   * For a labeled `continue` or `break` of an outer loop (DV-52): how many loops out the jump goes,
   * 0 for the innermost. It applies to `loopJump`, `elseJump` and `doneJump` on this node.
   */
  jumpDepth?: number
  /**
   * For the first condition of a `switch` drawn as a condition chain: a `break` inside the chain
   * (`breaksSwitch` on the jumping node) leaves it (DV-55).
   */
  breakable?: boolean
  /**
   * With `breakable`, how many flat nodes after this one the breakable region covers, for a labeled
   * block of several units. Without it, the region is this node's unit (DV-52).
   */
  breakSpan?: number
  /**
   * With `breakable`, more breakable regions that start at this node and reach further, as flat node
   * counts after it, inner to outer (a labeled block whose first statement is a switch, DV-52).
   */
  outerBreakSpans?: number[]
  /**
   * A `break` on this node leaves an enclosing `switch` or labeled block (a `breakable` region), not a
   * loop (DV-55). With `jumpDepth`, it leaves that many more breakable regions out (DV-52).
   */
  breaksSwitch?: boolean
  /** For loop nodes, whether the run ends when the loop is done (the branch it closes returns or throws, DV-48). */
  doneExits?: boolean
  /** For loop nodes, a `continue` or `break` of an outer loop that follows the loop when it's done (DV-48). */
  doneJump?: 'continue' | 'break'
  /**
   * For try nodes, how many of the last `bodyCount` nodes are a Python `else:` clause. They run only
   * when the block raised nothing, and an error in them isn't caught, so they're drawn after the
   * block, outside its group (DV-49).
   */
  elseCount?: number
  /**
   * For try nodes, how many flat nodes after the catch clauses are the `finally` block. They run on
   * every path: a return or throw in the block or a catch goes through them before it ends the run
   * (DV-60). Without it, `finally` nodes are plain nodes after the try.
   */
  finallyCount?: number
  /**
   * A `continue` or `break` of the innermost loop around this node, set together with
   * `thenExits` (a guard such as `if (skip) continue`, whose "yes" jumps) or with `exits` (the
   * last node of a branch that ends in `continue` or `break`). `continue` goes back to the loop
   * header and `break` to whatever follows the loop, instead of to End.
   */
  loopJump?: 'continue' | 'break'
  /** For invoke nodes, the target function reference. */
  target?: string
  /** Retry strategy name if present. */
  retryStrategy?: string
  /** Timeout config if present. */
  timeout?: string
  /** Nesting type for parallel/map/runInChildContext/withRetry nodes: "FLAT" or "NESTED". */
  nestingType?: string
  /** Completion config for parallel/map nodes (e.g. "firstSuccessful", "minSuccessful:3"). */
  completionConfig?: string
  /** Step semantics for step nodes: "AtMostOncePerRetry", "AtLeastOnceAsync", or undefined for the default (at least once). */
  stepSemantics?: string
  /**
   * Set by a parser when the call names its step semantics but the name is the default, at least
   * once. {@link applyHandlerDefaults} reads it so a handler-level default does not override an
   * explicit choice, and removes it, so it never reaches the output.
   */
  semanticsExplicit?: boolean
  /**
   * Set by a parser when the call sets its own retry strategy, or takes a config the parser cannot
   * read (a variable, a spread, a helper call). {@link applyHandlerDefaults} then leaves the handler's
   * default retry strategy off the step, and removes the marker. When the config is unreadable the
   * parser also sets `semanticsExplicit`, because the config may name step semantics too.
   */
  retryExplicit?: boolean
  /** Whether the operation can pause the whole execution until it is resumed (experimental: an `onPause` hook, or a retry decision that pauses). */
  pauses?: boolean
  /** Tenant ID for multi-tenant invoke operations. */
  tenantId?: string
  /** Custom operation subtype (e.g. "OrderCharge") MicroVM role ("Microvm", "MicrovmSession", "MicrovmSessionJob"), AgentCore role ("Agentcore", "AgentcoreSession", "AgentcoreSessionJob") or the AI operation of a step ("DeciderCheck", "DeciderClassify", "DeciderLabel", "DeciderScore", "LlmAsk"). */
  subType?: string
  /** Concurrency limit for parallel/map nodes (e.g. maxConcurrency, max_concurrency). */
  maxConcurrency?: number
  /**
   * For loop nodes, how many subsequent flat nodes belong to the loop body. For try nodes, how many
   * belong to the try block (at least one). The catch clauses' nodes follow them.
   */
  bodyCount?: number
  /**
   * For try nodes, the catch clauses in source order. Their nodes follow the try block's, one clause
   * after another. Any operation in the try block can fail into a catch, so each clause is drawn as an
   * error edge from the try group (DV-38). A `finally` block is not part of the node: its nodes follow
   * the try, on both paths.
   */
  catches?: TryCatch[]
  /** For loop nodes, the loop header text (e.g. "const order of orders"). */
  loopHeader?: string
  /** For loop nodes, the iteration count when it is a trivial literal (e.g. 3). */
  iterations?: number
  /** Source line number (1-based) where this primitive appears. */
  sourceLine?: number
}

/**
 * Whether a list of nodes holds a durable operation, not only conditions, loops or tries. A map
 * whose item function has none draws no branch (DV-40).
 */
export function hasOperation(nodes: WorkflowNode[]): boolean {
  return nodes.some((node) => !['start', 'end', 'condition', 'loop', 'try'].includes(node.kind))
}

/**
 * Whether a condition, loop or try sits between two operations in a flat node list. An operation
 * started after one of them may not run, or may run more than once, so it doesn't join a group of
 * operations started together before it (DV-3).
 */
export function controlBetween(nodes: WorkflowNode[], first: WorkflowNode, second: WorkflowNode): boolean {
  const from = nodes.indexOf(first)
  const to = nodes.indexOf(second)
  if (from < 0 || to < 0) return false
  return nodes.slice(Math.min(from, to) + 1, Math.max(from, to)).some((node) => node.kind === 'condition' || node.kind === 'loop' || node.kind === 'try')
}

/** Kinds that wait on operations that are already running: promise.all and its relatives in every SDK. */
export const COMBINATOR_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['promiseAll', 'promiseAny', 'promiseRace', 'promiseAllSettled'])

/** Whether a node fans out to branches that run at the same time: a parallel, a map, or a combinator with its operations. */
export function hasBranchLayout(node: WorkflowNode): boolean {
  return (node.kind === 'parallel' || node.kind === 'map' || COMBINATOR_KINDS.has(node.kind)) && (node.branches?.length ?? 0) > 0
}

/**
 * Keep each operation in the first combinator that waits on it. The same future can be
 * passed to several combinators (Go's `All` and then `Race` over the same two futures).
 * It runs once, and a later combinator reads a result that's already there, so the
 * operation is drawn in the first one only, and a later combinator left with no
 * operations of its own is drawn as a plain node.
 */
export function keepFirstUse(nodes: WorkflowNode[]): void {
  const seen = new Set<string>()
  const visit = (list: WorkflowNode[]) => {
    for (const node of list) {
      if (COMBINATOR_KINDS.has(node.kind) && node.branches) {
        node.branches = node.branches.filter((branch) => !branch.nodes.some((member) => seen.has(member.id)))
        if (node.branches.length === 0) delete node.branches
      }
      seen.add(node.id)
      visit(node.children ?? [])
      for (const branch of node.branches ?? []) visit(branch.nodes)
    }
  }
  visit(nodes)
}

/** A catch clause of a try node. */
export interface TryCatch {
  /** The error edge's label: `error` for a bare catch, or the caught type, such as `CallbackError`. */
  label: string
  /** How many flat nodes after the try block (and after earlier clauses) belong to this clause. */
  count: number
  /**
   * For a clause with no durable work, whether it ends the run (it rethrows or returns), so the error
   * edge goes to End. A clause with nodes marks its last node with `exits` instead.
   */
  exits?: boolean
  /** For a clause with no durable work, a `continue` or `break` of the loop around the try. */
  loopJump?: 'continue' | 'break'
  /** For a clause with no durable work that ends the run, whether it rethrows, so an enclosing try catches it (DV-47). */
  throws?: boolean
  /** For a clause with no durable work that continues or breaks an outer loop, how many loops out (DV-52). */
  jumpDepth?: number
  /** For a clause with no durable work that ends with a `break` of a switch or labeled block (DV-55). */
  breaksSwitch?: boolean
  /** Source line of the clause. */
  sourceLine?: number
}

/**
 * Mark a flat list of nodes (a branch, a catch clause or a try block) as ending the run, or as
 * continuing or breaking a loop, when the source ends it with `return`, `throw`, `continue` or `break`
 * (DV-48). The mark goes on every way out of the list's last unit: a plain node gets `exits`, a loop
 * ends when it's done, and a condition or try is marked through each of its clauses. `throws` says
 * the list ends with a `throw`, which an enclosing try catches.
 */
export function markRangeEnd(list: WorkflowNode[], end: 'exit' | 'continue' | 'break', throws = false, depth = 0): void {
  if (list.length === 0) return
  const deep = (target: { jumpDepth?: number }) => { if (end !== 'exit' && depth > 0) target.jumpDepth = depth }
  // The units of the list, as [start, end] index pairs.
  const units: Array<[number, number]> = []
  for (let i = 0; i < list.length;) {
    const last = unitEnd(list, i)
    units.push([i, last])
    i = last + 1
  }
  const [head, last] = units[units.length - 1]
  const node = list[head]
  const mark = (target: WorkflowNode) => {
    target.exits = true
    if (end !== 'exit') target.loopJump = end
    if (throws) target.throws = true
    deep(target)
  }
  const markElse = (condition: WorkflowNode) => {
    if (end === 'exit') condition.elseReturns = true
    else condition.elseJump = end
    if (throws) condition.elseThrows = true
    deep(condition)
  }
  if (node.kind === 'loop') {
    if (end === 'exit') node.doneExits = true
    else node.doneJump = end
    if (throws) node.throws = true
    deep(node)
  } else if (node.kind === 'condition' && node.thenExits) {
    markElse(node)
  } else if (node.kind === 'condition') {
    const thenEnd = head + (node.thenCount ?? 1)
    markRangeEnd(list.slice(head + 1, thenEnd + 1), end, throws, depth)
    if ((node.thenSkip ?? 0) > 0) {
      // Later elif/else clauses: each one is a unit of its own conditions and nodes. Mark the rest.
      markRangeEnd(list.slice(thenEnd + 1, last + 1), end, throws, depth)
    } else {
      markElse(node)
    }
  } else if (node.kind === 'try') {
    const blockEnd = head + Math.max(node.bodyCount ?? 1, 1)
    markRangeEnd(list.slice(head + 1, blockEnd + 1), end, throws, depth)
    let start = blockEnd + 1
    for (const clause of node.catches ?? []) {
      const clauseNodes = list.slice(start, start + clause.count)
      if (clauseNodes.length > 0) {
        if (!clauseNodes[clauseNodes.length - 1].exits) markRangeEnd(clauseNodes, end, throws, depth)
      } else if (!clause.exits && !clause.loopJump) {
        if (end === 'exit') clause.exits = true
        else clause.loopJump = end
        if (throws) clause.throws = true
        deep(clause)
      }
      start += clause.count
    }
  } else {
    mark(list[last])
  }
}

/** The index of the last node of the unit that starts at `index`: a condition with its clauses, a loop with its body, a try with its clauses. */
function unitEnd(list: WorkflowNode[], index: number): number {
  const node = list[index]
  if (node.kind === 'condition' && node.thenExits) return index
  if (node.kind === 'condition') return Math.min(index + (node.thenCount ?? 1) + (node.thenSkip ?? 0), list.length - 1)
  if (node.kind === 'loop') return Math.min(index + Math.max(node.bodyCount ?? 1, 1), list.length - 1)
  if (node.kind === 'try') return Math.min(tryEnd(list, index), list.length - 1)
  return index
}

/** How many flat nodes a try node's catch clauses hold. */
export function catchCount(node: WorkflowNode): number {
  return (node.catches ?? []).reduce((total, clause) => total + clause.count, 0)
}

/** The index of the last node of the try at `index` (its block, then its catch clauses) in a flat list. */
export function tryEnd(nodes: WorkflowNode[], index: number): number {
  const node = nodes[index]
  return index + Math.max(node.bodyCount ?? 1, 1) + catchCount(node)
}

export interface WorkflowBranch {
  name: string
  /** Whether this branch is dynamically generated (e.g. from .map()). */
  dynamic: boolean
  nodes: WorkflowNode[]
}

export interface WorkflowEdge {
  from: string
  to: string
  label?: string
  /** "back" marks an edge that returns to a loop header. */
  style?: 'back'
  /** An error thrown inside a try block: the edge goes to the try's catch clauses (DV-47). */
  toError?: boolean
}

/**
 * OpenTelemetry instrumentation detected in the handler source.
 *
 * Durable-viz only reads the source file. A plugin loaded through a Lambda
 * layer, `DURABLE_EXECUTION_PLUGINS`, or deployment configuration does not
 * appear here.
 */
export interface WorkflowOtel {
  /** Span view selected by the plugin factory, or `custom` for a helper. */
  mode: 'execution' | 'invocation' | 'custom'
  /** Name of the span that covers the whole execution. */
  workflowSpanName: string
  /** Where the plugin registration was found. */
  source: 'code'
  /** Plugin expression passed to the handler options, for example loadOtelPlugins(). */
  registration?: string
  /** 1-based line of the plugin registration in the handler source. */
  sourceLine?: number
  /** Modes a helper can select at runtime. Present when it chooses between views. */
  modes?: Array<'execution' | 'invocation'>
  /** Environment variable that selects the mode, when found in a helper. */
  environmentVariable?: string
}

/**
 * The native telemetry plugin (`durableExecutionTelemetry`, `durable_execution_telemetry`,
 * `DurableExecutionTelemetry`, Go's `telemetry.New`) found in the handler source. It writes one
 * record per execution to exporters and creates no spans, so it has no span tree.
 */
export interface WorkflowTelemetry {
  /** Where the registration was found. */
  source: 'code'
  /** 1-based line of the plugin factory call in the handler source. */
  sourceLine?: number
  /** Exporters named in the source, such as "S3" or "CloudWatchLogs". Empty when the plugin uses its default. */
  exporters: string[]
}

export interface WorkflowGraph {
  name: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  /** Workflow source file when it is not the handler file, for example a C# shared workflow. */
  sourceFile?: string
  /** Present when the handler registers an OpenTelemetry plugin in source. */
  otel?: WorkflowOtel
  /** Native telemetry plugin detected in the handler source. */
  telemetry?: WorkflowTelemetry
}

/** Status of an operation in a deployed run. */
export type RunStatus =
  | 'running'
  | 'retrying'
  | 'waiting'
  | 'callback'
  | 'succeeded'
  | 'failed'
  | 'timedOut'
  | 'stopped'
  | 'cancelled'

/** Status of a whole durable execution, as GetDurableExecution reports it. */
export type ExecutionStatus =
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'STOPPED'
  | 'PAUSING'
  | 'PAUSED'
  | 'DELETING'

/** What one static node did in a run. */
export interface OverlayNode {
  /** Ids of the run operations matched to this node. Several for loops and map items. */
  runIds: string[]
  /** Worst status across the matched operations, or notRun for a finished run that never reached it. */
  status: RunStatus | 'notRun'
  /** Step attempts across all matched operations. */
  attempts: number
  /** Total time across the matched operations. */
  durationMs?: number
  /** Last error message, when the history was read with execution data. */
  error?: string
  /**
   * For a parallel or map, how many of its branches or items failed, when any did. A parallel
   * whose branch failed still succeeds (it hands the failure back to the handler), so the status
   * alone reads as "nothing failed here". FLAT runs have no branch contexts, so they count
   * failed operations and have no total.
   */
  batchFailures?: BatchFailures
}

export interface BatchFailures {
  failed: number
  total?: number
  unit: 'branches' | 'items' | 'operations'
}

/** "1 of 2 branches failed", "3 of 5 items failed", "1 operation failed". */
export function formatBatchFailures(outcome: BatchFailures): string {
  if (outcome.total !== undefined) return `${outcome.failed} of ${outcome.total} ${outcome.unit} failed`
  const unit = outcome.failed === 1 ? SINGULAR[outcome.unit] : outcome.unit
  return `${outcome.failed} ${unit} failed`
}

const SINGULAR: Record<BatchFailures['unit'], string> = { branches: 'branch', items: 'item', operations: 'operation' }

/**
 * A deployed run laid over a parsed workflow graph. Built by @durable-viz/runtime
 * and drawn by the card renderer.
 */
export interface RunOverlay {
  executionArn: string
  executionName?: string
  executionStatus: ExecutionStatus
  /** Function version the run executed. */
  version?: string
  /** Static node id to what happened there. Nodes the run never touched are absent while it runs. */
  nodes: Record<string, OverlayNode>
  /** Edge keys ("from->to") that the run followed. */
  takenEdges: string[]
  /** Run operations that matched nothing in the source, as "kind name" labels. */
  unmatched: Array<{ id: string; kind: string; name?: string; status: RunStatus }>
}

/** Key for an edge in RunOverlay.takenEdges. */
export function edgeKey(edge: Pick<WorkflowEdge, 'from' | 'to'>): string {
  return `${edge.from}->${edge.to}`
}

/** Build the display label for a loop node. */
export function loopLabel(header: string, iterations?: number): string {
  const text = header.replace(/\s+/g, ' ').trim()
  const base = text ? `loop: ${text}` : 'loop'
  return iterations != null ? `${base} x${iterations}` : base
}

/**
 * Build edges from an ordered list of nodes, handling parallel fan-out/fan-in,
 * conditional branches and loops.
 *
 * Loops follow the same flat shape as conditions: a loop node is followed by
 * `bodyCount` nodes that belong to its body. The last body node returns to the
 * loop node with a "back" edge, and the loop node exits to the node after the
 * body with a "done" edge.
 */
export function buildEdges(nodes: WorkflowNode[]): WorkflowEdge[] {
  const edges: WorkflowEdge[] = []

  // Build a set of node indices that are the last node in a then-branch
  // that returns — these should connect to End, not the next sequential node.
  const thenTerminals = new Set<number>()
  // Track ranges of then-branch nodes so we can suppress the automatic
  // edge from the last then-node to the next sequential node.
  const thenRanges: { start: number; end: number; returns: boolean }[] = []
  // For the last node of a then-branch followed by elif/else branches: how many
  // nodes to jump over when it rejoins the flow.
  const thenJumps = new Map<number, number>()
  // Index of the last body node for each loop, keyed by loop node index.
  const loopEnds = new Map<number, number>()
  // The block of each try node, for errors thrown inside it (DV-47).
  const tryBlocks: Array<{ index: number; first: number; last: number }> = []
  // The finally blocks, with the block and catch clauses they cover (DV-60).
  const finallies: Array<{ first: number; last: number; finallyStart: number; finallyEnd: number }> = []
  // Last finally nodes that a return or throw passes through, so they also end the run.
  const finallyExits = new Set<number>()
  // Edges into a finally made by a return or throw, as opposed to the normal way out of the try.
  const exitEdgesIntoFinally = new Set<WorkflowEdge>()
  // Jumps that went into a finally, to be carried on from its last node, and the nodes they came from.
  const finallyJumps = new Map<string, { from: number; flow: { target: WorkflowNode; back: boolean }; label?: string }>()
  const jumpSources = new Set<string>()

  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].kind === 'condition' && nodes[i].thenExits) {
      // A guard clause has no then-branch nodes to track.
      continue
    } else if (nodes[i].kind === 'condition') {
      const thenCount = nodes[i].thenCount ?? 1
      const returns = nodes[i].thenReturns === true
      const rangeStart = i + 1
      const rangeEnd = i + thenCount // inclusive
      thenRanges.push({ start: rangeStart, end: rangeEnd, returns })
      if (returns) {
        thenTerminals.add(rangeEnd)
      } else if ((nodes[i].thenSkip ?? 0) > 0) {
        thenJumps.set(rangeEnd, nodes[i].thenSkip as number)
      }
    } else if (nodes[i].kind === 'loop') {
      const bodyCount = Math.max(nodes[i].bodyCount ?? 1, 1)
      loopEnds.set(i, Math.min(i + bodyCount, nodes.length - 1))
    } else if (nodes[i].kind === 'try') {
      // The nodes an error in the block can come from: the block, without a Python else clause.
      tryBlocks.push({ index: i, first: i + 1, last: i + Math.max(nodes[i].bodyCount ?? 1, 1) - (nodes[i].elseCount ?? 0) })
      if ((nodes[i].finallyCount ?? 0) > 0) {
        const clausesEnd = tryEnd(nodes, i)
        finallies.push({ first: i, last: clausesEnd, finallyStart: clausesEnd + 1, finallyEnd: Math.min(clausesEnd + (nodes[i].finallyCount as number), nodes.length - 1) })
      }
      // The try block and each catch clause carry on past the clauses after them, like a then-branch
      // past its elif and else clauses.
      const total = catchCount(nodes[i])
      let start = i + Math.max(nodes[i].bodyCount ?? 1, 1)
      if (total > 0) thenJumps.set(start, total)
      let remaining = total
      for (const clause of nodes[i].catches ?? []) {
        start += clause.count
        remaining -= clause.count
        if (clause.count > 0 && remaining > 0) thenJumps.set(start, remaining)
      }
    }
  }

  /** Whether a loop that starts before `before` has its body end at `index`. */
  const loopEndsAt = (index: number, before = Infinity): boolean => {
    for (const [loopIndex, endIndex] of loopEnds) if (endIndex === index && loopIndex < before) return true
    return false
  }

  /**
   * Follow rejoin jumps from the last node of a then-branch. When the target is
   * also the end of an enclosing then-branch, that branch's later clauses are
   * skipped too.
   */
  const jumpFrom = (index: number, before = Infinity): number => {
    let last = index
    // A loop body that ends here goes round again first. The loop is inside the branch that jumps,
    // since that branch has clauses past the loop's end.
    // Only a loop around the node the jump starts from counts: one inside a skipped clause doesn't.
    const bound = Math.min(before, index)
    while (thenJumps.has(last) && !loopEndsAt(last, bound)) last += thenJumps.get(last) as number
    return last
  }

  /**
   * Where control goes after the node at `index` finishes. Normally the next
   * node, but the last node of a loop body goes back to the innermost loop
   * header that ends there. `after` skips loops at or past `before`, so a loop
   * can ask for the target that follows its own body.
   */
  const flowAfter = (index: number, before = Infinity): { target: WorkflowNode; back: boolean } | undefined => {
    let innermostLoop = -1
    for (const [loopIndex, endIndex] of loopEnds) {
      if (endIndex === index && loopIndex < before && loopIndex > innermostLoop) {
        innermostLoop = loopIndex
      }
    }
    if (innermostLoop >= 0) return { target: nodes[innermostLoop], back: true }
    const next = nodes[index + 1]
    return next ? { target: next, back: false } : undefined
  }

  /**
   * Whether the node at `index` is the last node of a loop body that sits inside a then-branch
   * ending at the same node. The loop goes round again before the branch returns, so the node
   * goes back to the loop header, not to End (DV-29).
   */
  const endsLoopInsideBranch = (index: number): boolean => {
    const range = thenRanges.find((candidate) => candidate.end === index && candidate.returns)
    if (!range) return false
    for (const [loopIndex, endIndex] of loopEnds) {
      if (endIndex === index && loopIndex >= range.start) return true
    }
    return false
  }

  /**
   * Where control goes after the node at `index`, past the later clauses of the branches it ends.
   * When that lands on the end of a then-branch that returns, the run ends.
   */
  const onward = (index: number): { target: WorkflowNode; back: boolean } | undefined => {
    const last = jumpFrom(index)
    // The run ends there only when the branch that returns encloses this node. A later clause of the
    // same chain that returns doesn't end the clause this node is in.
    const enclosingReturn = thenRanges.some((range) => range.returns && range.end === last && range.start <= index)
    if (last !== index && enclosingReturn && endNode && !endsLoopInsideBranch(last)) return { target: endNode, back: false }
    return flowAfter(last, last === index ? Infinity : index)
  }

  /** Whether a loop that starts before `loopIndex` ends at `bodyEnd` too, so the branch goes round it. */
  const enclosesLoopEnd = (loopIndex: number, bodyEnd: number): boolean => {
    for (const [other, endIndex] of loopEnds) if (other < loopIndex && endIndex === bodyEnd) return true
    return false
  }

  /** The innermost loop whose body holds the node at `index`, or -1. */
  const enclosingLoop = (index: number): number => {
    let innermost = -1
    for (const [loopIndex, endIndex] of loopEnds) {
      if (loopIndex < index && endIndex >= index && loopIndex > innermost) innermost = loopIndex
    }
    return innermost
  }

  /** Where a `continue` or `break` at `index` goes, or undefined outside a loop. */
  /** Where a loop goes when it's done, the same for its done edge and for a break out of it. */
  const loopDone = (loop: number): { target: WorkflowNode; back: boolean } | undefined => {
    const node = nodes[loop]
    if (node.doneJump) return jumpTarget(loop, node.doneJump, node.jumpDepth)
    if (node.doneExits && endNode) return { target: endNode, back: false }
    // A loop that ends a branch with later clauses skips them when it's done.
    const bodyEnd = jumpFrom(loopEnds.get(loop) ?? loop + 1, loop)
    // A loop that ends a branch that returns ends the run when it's done.
    // Only a branch around the loop counts: one that returns inside the body goes round the loop.
    const enclosingReturn = thenRanges.some((range) => range.returns && range.end === bodyEnd && range.start <= loop)
    if (enclosingReturn && endNode && !enclosesLoopEnd(loop, bodyEnd)) return { target: endNode, back: false }
    return flowAfter(bodyEnd, loop)
  }

  const jumpTarget = (index: number, jump: 'continue' | 'break', depth = 0, breaksSwitch?: boolean): { target: WorkflowNode; back: boolean } | undefined => {
    if (jump === 'break' && (breaksSwitch ?? nodes[index]?.breaksSwitch)) {
      // Leave the breakable region around this node (a switch or a labeled block), or `depth` more
      // out: go where the whole region goes on to.
      // The regions that start at a node, inner to outer, as the index of their last node.
      const regionEnds = (k: number): number[] => {
        const first = nodes[k].breakSpan !== undefined ? Math.min(k + (nodes[k].breakSpan as number), nodes.length - 1) : unitEnd(nodes, k)
        return [first, ...(nodes[k].outerBreakSpans ?? []).map((span) => Math.min(k + span, nodes.length - 1))]
      }
      let found: { head: number; end: number } | undefined
      let levels = depth
      // A region may start at the node that leaves it.
      search: for (let k = index; k >= 0; k--) {
        if (!nodes[k].breakable) continue
        for (const end of regionEnds(k)) {
          if (end < index) continue
          if (levels === 0) { found = { head: k, end }; break search }
          levels--
        }
      }
      if (found) {
        const last = jumpFrom(found.end, found.head)
        return flowAfter(last, found.head) ?? (endNode ? { target: endNode, back: false } : undefined)
      }
    }
    let loop = enclosingLoop(index)
    // A labeled jump to an outer loop climbs one enclosing loop per level (DV-52).
    for (let level = 0; level < depth && loop >= 0; level++) loop = enclosingLoop(loop)
    if (loop < 0) return undefined
    const flow = jump === 'continue'
      ? { target: nodes[loop], back: true }
      : loopDone(loop) ?? (endNode ? { target: endNode, back: false } : undefined)
    // A jump out of a try with a finally, inside the loop, goes through the finally first (DV-60).
    let cover: (typeof finallies)[number] | undefined
    for (const f of finallies) if (f.first > loop && f.first <= index && index <= f.last && (!cover || f.first > cover.first)) cover = f
    if (!cover || !flow || !nodes[cover.finallyStart]) return flow
    finallyJumps.set(`${cover.finallyEnd}|${flow.target.id}`, { from: cover.finallyEnd, flow, label: jump === 'break' ? 'break' : undefined })
    jumpSources.add(nodes[index].id)
    return { target: nodes[cover.finallyStart], back: false }
  }

  const pushFlowEdge = (from: WorkflowNode, flow: { target: WorkflowNode; back: boolean } | undefined, label?: string) => {
    if (!flow) return
    const edge: WorkflowEdge = { from: from.id, to: flow.target.id }
    if (label) edge.label = label
    if (flow.back) {
      edge.style = 'back'
      edge.label = edge.label ?? 'next'
    }
    edges.push(edge)
  }

  // Find the End node
  const endNode = nodes.find((n) => n.kind === 'end')

  /**
   * Where a branch that ends the run at `index` goes: End, or for a `throw` inside a try block, the
   * innermost try's catch clauses (DV-47).
   */
  const endFrom = (from: WorkflowNode, index: number, label?: string): void => {
    if (from.throws) {
      let innermost: { index: number } | undefined
      for (const block of tryBlocks) {
        // A try with only a finally catches nothing: the error goes on, through the finally (DV-60).
        if (!(nodes[block.index].catches?.length)) continue
        if (block.first <= index && index <= block.last && (!innermost || block.index > innermost.index)) innermost = block
      }
      if (innermost) {
        const edge: WorkflowEdge = { from: from.id, to: nodes[innermost.index].id, toError: true }
        if (label) edge.label = label
        edges.push(edge)
        return
      }
    }
    // A return or throw inside a try with a finally goes through the finally first (DV-60).
    let cover: (typeof finallies)[number] | undefined
    for (const f of finallies) if (f.first <= index && index <= f.last && (!cover || f.first > cover.first)) cover = f
    if (cover && nodes[cover.finallyStart]) {
      const edge: WorkflowEdge = { from: from.id, to: nodes[cover.finallyStart].id }
      if (label) edge.label = label
      edges.push(edge)
      finallyExits.add(cover.finallyEnd)
      exitEdgesIntoFinally.add(edge)
      return
    }
    if (!endNode) return
    const edge: WorkflowEdge = { from: from.id, to: endNode.id }
    if (label) edge.label = label
    edges.push(edge)
  }

  for (let i = 0; i < nodes.length - 1; i++) {
    const current = nodes[i]
    const next = nodes[i + 1]

    if (hasBranchLayout(current)) {
      // Fan out from parallel node to each branch start
      // A fan-out that ends its branch goes to End, or to the loop its continue or break names.
      const ends = thenTerminals.has(i) || current.exits === true
      const fanJump = ends && current.loopJump ? jumpTarget(i, current.loopJump, current.jumpDepth) : undefined
      const fanIn = fanJump ?? (ends && endNode
        ? { target: endNode, back: false }
        : onward(i))
      for (const branch of current.branches ?? []) {
        if (branch.nodes.length > 0) {
          // Skip edge label when it matches the target node label (avoids redundancy)
          const firstNode = branch.nodes[0]
          const edgeLabel = firstNode.label === branch.name ? undefined : branch.name
          edges.push({ from: current.id, to: firstNode.id, label: edgeLabel })
          // A branch's own conditions, loops and tries are drawn as at the top level. Where the branch
          // ends (its last node, or a return or an error that leaves the branch function), it goes
          // on to the fan-in.
          const branchEnd: WorkflowNode = { id: `${current.id}__branch_end`, kind: 'end', label: 'End' }
          for (const edge of buildEdges([...branch.nodes, branchEnd])) {
            if (edge.to === branchEnd.id) pushFlowEdge({ id: edge.from } as WorkflowNode, fanIn, edge.label ?? (fanJump && current.loopJump === 'break' ? 'break' : undefined))
            else edges.push(edge)
          }
        }
      }
    } else if (current.kind === 'loop') {
      // Enter the body, and exit to whatever follows it
      edges.push({ from: current.id, to: next.id })
      // The done edge goes where a break out of the loop goes (loopDone). A loop that ends the run
      // because of a throw inside a try goes to the catch.
      if (current.doneExits && !current.doneJump) endFrom(current, i, 'done')
      else pushFlowEdge(current, loopDone(i), 'done')
    } else if (current.kind === 'condition' && current.thenExits) {
      // Guard clause: "yes" ends the run, "no" carries on. At the end of a then-branch
      // that returns, carrying on also ends the run. A guard that continues or breaks a loop
      // jumps there instead of ending the run.
      const jump = current.loopJump ? jumpTarget(i, current.loopJump, current.jumpDepth) : undefined
      const elseJump = current.elseJump ? jumpTarget(i, current.elseJump, current.jumpDepth) : undefined
      if (jump) pushFlowEdge(current, jump, 'yes')
      else endFrom(current, i, 'yes')
      if (elseJump) {
        pushFlowEdge(current, elseJump, 'no')
      } else if (current.elseReturns) {
        endFrom({ ...current, throws: current.elseThrows === true }, i, 'no')
      } else if (thenTerminals.has(i) && endNode && !endsLoopInsideBranch(i)) {
        // At the end of a then-branch that returns, carrying on ends the run too, unless the guard
        // ends a loop body inside that branch: then the loop goes round again.
        edges.push({ from: current.id, to: endNode.id, label: 'no' })
      } else {
        pushFlowEdge(current, flowAfter(jumpFrom(i), i), 'no')
      }
    } else if (current.kind === 'condition') {
      const thenCount = current.thenCount ?? 1
      // "yes" edge → first then-branch node
      edges.push({ from: current.id, to: next.id, label: 'yes' })
      // "no" edge → skip past then-branch (or back to the loop header when
      // the then-branch is the end of a loop body)
      // A condition with later elif/else clauses continues into them. Otherwise it
      // may sit at the end of an enclosing branch, whose later clauses are skipped.
      const noFrom = (current.thenSkip ?? 0) > 0 ? i + thenCount : jumpFrom(i + thenCount, i)
      const elseJump = current.elseJump ? jumpTarget(i, current.elseJump, current.jumpDepth) : undefined
      if (elseJump) {
        pushFlowEdge(current, elseJump, 'no')
      } else if (current.elseReturns) {
        endFrom({ ...current, throws: current.elseThrows === true }, i, 'no')
      } else {
        // Only loops that enclose this condition send the "no" path back to a loop header. A loop
        // inside the then-branch is skipped along with it.
        pushFlowEdge(current, flowAfter(noFrom, i), 'no')
      }
    } else if (current.kind === 'try') {
      // Into the try block. Every catch clause is an error edge from the try as a whole, since any
      // operation in the block can fail into it (DV-38).
      edges.push({ from: current.id, to: next.id })
      const end = tryEnd(nodes, i)
      let start = i + Math.max(current.bodyCount ?? 1, 1) + 1
      for (const clause of current.catches ?? []) {
        if (clause.count > 0) {
          edges.push({ from: current.id, to: nodes[start].id, label: clause.label })
        } else if (clause.loopJump && jumpTarget(i, clause.loopJump, clause.jumpDepth, clause.breaksSwitch)) {
          pushFlowEdge(current, jumpTarget(i, clause.loopJump, clause.jumpDepth, clause.breaksSwitch), clause.label)
        } else if (clause.exits || (thenTerminals.has(end) && !endsLoopInsideBranch(end))) {
          // The catch rethrows or returns, or the try ends a branch that returns. A rethrow inside an
          // outer try block goes to that try's catches.
          endFrom({ ...current, throws: clause.throws === true }, i, clause.label)
        } else {
          // The catch handles the error and the run carries on after the try.
          const after = jumpFrom(end, i)
          const flow = after !== end && thenTerminals.has(after) && endNode && !enclosesLoopEnd(i, after)
            ? { target: endNode, back: false }
            : flowAfter(after, i) ?? (endNode ? { target: endNode, back: false } : undefined)
          pushFlowEdge(current, flow, clause.label)
        }
        start += clause.count
      }
    } else if ((thenTerminals.has(i) || current.exits === true) && current.loopJump && jumpTarget(i, current.loopJump, current.jumpDepth)) {
      // The branch this node ends continues or breaks a loop
      pushFlowEdge(current, jumpTarget(i, current.loopJump, current.jumpDepth), current.loopJump === 'break' ? 'break' : undefined)
    } else if ((thenTerminals.has(i) || current.exits === true) && !endsLoopInsideBranch(i)) {
      // Last node in a then-branch that returns: connect to End, or to the catch for a throw in a try
      endFrom(current, i)
    } else {
      pushFlowEdge(current, onward(i))
    }
  }

  // A jump that went through a finally carries on from its last node (DV-60).
  for (const { from, flow, label } of finallyJumps.values()) {
    if (!edges.some((edge) => edge.from === nodes[from].id && edge.to === flow.target.id)) pushFlowEdge(nodes[from], flow, label)
  }
  // A finally that a return or throw went through ends the run after it too (DV-60). When every way
  // into it is a return or throw, it doesn't go on to what follows the try.
  for (const f of finallies) {
    const jumpedThrough = [...finallyJumps.values()].filter((jump) => jump.from === f.finallyEnd)
    if (!finallyExits.has(f.finallyEnd) && jumpedThrough.length === 0) continue
    const last = nodes[f.finallyEnd]
    if (!last || !endNode || last.id === endNode.id) continue
    const into = edges.filter((edge) => edge.to === nodes[f.finallyStart].id)
    if (into.length > 0 && into.every((edge) => exitEdgesIntoFinally.has(edge) || jumpSources.has(edge.from))) {
      // Only returns, throws and jumps reach it: keep just their ways on.
      const keep = new Set([endNode.id, ...jumpedThrough.map((jump) => jump.flow.target.id)])
      for (let k = edges.length - 1; k >= 0; k--) if (edges[k].from === last.id && !keep.has(edges[k].to)) edges.splice(k, 1)
    }
    if (finallyExits.has(f.finallyEnd) && !edges.some((edge) => edge.from === last.id && edge.to === endNode.id)) edges.push({ from: last.id, to: endNode.id })
  }

  // The last node has no node after it. At the top level it's End. In a child context, a branch
  // or a loop body read on its own, it can end a loop body, and then it goes back to the loop.
  const lastIndex = nodes.length - 1
  if (lastIndex >= 0 && nodes[lastIndex].kind !== 'end') {
    const back = flowAfter(lastIndex)
    if (back?.back) pushFlowEdge(nodes[lastIndex], back)
  }

  return edges
}

/**
 * Map a step semantics name from any SDK to the name shown on a node.
 * The SDKs renamed `AtMostOncePerRetry` to `AtMostOnce` and `AtLeastOncePerRetry` to
 * `AtLeastOnce` (and added `AtLeastOnceAsync`), keeping the old names as deprecated
 * aliases. `AT_MOST_ONCE_PER_RETRY`, `at_most_once` and `AtMostOnce` all give
 * "AtMostOncePerRetry". The default, at least once, gives undefined.
 */
export function normalizeStepSemantics(raw: string | undefined): string | undefined {
  const key = raw?.split('.').pop()?.replace(/[^a-z]/gi, '').toLowerCase()
  if (key === 'atmostonce' || key === 'atmostonceperretry') return 'AtMostOncePerRetry'
  if (key === 'atleastonceasync') return 'AtLeastOnceAsync'
  return undefined
}

/** Handler-level defaults that apply to every step that sets none of its own. */
export interface HandlerDefaults {
  /** Raw step semantics name, in any SDK's spelling. */
  stepSemantics?: string
  /** Label of the default retry strategy, stored on each step that inherits it. */
  retryStrategy?: string
}

/**
 * Apply handler-level defaults to the step nodes that set no value of their own, at any depth
 * (child contexts, retry blocks, parallel branches, map bodies). Every parser calls this once
 * after it builds its nodes, with or without defaults, because it also strips the internal
 * `semanticsExplicit` and `retryExplicit` markers.
 */
export function applyHandlerDefaults(nodes: WorkflowNode[], defaults: HandlerDefaults = {}): void {
  const semantics = normalizeStepSemantics(defaults.stepSemantics)
  const visit = (list: WorkflowNode[]): void => {
    for (const node of list) {
      if (node.kind === 'step') {
        if (semantics && node.stepSemantics === undefined && !node.semanticsExplicit) node.stepSemantics = semantics
        if (defaults.retryStrategy && node.retryStrategy === undefined && !node.retryExplicit) node.retryStrategy = defaults.retryStrategy
      }
      delete node.semanticsExplicit
      delete node.retryExplicit
      if (node.children) visit(node.children)
      for (const branch of node.branches ?? []) visit(branch.nodes)
    }
  }
  visit(nodes)
}
