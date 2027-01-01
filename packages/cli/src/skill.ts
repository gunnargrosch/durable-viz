import { createHash } from 'node:crypto'
import skillMarkdown from '../skills/durable-viz/SKILL.md'

/** The agent skill that ships with this version of the CLI, embedded at build time. */
export const SKILL_TEXT: string = skillMarkdown

const PLACEHOLDER = '{{VERSION}}'

/** The `metadata.version` in a skill's front matter. */
export function declaredSkillVersion(text: string): string | undefined {
  return /^metadata:\n(?:[ \t]+.*\n)*?[ \t]+version: "([^"]+)"/m.exec(text)?.[1]
}

/**
 * The version a skill should have: a hash of its text with the version itself taken out, so it
 * changes when the text does and never on its own. scripts/skill-version.mjs writes this value.
 */
export function skillVersionOf(text: string): string {
  const declared = declaredSkillVersion(text)
  const normalized = declared ? text.split(declared).join(PLACEHOLDER) : text
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12)
}

export const SKILL_VERSION = declaredSkillVersion(SKILL_TEXT) ?? 'unknown'
