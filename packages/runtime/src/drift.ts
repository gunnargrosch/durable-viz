/**
 * Whether the handler file changed after the version a run executed was deployed.
 *
 * A run is pinned to the function version it started on. The file open in the
 * editor can be newer. Lambda only returns the deployment package (a bundle,
 * jar or binary), not the source, so the check compares times: The deploy
 * time of the version against the file's last git commit, uncommitted
 * changes, and its modification time when it is not in git.
 */

import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { DeployedVersion } from './aws/client.js'

export interface SourceDrift {
  /** True when the file has changed since the version was deployed. */
  changed: boolean
  /** A sentence for the overlay header, for example "order-workflow.ts changed after version 2 was deployed." */
  message?: string
}

function git(args: string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

/** Compare the deployed version's time with the handler file. */
export function checkSourceDrift(filePath: string, deployed: DeployedVersion | undefined): SourceDrift {
  if (!deployed?.lastModified) return { changed: false }
  const deployedAt = Date.parse(deployed.lastModified)
  if (Number.isNaN(deployedAt)) return { changed: false }

  const cwd = dirname(filePath)
  const name = basename(filePath)
  const label = `version ${deployed.version}`

  const tracked = git(['ls-files', '--error-unmatch', name], cwd) !== undefined
  if (tracked) {
    if (git(['status', '--porcelain', '--', name], cwd)) {
      return { changed: true, message: `${name} has uncommitted changes, so it may not match ${label}.` }
    }
    const committed = git(['log', '-1', '--format=%cI', '--', name], cwd)
    if (committed && Date.parse(committed) > deployedAt) {
      return { changed: true, message: `${name} was committed after ${label} was deployed.` }
    }
    return { changed: false }
  }

  try {
    if (statSync(filePath).mtimeMs > deployedAt) {
      return { changed: true, message: `${name} was modified after ${label} was deployed.` }
    }
  } catch {
    return { changed: false }
  }
  return { changed: false }
}
