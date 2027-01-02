/**
 * Creates the MicroVM image and role that the MicroVM examples run jobs in, and prints their
 * ARNs for the examples' stack. Everything is in two CloudFormation stacks, apart from the worker's
 * zip, which is an object in the stack's bucket.
 *
 * Run: AWS_PROFILE=<profile> AWS_REGION=<region> node recording/microvm.ts
 *      AWS_PROFILE=<profile> AWS_REGION=<region> node recording/microvm.ts delete
 *
 * The worker in microvm/worker.ts is bundled into one file and built into the image with the
 * Dockerfile next to it. The image runs it on Lambda's Amazon Linux 2023 base image.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const recordingDir = dirname(fileURLToPath(import.meta.url))
const microvmDir = join(recordingDir, 'microvm')
const buildDir = join(microvmDir, '.build')
const baseStack = 'durable-viz-microvm-base'
const imageStack = 'durable-viz-microvm-image'
const region = process.env.AWS_REGION ?? 'eu-north-1'
const profileArgs = process.env.AWS_PROFILE ? ['--profile', process.env.AWS_PROFILE] : []

function aws(args: string[], options: { allowFailure?: boolean } = {}): string {
  try {
    return execFileSync('aws', [...args, '--region', region, ...profileArgs], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  } catch (error) {
    if (options.allowFailure) return ''
    throw error
  }
}

function output(stack: string, key: string): string {
  return aws(['cloudformation', 'describe-stacks', '--stack-name', stack, '--query', `Stacks[0].Outputs[?OutputKey==\`${key}\`].OutputValue`, '--output', 'text'])
}

const accountId = JSON.parse(aws(['sts', 'get-caller-identity'])).Account as string
const bucket = `durable-viz-microvm-${accountId}-${region}`

if (process.argv[2] === 'delete') {
  // The image goes first: its build role must outlive it. The bucket must be empty to be deleted.
  aws(['cloudformation', 'delete-stack', '--stack-name', imageStack])
  aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', imageStack])
  aws(['s3', 'rm', `s3://${bucket}`, '--recursive'], { allowFailure: true })
  aws(['cloudformation', 'delete-stack', '--stack-name', baseStack])
  aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', baseStack])
  rmSync(buildDir, { recursive: true, force: true })
  console.log('Deleted the MicroVM image, the roles and the code bucket')
  process.exit(0)
}

// The published alpha of the compute worker may be behind the SDK repository, so the worker is
// built from the SDK checkout, as agentcore.ts does.
const checkout = process.env.DURABLE_SDK_JS_DIR ?? join(homedir(), 'Projects/durable-sdks/aws-durable-execution-sdk-js')
const workerSource = join(checkout, 'packages/aws-durable-execution-sdk-js-compute-worker/src/microvm/index.ts')
rmSync(buildDir, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })
execFileSync('npx', [
  'esbuild', join(microvmDir, 'worker.ts'),
  '--bundle', '--platform=node', '--target=node22', '--format=esm',
  `--alias:@aws/durable-execution-sdk-js-compute-worker/microvm=${workerSource}`,
  // Bundled CommonJS dependencies need a working require().
  '--banner:js=import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  `--outfile=${join(buildDir, 'worker.mjs')}`,
], { cwd: join(recordingDir, 'typescript'), stdio: 'inherit', env: { ...process.env, NODE_PATH: join(recordingDir, 'typescript', 'node_modules') } })
execFileSync('cp', [join(microvmDir, 'Dockerfile'), buildDir])
execFileSync('zip', ['-q', '-j', 'worker.zip', 'worker.mjs', 'Dockerfile'], { cwd: buildDir, stdio: 'inherit' })
const hash = createHash('sha256').update(readFileSync(join(buildDir, 'worker.mjs'))).update(readFileSync(join(buildDir, 'Dockerfile'))).digest('hex').slice(0, 10)

aws([
  'cloudformation', 'deploy', '--stack-name', baseStack,
  '--template-file', join(microvmDir, 'base.yaml'),
  '--capabilities', 'CAPABILITY_IAM',
  '--parameter-overrides', `CodeBucketName=${bucket}`,
])
const key = `microvm/${hash}.zip`
aws(['s3', 'cp', join(buildDir, 'worker.zip'), `s3://${bucket}/${key}`])

// The newest version of the base image.
const versions = JSON.parse(aws(['lambda-microvms', 'list-managed-microvm-image-versions', '--image-identifier', `arn:aws:lambda:${region}:aws:microvm-image:al2023-1`, '--output', 'json'])).items as { imageVersion: string; status: string }[]
const baseVersion = versions.filter((item) => item.status === 'AVAILABLE').map((item) => item.imageVersion).sort((a, b) => Number(b) - Number(a))[0]

aws([
  'cloudformation', 'deploy', '--stack-name', imageStack,
  '--template-file', join(microvmDir, 'image.yaml'),
  '--parameter-overrides',
  `CodeUri=s3://${bucket}/${key}`,
  `BuildRoleArn=${output(baseStack, 'BuildRoleArn')}`,
  `LogGroupName=${output(baseStack, 'LogGroupName')}`,
  `BaseImageVersion=${baseVersion}`,
])
console.log(`\nMicrovmImageArn=${output(imageStack, 'ImageArn')}`)
console.log(`MicrovmRoleArn=${output(baseStack, 'MicrovmRoleArn')}`)
