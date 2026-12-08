/**
 * Profiles and regions from the shared AWS config files, read the same way
 * the AWS CLI does, and region resolution for a run.
 */

import { loadSharedConfigFiles } from '@smithy/shared-ini-file-loader'
import { parseExecutionArn } from './client.js'

export interface AwsProfile {
  name: string
  region?: string
}

/** Profiles in ~/.aws/config and ~/.aws/credentials (or AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE). */
export async function listProfiles(): Promise<AwsProfile[]> {
  const { configFile, credentialsFile } = await loadSharedConfigFiles()
  // The config file also holds [sso-session ...] and [services ...] blocks, which are not profiles.
  const isProfile = (name: string) => !/^(sso-session|services)\./.test(name)
  const names = new Set([...Object.keys(configFile), ...Object.keys(credentialsFile)].filter(isProfile))
  return [...names]
    .sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)))
    .map((name) => ({ name, region: configFile[name]?.region ?? credentialsFile[name]?.region }))
}

/** The profile to use: The one asked for, then AWS_PROFILE, then default (like the AWS CLI). */
export function resolveProfile(profile?: string): string | undefined {
  return profile ?? process.env.AWS_PROFILE ?? undefined
}

export class RegionError extends Error {}

/**
 * The region for a call, in AWS CLI order: The one asked for, then AWS_REGION
 * or AWS_DEFAULT_REGION, then the profile's region. With an execution ARN, its
 * region is used when nothing else is set, and an explicit region that does
 * not match the ARN is an error.
 */
export async function resolveRegion(options: { region?: string; profile?: string; executionArn?: string }): Promise<string> {
  const arnRegion = options.executionArn ? parseExecutionArn(options.executionArn)?.region : undefined
  if (options.region) {
    if (arnRegion && options.region !== arnRegion) {
      throw new RegionError(`--region ${options.region} does not match the execution ARN, which is in ${arnRegion}.`)
    }
    return options.region
  }
  if (arnRegion) return arnRegion
  const fromEnvironment = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION
  if (fromEnvironment) return fromEnvironment
  const profileName = resolveProfile(options.profile) ?? 'default'
  const profile = (await listProfiles()).find((candidate) => candidate.name === profileName)
  if (profile?.region) return profile.region
  throw new RegionError('No region set. Pass --region, set AWS_REGION, or add a region to the profile.')
}
