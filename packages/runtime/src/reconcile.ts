/**
 * Matches the operations of a deployed run to the nodes of a parsed workflow
 * graph, and works out which edges the run followed.
 *
 * Matching goes container by container. Run operations under a parallel are
 * matched against that parallel's branches, operations inside a child context
 * against its children, and so on. Within one container, an operation matches
 * a static node of the same kind with the same name. A "?" in a static name
 * stands for any text, so "process-?" matches "process-42". Unnamed operations
 * match the next unnamed static node of their kind, in order.
 */

import { buildEdges, COMBINATOR_KINDS, edgeKey, isUnnamed } from '@durable-viz/core'
import type { NodeKind, OverlayNode, RunOverlay, WorkflowBranch, WorkflowEdge, WorkflowGraph, WorkflowNode } from '@durable-viz/core'
import { sumBatchFailures } from './batch.js'
import { isExecutionActive } from './fold.js'
import type { RunKind, RunNode, RunStatus, RunTree } from './types.js'

/** Run kinds each static node kind can match. */
const MATCHING_KINDS: Partial<Record<NodeKind, RunKind[]>> = {
  step: ['step'],
  invoke: ['invoke'],
  parallel: ['parallel'],
  map: ['map'],
  wait: ['wait'],
  waitForCallback: ['waitForCallback'],
  createCallback: ['callback'],
  waitForCondition: ['waitForCondition', 'step'],
  runInChildContext: ['context'],
  withRetry: ['context'],
  // The extensions' jobs: A single call or a session job is recorded as a wait for callback
  // (see runKindsFor), and a session as a child context.
  microvm: ['waitForCallback', 'context'],
  agentcore: ['waitForCallback', 'context'],
  // Combinators from the SDKs (context.promise.* in JavaScript, Go's All and its relatives, Rust's
  // try_join_all and its relatives) record a child context named after the call. A combinator the
  // parser marks noOperation (Promise.all, DurableFuture.allOf, Task.WhenAll, join!) records nothing.
  promiseAll: ['context'],
  promiseAny: ['context'],
  promiseRace: ['context'],
  promiseAllSettled: ['context'],
}

/** Static nodes whose operations run in the enclosing context instead of their own. */
const TRANSPARENT_KINDS = new Set<NodeKind>(['promiseAll', 'promiseAny', 'promiseRace', 'promiseAllSettled'])

const SEVERITY: Array<RunStatus> = [
  'failed', 'timedOut', 'stopped', 'callback', 'running', 'retrying', 'waiting', 'cancelled', 'succeeded',
]

interface Candidate {
  node: WorkflowNode
  /** Position in the container, for ordered matching. */
  order: number
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+^${}()|[\]\\]/g, '\\$&')
}

/** Names a static node can go by: Its label, the label without a "kind: " prefix, and an invoke's target. */
function staticNames(node: WorkflowNode): string[] {
  const names = [node.label]
  const prefixed = node.label.match(/^[a-zA-Z ]+:\s+(.+)$/)
  if (prefixed) names.push(prefixed[1])
  if (node.target) names.push(node.target)
  return names
}

function nameMatches(pattern: string, name: string): boolean {
  if (!pattern.includes('?')) return pattern === name
  const regex = new RegExp(`^${pattern.split('?').map(escapeRegExp).join('.+')}$`)
  return regex.test(name)
}

/**
 * Run kinds a static node can match. An AgentCore session is a child context. A single
 * AgentCore call or session job is recorded as a wait for callback: it waits for the
 * worker's callback, with a custom subtype. The MicroVM extension is built the same way.
 */
function runKindsFor(node: WorkflowNode): RunKind[] | undefined {
  if (node.noOperation) return undefined
  if ((node.kind === 'microvm' || node.kind === 'agentcore') && node.subType?.endsWith('Session')) return ['context']
  return MATCHING_KINDS[node.kind]
}

function staticMatchesRun(node: WorkflowNode, run: RunNode): boolean {
  if (!runKindsFor(node)?.includes(run.kind)) return false
  if (run.name === undefined) return isUnnamed(node)
  // Go and Rust run each retry attempt in its own context, named "<block>-attempt-<n>".
  const name = node.kind === 'withRetry' ? run.name.replace(/-attempt-\d+$/, '') : run.name
  return staticNames(node).some((candidate) => nameMatches(candidate, name))
}

/**
 * The static operations that share one run context. Conditions and loops are
 * flat markers in the node list and hold no operations themselves. FLAT
 * containers run their operations in the enclosing context, so theirs are
 * added here too.
 */
function scopeCandidates(nodes: WorkflowNode[]): Candidate[] {
  const candidates: Candidate[] = []
  const visit = (list: WorkflowNode[]) => {
    for (const node of list) {
      if (node.kind === 'condition' || node.kind === 'loop' || node.kind === 'try' || node.kind === 'start' || node.kind === 'end') continue
      if (TRANSPARENT_KINDS.has(node.kind)) {
        candidates.push({ node, order: candidates.length })
        for (const branch of node.branches ?? []) visit(branch.nodes)
        visit(node.children ?? [])
        continue
      }
      candidates.push({ node, order: candidates.length })
      if (node.nestingType === 'FLAT' && (node.kind === 'runInChildContext' || node.kind === 'withRetry')) {
        visit(node.children ?? [])
      }
    }
  }
  visit(nodes)
  return candidates
}

/**
 * An operation the MicroVM and AgentCore extensions create for their own bookkeeping, named
 * `<call>.session`, `.launch`, `.callback`, `.request`, `.stop` or `.terminate`. The diagram
 * shows the user-level call, so these match nothing and are not listed as missing from the source.
 */
function isExtensionInternal(child: RunNode, parent: RunNode): boolean {
  return parent.name !== undefined
    && child.name !== undefined
    && /^(session|launch|callback|request|stop|terminate)$/.test(child.name.slice(parent.name.length + 1))
    && child.name.startsWith(`${parent.name}.`)
}

class Matcher {
  readonly matches = new Map<string, RunNode[]>()
  readonly unmatched: RunNode[] = []

  record(node: WorkflowNode, run: RunNode): void {
    const list = this.matches.get(node.id) ?? []
    list.push(run)
    this.matches.set(node.id, list)
  }

  /** Match a run context's children against the static nodes of the same context. */
  matchScope(runs: RunNode[], nodes: WorkflowNode[]): void {
    const candidates = scopeCandidates(nodes)
    let cursor = 0
    for (const run of runs) {
      // Search forward from the last match first, then from the start for loop iterations.
      const ordered = [...candidates.slice(cursor), ...candidates.slice(0, cursor)]
      const match = ordered.find((candidate) => staticMatchesRun(candidate.node, run))
      if (!match) {
        this.unmatched.push(run, ...this.unmatchedBelow(run))
        continue
      }
      cursor = match.order + 1
      this.record(match.node, run)
      this.matchChildren(match.node, run)
    }
  }

  private unmatchedBelow(run: RunNode): RunNode[] {
    if (run.kind === 'waitForCallback' || run.kind === 'waitForCondition') return []
    return run.children.flatMap((child) => [child, ...this.unmatchedBelow(child)])
  }

  private matchChildren(node: WorkflowNode, run: RunNode): void {
    // The callback and submitter step inside a wait for callback are SDK internals.
    if (run.kind === 'waitForCallback' || run.kind === 'waitForCondition') return

    if (node.kind === 'parallel' || node.kind === 'map') {
      const branches = node.branches ?? []
      const direct: RunNode[] = []
      for (const child of run.children) {
        if (child.kind === 'branch' || child.kind === 'iteration') {
          // NESTED: Each branch or item has its own context. Parallel branches match by
          // name, map items (and unnamed branches) by the single dynamic branch.
          const branch = branches.find((candidate) => child.name !== undefined && nameMatches(candidate.name, child.name))
            ?? branches.find((candidate) => candidate.dynamic)
            ?? (branches.length === 1 ? branches[0] : undefined)
          const placeholder = branch && isPlaceholderBranch(branch)
          if (placeholder && child.children.length === 0) {
            // A branch with no durable calls is drawn as one node named after the branch.
            this.record(branch.nodes[0], child)
          } else if (branch) this.matchScope(child.children, branch.nodes)
          else this.unmatched.push(...child.children.flatMap((grandchild) => [grandchild, ...this.unmatchedBelow(grandchild)]))
        } else {
          direct.push(child)
        }
      }
      // FLAT: Operations sit directly under the parallel or map.
      if (direct.length > 0) this.matchScope(direct, branches.flatMap((branch) => branch.nodes))
      return
    }

    if (COMBINATOR_KINDS.has(node.kind)) {
      // Most combinators only wait: Their operations are siblings in the enclosing context, matched
      // there through scopeCandidates. Go's Select runs its branches in its own context, one child
      // context per branch, named after it.
      for (const child of run.children) {
        const branch = child.kind === 'context' && child.name !== undefined
          ? node.branches?.find((candidate) => nameMatches(candidate.name, child.name as string))
          : undefined
        if (branch) this.matchScope(child.children, branch.nodes)
        else this.unmatched.push(child, ...this.unmatchedBelow(child))
      }
      return
    }

    if (node.kind === 'microvm' || node.kind === 'agentcore') {
      // A session holds the handler's operations and one context per job. A single job holds only internals.
      this.matchScope(run.children.filter((child) => !isExtensionInternal(child, run)), node.children ?? [])
      return
    }

    if (node.kind === 'withRetry' && node.children?.length) {
      // Rust runs each attempt of a retry block in a child context of the block, named "attempt-<n>"
      // (DV-76). The attempt's operations are the block's. The attempt isn't another run of the block,
      // which already counts once (DV-80): a retried attempt shows as its operations running again.
      const isAttempt = (child: RunNode) => child.kind === 'context' && child.name !== undefined && /^attempt-\d+$/.test(child.name)
      for (const attempt of run.children.filter(isAttempt)) this.matchScope(attempt.children, node.children)
      this.matchScope(run.children.filter((child) => !isAttempt(child)), node.children)
      return
    }

    if (node.children?.length) this.matchScope(run.children, node.children)
  }
}

/** A branch the parser drew as a single step named after the branch, because it found no durable calls in it. */
function isPlaceholderBranch(branch: WorkflowBranch): boolean {
  return branch.nodes.length === 1 && branch.nodes[0].kind === 'step' && branch.nodes[0].label === branch.name
}

function durationMs(run: RunNode): number | undefined {
  if (!run.startedAt || !run.endedAt) return undefined
  return Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
}

function worstStatus(runs: RunNode[]): RunStatus {
  return SEVERITY.find((status) => runs.some((run) => run.status === status)) ?? 'succeeded'
}

function overlayNode(runs: RunNode[]): OverlayNode {
  const durations = runs.map(durationMs).filter((value): value is number => value !== undefined)
  const failed = [...runs].reverse().find((run) => run.error?.message)
  const failures = sumBatchFailures(runs)
  return {
    ...(failures && { batchFailures: failures }),
    runIds: runs.map((run) => run.id),
    status: worstStatus(runs),
    attempts: runs.reduce((total, run) => total + run.attempts.length, 0),
    durationMs: durations.length > 0 ? durations.reduce((total, value) => total + value, 0) : undefined,
    error: failed?.error?.message,
  }
}

const ACTIVE: RunStatus[] = ['running', 'retrying', 'waiting', 'callback']

/**
 * The status of a combinator that left no operation, from the operations it waits on.
 * promise.all fails when one fails, promise.allSettled waits for every one, promise.any
 * succeeds with the first success, and promise.race finishes with the first to finish.
 * The history doesn't say which operation a race or any resolved with, so a race with a
 * success and a failure counts as succeeded.
 */
function combinatorOverlay(kind: NodeKind, members: RunNode[]): OverlayNode {
  const active = members.filter((run) => ACTIVE.includes(run.status))
  const succeeded = members.filter((run) => run.status === 'succeeded')
  const settledBad = members.filter((run) => !ACTIVE.includes(run.status) && run.status !== 'succeeded')
  let status: RunStatus
  if (kind === 'promiseAny' || kind === 'promiseRace') {
    status = succeeded.length > 0 ? 'succeeded' : active.length > 0 ? worstStatus(active) : worstStatus(members)
  } else if (kind === 'promiseAllSettled') {
    status = active.length > 0 ? worstStatus(active) : 'succeeded'
  } else {
    status = settledBad.length > 0 ? worstStatus(settledBad) : active.length > 0 ? worstStatus(active) : 'succeeded'
  }
  const durations = members.map(durationMs).filter((value): value is number => value !== undefined)
  const failed = status !== 'succeeded' ? [...members].reverse().find((run) => run.error?.message) : undefined
  return {
    runIds: [],
    status,
    attempts: 0,
    // The operations run at the same time, so the longest one is the nearest to the combinator's own time.
    durationMs: durations.length > 0 ? Math.max(...durations) : undefined,
    error: failed?.error?.message,
  }
}

/** Every node in the graph, including those inside branches and children. */
function allNodes(nodes: WorkflowNode[]): WorkflowNode[] {
  return nodes.flatMap((node) => [
    node,
    ...allNodes(node.children ?? []),
    ...(node.branches ?? []).flatMap((branch) => allNodes(branch.nodes)),
  ])
}

/**
 * Which edges the run followed. An operation node counts as reached when it
 * ran. Start is always reached, and a condition, loop or End is reached when
 * any edge into it comes from a reached node.
 *
 * A condition's "yes" edge is taken when its first then-node ran. Its "no"
 * edge is taken when the node it leads to ran more often than the "yes"
 * target, which also covers a condition inside a loop that went both ways.
 */
function takenEdges(
  graph: WorkflowGraph,
  runCount: (node: WorkflowNode) => number,
  finished: boolean,
  unfinished: (node: WorkflowNode) => boolean = () => false,
  failed: (node: WorkflowNode) => boolean = () => false,
  failedRun = false,
): string[] {
  const hasRunInside = (node: WorkflowNode): boolean =>
    allNodes(node.children ?? []).some((child) => runCount(child) > 0)
    || (COMBINATOR_KINDS.has(node.kind) && allNodes((node.branches ?? []).flatMap((branch) => branch.nodes)).some((inner) => runCount(inner) > 0))
  const edges = graph.edges.length > 0 ? graph.edges : buildEdges(graph.nodes)
  const byId = new Map(allNodes(graph.nodes).map((node) => [node.id, node]))
  const isControl = (node: WorkflowNode) => ['start', 'end', 'condition', 'loop', 'try'].includes(node.kind)
  // The operations in each try block, by try id, and the try whose block holds each operation (DV-38).
  const tryBlocks = new Map<string, WorkflowNode[]>()
  const blockOf = new Map<string, string>()
  // For an operation inside a try block's operation, such as a combinator's member, that operation.
  const blockOwner = new Map<string, WorkflowNode>()
  // Keys of the error edges into the first operation of a catch clause.
  const catchEntries = new Set<string>()
  const collectTries = (list: WorkflowNode[]) => {
    list.forEach((node, index) => {
      if (node.kind === 'try') {
        // The nodes an error can come from: the block without a Python else clause (DV-49).
        const block = list.slice(index + 1, index + 1 + Math.max((node.bodyCount ?? 1) - (node.elseCount ?? 0), 1))
        tryBlocks.set(node.id, allNodes(block))
        for (const member of block) {
          blockOf.set(member.id, node.id)
          // The operations inside a block operation (a combinator's or parallel's branches) leave it
          // by its fan-in edges, so they answer to it.
          for (const inner of allNodes([member]).slice(1)) blockOwner.set(inner.id, member)
        }
        let start = index + 1 + Math.max(node.bodyCount ?? 1, 1)
        for (const clause of node.catches ?? []) {
          if (clause.count > 0 && list[start]) catchEntries.add(edgeKey({ from: node.id, to: list[start].id }))
          start += clause.count
        }
      }
      collectTries(node.children ?? [])
      for (const branch of node.branches ?? []) collectTries(branch.nodes)
    })
  }
  collectTries(graph.nodes)
  // Whether an operation in the try block failed, so the run went to a catch.
  const blockFailed = (tryId: string) => (tryBlocks.get(tryId) ?? []).some((node) => !isControl(node) && failed(node))
  // An error edge from a try: the way into a catch clause, or past or out of the try for a clause with no durable work.
  const isErrorEdge = (edge: { from: string; label?: string }) => byId.get(edge.from)?.kind === 'try' && edge.label !== undefined
  // Whether a catch clause of the try ran: its first operation did.
  const catchRanFor = (tryId: string) => edges.some((candidate) => candidate.from === tryId && catchEntries.has(edgeKey(candidate)) && (runCount(byId.get(candidate.to) as WorkflowNode) > 0 || hasRunInside(byId.get(candidate.to) as WorkflowNode)))
  const reached = new Set<string>()
  const ranItself = (node: WorkflowNode) => !isControl(node) && (runCount(node) > 0 || hasRunInside(node))

  for (const node of byId.values()) {
    if (node.kind === 'start' || ranItself(node)) reached.add(node.id)
  }
  // What ran after this node: 'ran' if an operation past it ran, 'none' if nothing past it
  // is an operation, else 'notRun'. A condition leaves no history of its own, so a branch
  // into one is taken only if something past it ran, or nothing past it could have.
  const next = new Map<string, string[]>()
  for (const edge of edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to])
  const after = (id: string): 'ran' | 'notRun' | 'none' => {
    const seen = new Set<string>([id])
    const queue = [...(next.get(id) ?? [])]
    let operations = false
    while (queue.length > 0) {
      const current = queue.shift() as string
      if (seen.has(current)) continue
      seen.add(current)
      const node = byId.get(current)
      if (node && !isControl(node)) {
        if (ranItself(node)) return 'ran'
        operations = true
      }
      queue.push(...(next.get(current) ?? []))
    }
    return operations ? 'notRun' : 'none'
  }
  // The first operation of a try block, for a try node: the try leaves no history of its own.
  const throughTry = (node: WorkflowNode | undefined): WorkflowNode | undefined => {
    let current = node
    const seen = new Set<string>()
    while (current?.kind === 'try' && !seen.has(current.id)) {
      seen.add(current.id)
      const into = edges.find((candidate) => candidate.from === current!.id && candidate.label === undefined)
      current = into ? byId.get(into.to) : undefined
    }
    return current
  }
  // How often an operation ran, or 1 for a container with something run inside it.
  const opCount = (node: WorkflowNode) => runCount(node) || (hasRunInside(node) ? 1 : 0)
  // Operations reachable from a node by forward edges (no loop back edges).
  const operationsAfter = (id: string): WorkflowNode[] => {
    const seen = new Set<string>([id])
    const queue = [id]
    const found: WorkflowNode[] = []
    while (queue.length > 0) {
      const current = queue.shift() as string
      for (const candidate of edges) {
        if (candidate.from !== current || candidate.style === 'back' || seen.has(candidate.to)) continue
        seen.add(candidate.to)
        queue.push(candidate.to)
        const node = byId.get(candidate.to)
        if (node && !isControl(node)) found.push(node)
      }
    }
    return found
  }
  /**
   * Whether a condition's "no" edge was taken. It was when what it leads to ran more often than the
   * "yes" side, which also covers a condition in a loop that went both ways. When it leads to another
   * condition, a loop or a try, which have no history, the operations only reachable that way count.
   * A "yes" side made only of control nodes leaves no evidence either way.
   */
  const noTaken = (edge: WorkflowEdge): boolean => {
    const yes = edges.find((candidate) => candidate.from === edge.from && candidate.label === 'yes')
    // A try has no history of its own: its first operation says whether the branch ran.
    const yesTarget = yes ? throughTry(byId.get(yes.to)) : undefined
    if (!yesTarget || isControl(yesTarget)) return true
    const yesCount = opCount(yesTarget)
    const noTarget = throughTry(byId.get(edge.to))
    if (!noTarget) return false
    if (!isControl(noTarget)) return opCount(noTarget) > yesCount
    if (noTarget.kind === 'end') return yesCount === 0
    const onYesSide = new Set([yesTarget.id, ...operationsAfter(yesTarget.id).map((node) => node.id)])
    const onlyNo = operationsAfter(noTarget.id).filter((node) => !onYesSide.has(node.id))
    if (yesCount === 0) return after(noTarget.id) === 'ran'
    return onlyNo.some((node) => opCount(node) > yesCount)
  }

  // Control nodes are reached through their predecessors. Repeat until nothing changes.
  let changed = true
  while (changed) {
    changed = false
    for (const edge of edges) {
      const target = byId.get(edge.to)
      if (!target || !isControl(target) || reached.has(target.id) || !reached.has(edge.from)) continue
      if (target.kind === 'end' && !finished) continue
      const source = byId.get(edge.from)
      // A run waiting on a callback, a wait or a running step hasn't got past it yet.
      if (source && !isControl(source) && unfinished(source)) continue
      if (source?.kind === 'condition' && target.kind !== 'end' && after(target.id) === 'notRun') continue
      if (isErrorEdge(edge) && !blockFailed(edge.from) && !edges.some((candidate) => candidate.toError && candidate.to === edge.from && reached.has(candidate.from))) continue
      if (source?.kind === 'condition' && edge.label === 'no' && target.kind !== 'end' && !noTaken(edge)) continue
      reached.add(target.id)
      changed = true
    }
  }

  const count = (id: string) => {
    const node = byId.get(id)
    if (!node) return 0
    if (isControl(node)) return reached.has(id) ? 1 : 0
    return runCount(node) || (hasRunInside(node) ? 1 : 0)
  }

  const taken: string[] = []
  // Edges inside child contexts and retry blocks, drawn from the container to its first
  // child and then between children. Taken when both ends ran.
  for (const container of byId.values()) {
    if (!container.children?.length) continue
    const inner = [{ from: container.id, to: container.children[0].id }, ...buildEdges(container.children)]
    for (const edge of inner) {
      const from = byId.get(edge.from)
      const to = byId.get(edge.to)
      if (!from || !to) continue
      const ran = (node: WorkflowNode) => isControl(node) || runCount(node) > 0 || hasRunInside(node)
      if (ran(from) && ran(to) && (reached.has(container.id) || hasRunInside(container))) taken.push(edgeKey(edge))
    }
  }
  /**
   * Whether an error thrown inside a try block (an edge marked toError, DV-47) was taken. A guard's
   * "yes" was, when the run didn't go on to its "no" side and something in a catch ran or the run
   * ended with an error. A branch that ends with a throw was, when its last operation ran.
   */
  const throwTaken = (edge: WorkflowEdge): boolean => {
    if (!edge.toError || !reached.has(edge.from)) return false
    const source = byId.get(edge.from)
    if (!source) return false
    if (source.kind !== 'condition') return !isControl(source) && runCount(source) + (hasRunInside(source) ? 1 : 0) > 0 && !unfinished(source)
    const no = edges.find((candidate) => candidate.from === edge.from && candidate.label === 'no')
    const noTarget = no ? throughTry(byId.get(no.to)) : undefined
    if (noTarget && !isControl(noTarget) && count(noTarget.id) > 0) return false
    if (noTarget && (noTarget.kind === 'condition' || noTarget.kind === 'loop') && after(noTarget.id) === 'ran') return false
    return catchRanFor(edge.to) || (finished && failedRun)
  }
  const thrownInto = new Set(edges.filter((edge) => throwTaken(edge)).map((edge) => edge.to))
  for (const edge of edges) {
    if (edge.toError) {
      if (thrownInto.has(edge.to) && throwTaken(edge)) taken.push(edgeKey(edge))
      continue
    }
    if (!reached.has(edge.from) || !reached.has(edge.to)) continue
    const source = byId.get(edge.from)
    const target = byId.get(edge.to)
    if (source && target && !isControl(source) && isControl(target) && unfinished(source)) continue
    // A catch clause with durable work was taken if its first operation ran. One with none was taken
    // if an operation in the try block failed.
    if (source && target && isErrorEdge(edge)) {
      // The error went into one clause, so a clause with durable work that ran rules out the others.
      const catchRan = edges.some((candidate) => candidate.from === source.id && catchEntries.has(edgeKey(candidate)) && count(candidate.to) > 0)
      const errored = blockFailed(source.id) || thrownInto.has(source.id)
      if (catchEntries.has(edgeKey(edge)) ? count(target.id) > 0 : errored && !catchRan) taken.push(edgeKey(edge))
      continue
    }
    // An operation in a try block that failed went to a catch, not on to the next node.
    if (source && !isControl(source) && blockOf.has(source.id) && failed(source)) continue
    // The same for the way out of a block operation that failed, such as a combinator whose member
    // failed: its fan-in edges leave from the members.
    const owner = blockOwner.get(edge.from)
    if (owner && failed(owner) && !allNodes([owner]).some((node) => node.id === edge.to)) continue
    if (source?.kind === 'condition' && edge.label === 'no') {
      if (noTaken(edge)) taken.push(edgeKey(edge))
      continue
    }
    // A guard clause ends the run on "yes". End is reached by the normal flow too, so the "yes"
    // edge counts only when the run did not go on to the "no" node.
    if (source?.kind === 'condition' && edge.label === 'yes' && byId.get(edge.to)?.kind === 'end') {
      const no = edges.find((candidate) => candidate.from === edge.from && candidate.label === 'no')
      const noTarget = no ? throughTry(byId.get(no.to)) : undefined
      if (noTarget && !isControl(noTarget) && count(noTarget.id) > 0) continue
      // The "no" side leads to another condition or a loop, which has no history of its own.
      // The run went that way if an operation past it ran.
      if (noTarget && (noTarget.kind === 'condition' || noTarget.kind === 'loop') && after(noTarget.id) === 'ran') continue
    }
    taken.push(edgeKey(edge))
  }
  return taken
}

/** Lay a folded run over a parsed graph. */
export function reconcile(graph: WorkflowGraph, tree: RunTree): RunOverlay {
  const matcher = new Matcher()
  matcher.matchScope(tree.root.children, graph.nodes)

  const finished = !isExecutionActive(tree.status)
  const nodes: Record<string, OverlayNode> = {}
  for (const node of allNodes(graph.nodes)) {
    const runs = matcher.matches.get(node.id)
    if (runs?.length) {
      nodes[node.id] = overlayNode(runs)
      continue
    }
    // A FLAT child context or withRetry leaves no operation of its own. It ran if anything inside it ran.
    const inner = node.nestingType === 'FLAT'
      ? allNodes(node.children ?? []).flatMap((child) => matcher.matches.get(child.id) ?? [])
      : []
    // A combinator with no operation of its own finished when its operations say it did.
    const members = COMBINATOR_KINDS.has(node.kind)
      ? (node.branches ?? []).flatMap((branch) => branch.nodes.flatMap((member) => matcher.matches.get(member.id) ?? []))
      : []
    if (inner.length > 0) {
      nodes[node.id] = { ...overlayNode(inner), runIds: [], attempts: 0 }
    } else if (members.length > 0) {
      nodes[node.id] = combinatorOverlay(node.kind, members)
    } else if (finished && runKindsFor(node)) {
      // A node with no operation of its own (noOperation) and no operations to go by stays unmarked.
      nodes[node.id] = { runIds: [], status: 'notRun', attempts: 0 }
    }
  }

  return {
    executionArn: tree.executionArn,
    executionName: tree.name,
    executionStatus: tree.status,
    version: tree.version,
    nodes,
    takenEdges: takenEdges(
      graph,
      (node) => matcher.matches.get(node.id)?.length ?? 0,
      finished,
      (node) => ACTIVE.includes(nodes[node.id]?.status as RunStatus),
      (node) => nodes[node.id]?.status === 'failed' || nodes[node.id]?.status === 'timedOut',
      tree.status === 'FAILED' || tree.status === 'TIMED_OUT',
    ),
    unmatched: matcher.unmatched.map((run) => ({ id: run.id, kind: run.kind, name: run.name, status: run.status })),
  }
}
