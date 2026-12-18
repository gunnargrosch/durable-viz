/**
 * Deploys the AgentCore Runtime agent that the AgentCore examples send jobs to, and
 * prints its ARN for the examples' stack.
 *
 * Run: AWS_PROFILE=<profile> AWS_REGION=<region> node recording/agentcore.ts
 *      AWS_PROFILE=<profile> AWS_REGION=<region> node recording/agentcore.ts delete
 *
 * The agent is the worker in agentcore/worker.ts, bundled into one file and deployed as a zip
 * from S3 (direct code deployment). No container image is needed.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const recordingDir = dirname(fileURLToPath(import.meta.url))
const buildDir = join(recordingDir, 'agentcore', '.build')
const stack = 'durable-viz-recording-agentcore'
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

const accountId = JSON.parse(aws(['sts', 'get-caller-identity'])).Account as string
const bucket = `dviz-agentcore-code-${accountId}-${region}`
const key = 'durable-viz-recording/worker.zip'

if (process.argv[2] === 'delete') {
  aws(['cloudformation', 'delete-stack', '--stack-name', stack])
  aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', stack])
  aws(['s3', 'rm', `s3://${bucket}`, '--recursive'], { allowFailure: true })
  aws(['s3api', 'delete-bucket', '--bucket', bucket], { allowFailure: true })
  console.log('Deleted the AgentCore agent and its code bucket')
  process.exit(0)
}

// One bundled file, for Node.js 22 on arm64 (the worker has no native modules).
rmSync(buildDir, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })
// The published alpha of the compute worker has no agentcore subpath yet, so the worker is
// built from the SDK checkout.
const checkout = process.env.DURABLE_SDK_JS_DIR ?? join(homedir(), 'Projects/durable-sdks/aws-durable-execution-sdk-js')
const workerSource = join(checkout, 'packages/aws-durable-execution-sdk-js-compute-worker/src/agentcore/index.ts')
execFileSync('npx', [
  'esbuild', join(recordingDir, 'agentcore', 'worker.ts'),
  '--bundle', '--platform=node', '--target=node22', '--format=cjs',
  `--alias:@aws/durable-execution-sdk-js-compute-worker/agentcore=${workerSource}`,
  `--outfile=${join(buildDir, 'worker.js')}`,
], { cwd: join(recordingDir, 'typescript'), stdio: 'inherit', env: { ...process.env, NODE_PATH: join(recordingDir, 'typescript', 'node_modules') } })
writeFileSync(join(buildDir, 'package.json'), '{"type":"commonjs"}\n')
execFileSync('zip', ['-q', '-j', 'worker.zip', 'worker.js', 'package.json'], { cwd: buildDir, stdio: 'inherit' })

const bucketExists = (() => {
  try {
    execFileSync('aws', ['s3api', 'head-bucket', '--bucket', bucket, '--region', region, ...profileArgs], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
if (!bucketExists) {
  const location = region === 'us-east-1' ? [] : ['--create-bucket-configuration', `LocationConstraint=${region}`]
  aws(['s3api', 'create-bucket', '--bucket', bucket, ...location])
  aws(['s3api', 'put-public-access-block', '--bucket', bucket, '--public-access-block-configuration', 'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'])
}
aws(['s3', 'cp', join(buildDir, 'worker.zip'), `s3://${bucket}/${key}`])

aws([
  'cloudformation', 'deploy', '--stack-name', stack,
  '--template-file', join(recordingDir, 'agentcore', 'template.yaml'),
  '--capabilities', 'CAPABILITY_IAM',
  '--parameter-overrides', `CodeBucket=${bucket}`, `CodeKey=${key}`,
])
const arn = aws(['cloudformation', 'describe-stacks', '--stack-name', stack, '--query', 'Stacks[0].Outputs[?OutputKey==`AgentRuntimeArn`].OutputValue', '--output', 'text'])
console.log(`\nAgentRuntimeArn=${arn}`)
