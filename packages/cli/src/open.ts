import { exec, execFile, execSync } from 'node:child_process'
import { isWSL } from './platform.js'

/** What to run: a program with arguments, or a command line for the shell (`start` is a shell built-in). */
export type LaunchSpec = { file: string; args: string[] } | { shell: string }

/** Runs a launch spec and reports whether it failed, and why. */
export type Launcher = (spec: LaunchSpec, done: (reason?: string) => void) => void

export const defaultLauncher: Launcher = (spec, done) => {
  const finish = (error: (Error & { code?: string | number | null }) | null, stderr: string) => {
    if (!error) return done()
    if (error.code === 'ENOENT' && 'file' in spec) return done(`${spec.file} not found`)
    const detail = stderr.trim().split('\n')[0]
    done(detail || `exit code ${error.code ?? 'unknown'}`)
  }
  if ('file' in spec) execFile(spec.file, spec.args, (error, _stdout, stderr) => finish(error, stderr))
  else exec(spec.shell, (error, _stdout, stderr) => finish(error, stderr))
}

/** The command that opens a file, or an http(s) address, in the default browser on this platform. */
function launchSpecFor(filePath: string): LaunchSpec {
  const isUrl = /^https?:\/\//.test(filePath)
  if (isWSL()) {
    if (isUrl) return { shell: `cmd.exe /c start "" "${filePath}"` }
    const winPath = execSync(`wslpath -w ${JSON.stringify(filePath)}`).toString().trim()
    return { shell: `cmd.exe /c start "" "${winPath}"` }
  }
  if (process.platform === 'darwin') return { file: 'open', args: [filePath] }
  if (process.platform === 'win32') return { shell: `start "" ${JSON.stringify(filePath)}` }
  return { file: 'xdg-open', args: [filePath] }
}

/**
 * Ask the OS to open a file, or an http(s) address, in the default browser. The launch is asynchronous, so a failure
 * (no `xdg-open` on a headless host, a failing launcher) arrives later through `onFailure`.
 * The file is already written, so a failure never throws.
 */
export function openInBrowser(filePath: string, onFailure: (reason: string) => void, launch: Launcher = defaultLauncher): void {
  let spec: LaunchSpec
  try {
    spec = launchSpecFor(filePath)
  } catch (err) {
    onFailure(err instanceof Error ? err.message.split('\n')[0] : String(err))
    return
  }
  launch(spec, (reason) => {
    if (reason !== undefined) onFailure(reason)
  })
}
