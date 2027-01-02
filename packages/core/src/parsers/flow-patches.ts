/**
 * Flow marks the parsers set while they read a handler.
 *
 * - `continue` and `break` in a loop body are stored on the node (`loopJump`, see graph.ts), and
 *   `buildEdges` draws them at any depth, inside child contexts and branches too.
 * - An error edge from the last node of a `try` block that returns to the first catch
 *   condition, so the catch decision is reachable when the normal path ends the run. This one is
 *   still applied to the top-level edge list only, after `buildEdges`.
 */

import type { WorkflowEdge, WorkflowNode } from '../graph.js'

/** The loop whose body is being read. `loop` is set once the loop node exists. */
export interface LoopScope {
  loop?: WorkflowNode
}

const extraEdges = new WeakMap<WorkflowNode, { to: WorkflowNode; label: string }[]>()

/**
 * Mark a guard (with `thenExits`) or the last node of a branch (with `exits`) as a `continue` or
 * `break` of the innermost loop around it. `buildEdges` finds the loop from the node list.
 */
export function markLoopJump(node: WorkflowNode, kind: 'continue' | 'break'): void {
  node.loopJump = kind
}

/** Ask for one more edge from `from` to `to` when the edges are patched. */
export function addFlowEdge(from: WorkflowNode, to: WorkflowNode, label: string): void {
  const list = extraEdges.get(from) ?? []
  list.push({ to, label })
  extraEdges.set(from, list)
}

/** Apply the marks to the edges `buildEdges` returned for `nodes`. Changes `edges` in place. */
export function applyFlowPatches(nodes: WorkflowNode[], edges: WorkflowEdge[]): void {
  const ids = new Set(nodes.map((node) => node.id))
  for (const node of nodes) {
    for (const extra of extraEdges.get(node) ?? []) {
      if (!ids.has(extra.to.id)) continue
      if (edges.some((edge) => edge.from === node.id && edge.to === extra.to.id)) continue
      edges.push({ from: node.id, to: extra.to.id, label: extra.label })
    }
  }
}
