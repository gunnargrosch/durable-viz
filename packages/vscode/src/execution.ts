/**
 * Picking and loading a deployed durable execution in VS Code.
 *
 * The AWS calls run in the extension host. The webview only receives the
 * rendered diagram and the overlay.
 */

import * as vscode from 'vscode'
import {
  createLambdaClient,
  DurableVizAwsError,
  listDurableFunctions,
  listExecutions,
  listProfiles,
  loadRun,
  parseExecutionArn,
  type ExecutionListItem,
  type LoadedRun,
} from '@durable-viz/runtime'

export interface SelectedExecution {
  executionArn: string
  profile?: string
  region: string
}

export interface ActiveRun extends SelectedExecution, LoadedRun {
  /** Recent executions of the same function, for switching between them in the panel. */
  executions: ExecutionListItem[]
}

const STATE_KEY = 'durable-viz.lastExecution'
const DEFAULT_CHAIN = '(default credential chain)'
const COMMON_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1', 'eu-west-1', 'eu-west-2',
  'eu-west-3', 'eu-central-1', 'eu-north-1', 'eu-south-1', 'ap-northeast-1', 'ap-northeast-2',
  'ap-southeast-1', 'ap-southeast-2', 'ap-south-1', 'sa-east-1',
]

interface LastChoices {
  profile?: string
  region?: string
  functionName?: string
}

/** Put the remembered item first, with `description` replacing its own. */
function lastFirst<T extends vscode.QuickPickItem>(items: T[], last: string | undefined, key: (item: T) => string, description = 'last used'): T[] {
  const index = items.findIndex((item) => key(item) === last)
  if (index < 0) return items
  const rest = items.filter((_, position) => position !== index)
  return [{ ...items[index], description }, ...rest]
}

async function pickProfile(last: LastChoices): Promise<{ profile?: string; profileRegion?: string } | undefined> {
  const configured = vscode.workspace.getConfiguration('durable-viz.aws').get<string>('profile')
  const profiles = await listProfiles().catch(() => [])
  const items = [
    { label: DEFAULT_CHAIN, description: 'AWS_PROFILE, environment or instance credentials', region: undefined as string | undefined },
    ...profiles.map((profile) => ({
      label: profile.name,
      description: profile.region ? `default region ${profile.region}` : undefined,
      region: profile.region,
    })),
  ]
  const preferred = last.profile ?? configured
  // The last-used profile shows the region picked with it, not the profile's own default.
  const lastDescription = last.profile && last.region ? `last used with ${last.region}` : 'last used'
  const picked = await vscode.window.showQuickPick(lastFirst(items, preferred, (item) => item.label, lastDescription), {
    title: 'Durable Viz: AWS profile',
    placeHolder: 'Profile to read the execution with',
  })
  if (!picked) return undefined
  return picked.label === DEFAULT_CHAIN ? {} : { profile: picked.label, profileRegion: picked.region }
}

async function pickRegion(last: LastChoices, profileRegion?: string): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration('durable-viz.aws').get<string>('region')
  const preferred = last.region ?? configured ?? profileRegion ?? process.env.AWS_REGION
  const regions = preferred && !COMMON_REGIONS.includes(preferred) ? [preferred, ...COMMON_REGIONS] : COMMON_REGIONS
  const picked = await vscode.window.showQuickPick(
    lastFirst(regions.map((region) => ({ label: region })), preferred, (item) => item.label),
    { title: 'Durable Viz: Region', placeHolder: 'Region of the durable function' },
  )
  return picked?.label
}

/** Ask for profile, region and function, and select its newest execution. Choices are remembered per workspace. */
export async function pickExecution(context: vscode.ExtensionContext): Promise<SelectedExecution | undefined> {
  const last = context.workspaceState.get<LastChoices>(STATE_KEY) ?? {}

  const profileChoice = await pickProfile(last)
  if (!profileChoice) return undefined
  const region = await pickRegion(last, profileChoice.profileRegion)
  if (!region) return undefined
  const client = createLambdaClient({ profile: profileChoice.profile, region })

  const functions = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Durable Viz: Listing durable functions in ${region}` },
    () => listDurableFunctions(client, profileChoice.profile),
  )
  if (functions.length === 0) {
    vscode.window.showInformationMessage(`Durable Viz: No functions with durable execution in ${region}.`)
    return undefined
  }
  const fn = await vscode.window.showQuickPick(
    lastFirst(functions.map((candidate) => ({ label: candidate.name, description: candidate.runtime })), last.functionName, (item) => item.label),
    { title: 'Durable Viz: Function', placeHolder: 'Durable function', matchOnDescription: true },
  )
  if (!fn) return undefined

  const executions = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Durable Viz: Listing executions of ${fn.label}` },
    () => listExecutions(client, fn.label, { limit: 50, profile: profileChoice.profile }),
  )
  if (executions.length === 0) {
    vscode.window.showInformationMessage(`Durable Viz: ${fn.label} has no executions.`)
    return undefined
  }

  // Open on the newest execution. The dropdown in the panel switches to the others.
  // The default chain is stored by its label, so it can be marked as last used too.
  await context.workspaceState.update(STATE_KEY, { profile: profileChoice.profile ?? DEFAULT_CHAIN, region, functionName: fn.label })
  return { executionArn: executions[0].executionArn, profile: profileChoice.profile, region }
}

/**
 * Load a selected execution, and the recent executions of the same function so
 * the panel can switch between them. A failed listing keeps the previous list.
 * `quiet` skips the status bar progress, for live updates.
 */
export async function loadExecution(selected: SelectedExecution, previous: ExecutionListItem[] = [], options: { quiet?: boolean } = {}): Promise<ActiveRun> {
  const parsed = parseExecutionArn(selected.executionArn)
  const region = parsed?.region ?? selected.region
  const client = createLambdaClient({ profile: selected.profile, region })
  const load = () => Promise.all([
    loadRun(client, selected.executionArn, { profile: selected.profile }),
    parsed
      ? listExecutions(client, parsed.functionName, { limit: 50, profile: selected.profile }).catch(() => previous)
      : Promise.resolve(previous),
  ])
  const [loaded, executions] = options.quiet
    ? await load()
    : await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Durable Viz: Loading execution' }, load)
  const listed = executions.some((execution) => execution.executionArn === selected.executionArn)
    ? executions
    : [{ executionArn: selected.executionArn, name: loaded.tree.name, status: loaded.tree.status, startedAt: loaded.tree.startedAt }, ...executions]
  return { ...selected, region, ...loaded, executions: listed }
}

/** Show an AWS error as a notification with the text the CLI also prints. */
export function showAwsError(error: unknown, profile?: string): void {
  if (error instanceof DurableVizAwsError) {
    const actions = error.kind === 'credentials' ? ['Copy login command'] : []
    void vscode.window.showErrorMessage(`Durable Viz: ${error.message}`, ...actions).then((choice) => {
      if (choice) void vscode.env.clipboard.writeText(profile ? `aws sso login --profile ${profile}` : 'aws sso login')
    })
    return
  }
  vscode.window.showErrorMessage(`Durable Viz: ${error instanceof Error ? error.message : String(error)}`)
}
