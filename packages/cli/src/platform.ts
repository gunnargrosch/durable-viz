import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

/** A bad command line. The CLI exits with code 1 and prints the message. */
export class UsageError extends Error {}

export function isWSL(): boolean {
  try {
    const release = readFileSync('/proc/version', 'utf-8')
    return /microsoft|wsl/i.test(release)
  } catch {
    return false
  }
}

/** Get a temp directory that the host OS can open (Windows-side on WSL). */
export function getTempDir(): string {
  if (isWSL()) {
    try {
      const winTemp = execSync('cmd.exe /c echo %TEMP%', { stdio: ['pipe', 'pipe', 'ignore'] })
        .toString().trim()
      return execSync(`wslpath ${JSON.stringify(winTemp)}`).toString().trim()
    } catch {
      return tmpdir()
    }
  }
  return tmpdir()
}
