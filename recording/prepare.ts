/**
 * Builds every example in ../examples into a deployable Lambda function and
 * writes template.yaml for SAM.
 *
 * Run: node recording/prepare.ts [runtime...]
 *      node recording/prepare.ts extensions
 *
 * The "extensions" group is the AI and AgentCore examples. They use alpha packages, so they are
 * built and deployed apart from the rest: template-extensions.yaml, and the stack
 * durable-viz-recording-extensions.
 *
 * The MicroVM examples are part of that group but have their own template, template-microvm.yaml,
 * and stack (durable-viz-microvm-functions), because they need the image and role that
 * microvm.ts creates:
 *      node recording/prepare.ts microvm
 *
 * The examples stay the single source. Each runtime copies them into
 * recording/.build/<function>/ and compiles them there.
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DECIDER_STUB, EXAMPLES, STUB_FUNCTIONS, TENANT_STUB_FUNCTIONS, functionName, sourcePath, type Example, type Runtime } from './examples.ts'

const recordingDir = dirname(fileURLToPath(import.meta.url))
const repoDir = resolve(recordingDir, '..')
const buildDir = join(recordingDir, '.build')

function run(command: string, args: string[], cwd: string, env?: Record<string, string>): void {
  execFileSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } })
}

function freshDir(path: string): string {
  rmSync(path, { recursive: true, force: true })
  mkdirSync(path, { recursive: true })
  return path
}

const builders: Record<Runtime, (example: Example, outDir: string) => void> = {
  typescript(example, outDir) {
    const projectDir = join(recordingDir, 'typescript')
    if (!existsSync(join(projectDir, 'node_modules'))) run('npm', ['install', '--no-audit', '--no-fund'], projectDir)
    // The published alpha of the extensions package is behind the SDK repository (it has no
    // agentcoreSession yet), so these examples are built against the checkout's source.
    const checkout = process.env.DURABLE_SDK_JS_DIR ?? join(homedir(), 'Projects/durable-sdks/aws-durable-execution-sdk-js')
    const extensionSource = join(checkout, 'packages/aws-durable-execution-sdk-js-extensions/src')
    const aliases = example.extensions
      ? [
        `--alias:@aws/durable-execution-sdk-js-extensions/ai=${join(extensionSource, 'ai/index.ts')}`,
        `--alias:@aws/durable-execution-sdk-js-extensions/compute/agentcore=${join(extensionSource, 'compute/agentcore/index.ts')}`,
        `--alias:@aws/durable-execution-sdk-js-extensions/compute/microvm=${join(extensionSource, 'compute/microvm/index.ts')}`,
      ]
      : []
    run('npx', [
      'esbuild', join(repoDir, sourcePath(example)),
      '--bundle', '--platform=node', '--target=node24', '--format=esm', ...aliases,
      `--outfile=${join(outDir, 'index.mjs')}`,
      // Some dependencies still call require() at runtime.
      '--banner:js=import { createRequire as __dvizCreateRequire } from "module"; const require = __dvizCreateRequire(import.meta.url);',
    ], projectDir, { NODE_PATH: join(projectDir, 'node_modules') })
  },
  python(example, outDir) {
    const projectDir = join(recordingDir, 'python')
    const depsDir = join(projectDir, example.extensions ? '.deps-extensions' : '.deps')
    if (!existsSync(depsDir)) {
      // Wheels for the Lambda runtime (Linux arm64, Python 3.13), not for this machine.
      const python = process.env.PYTHON ?? 'python3.13'
      const platform = ['--platform', 'manylinux2014_aarch64', '--python-version', '3.13', '--only-binary=:all:']
      const requirements = example.extensions ? [] : ['-r', join(projectDir, 'requirements.txt')]
      if (example.extensions) {
        // The Python extensions are not on PyPI yet. Build a wheel from the SDK checkout,
        // then install it with its dependencies.
        const checkout = process.env.DURABLE_SDK_PYTHON_DIR ?? join(homedir(), 'Projects/durable-sdks/aws-durable-execution-sdk-python')
        const wheelDir = mkdtempSync(join(tmpdir(), 'dviz-wheels-'))
        run(python, ['-m', 'pip', 'wheel', '--quiet', '--no-deps', '--wheel-dir', wheelDir, join(checkout, 'packages/aws-durable-execution-sdk-python-extensions')], projectDir)
        requirements.push('aws-durable-execution-sdk-python==3.2.0', ...readdirSync(wheelDir).map((file) => join(wheelDir, file)))
      }
      run(python, ['-m', 'pip', 'install', '--quiet', '--target', depsDir, ...platform, ...requirements], projectDir)
    }
    cpSync(depsDir, outDir, { recursive: true })
    cpSync(join(repoDir, sourcePath(example)), join(outDir, example.file))
  },
  java(example, outDir) {
    // One Maven project per example: The examples share a package and each declares its own helper classes.
    const name = example.file.replace(/\.java$/, '')
    const projectDir = freshDir(join(recordingDir, 'java', name))
    const sourceDir = join(projectDir, 'src', 'main', 'java', 'com', 'example', 'orders')
    mkdirSync(sourceDir, { recursive: true })
    cpSync(join(repoDir, sourcePath(example)), join(sourceDir, example.file))
    const otel = name.includes('Otel')
      ? `
    <dependency>
      <groupId>software.amazon.lambda.durable</groupId>
      <artifactId>aws-durable-execution-sdk-java-plugin-otel</artifactId>
      <version>3.1.1</version>
    </dependency>`
      : ''
    writeFileSync(join(projectDir, 'pom.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>${name.toLowerCase()}</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.release>21</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>software.amazon.lambda.durable</groupId>
      <artifactId>aws-durable-execution-sdk-java</artifactId>
      <version>3.1.1</version>
    </dependency>${otel}
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-shade-plugin</artifactId>
        <version>3.6.0</version>
        <executions>
          <execution>
            <phase>package</phase>
            <goals><goal>shade</goal></goals>
            <configuration><createDependencyReducedPom>false</createDependencyReducedPom></configuration>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
`)
    run('mvn', ['-q', '-B', 'package', '-DskipTests'], projectDir, { JAVA_HOME: process.env.JAVA_HOME ?? '/opt/homebrew/opt/openjdk@21' })
    cpSync(join(projectDir, 'target', `${name.toLowerCase()}-1.0.0.jar`), join(outDir, 'function.jar'))
  },
  csharp(example, outDir) {
    // Examples with a Main method run as a self-contained executable on provided.al2023.
    // The others are class libraries on the managed .NET runtime.
    const name = example.file.replace(/\.cs$/, '')
    const executable = example.handler === undefined
    const projectDir = freshDir(join(recordingDir, 'csharp', name))
    cpSync(join(repoDir, sourcePath(example)), join(projectDir, example.file))
    writeFileSync(join(projectDir, `${name}.csproj`), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <AssemblyName>${executable ? 'bootstrap' : name}</AssemblyName>
    <OutputType>${executable ? 'Exe' : 'Library'}</OutputType>
    <GenerateRuntimeConfigurationFiles>true</GenerateRuntimeConfigurationFiles>
    <TreatWarningsAsErrors>false</TreatWarningsAsErrors>
    <!-- provided.al2023 has no ICU libraries. -->
    <InvariantGlobalization>${executable}</InvariantGlobalization>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Amazon.Lambda.Core" Version="3.4.0" />
    <PackageReference Include="Amazon.Lambda.DurableExecution" Version="2.2.2" />
    <PackageReference Include="Amazon.Lambda.Serialization.SystemTextJson" Version="3.0.1" />
    ${executable ? '<PackageReference Include="Amazon.Lambda.RuntimeSupport" Version="2.3.2" />' : ''}
  </ItemGroup>
</Project>
`)
    run('dotnet', [
      'publish', '-c', 'Release', '-r', 'linux-arm64', '-o', outDir,
      executable ? '--self-contained' : '--no-self-contained',
    ], projectDir)
  },
  go(example, outDir) {
    const projectDir = join(recordingDir, 'go')
    const commandDir = freshDir(join(projectDir, 'cmd', example.file.replace(/\.go$/, '')))
    cpSync(join(repoDir, sourcePath(example)), join(commandDir, 'main.go'))
    run('go', ['build', '-tags', 'lambda.norpc', '-o', join(outDir, 'bootstrap'), `./${relative(projectDir, commandDir)}`], projectDir, {
      GOOS: 'linux', GOARCH: 'arm64', CGO_ENABLED: '0',
    })
  },
  rust(example, outDir) {
    // One crate with a binary per example, cross-compiled for Lambda arm64 by cargo-lambda.
    const projectDir = join(recordingDir, 'rust')
    const binary = example.file.replace(/\.rs$/, '')
    mkdirSync(join(projectDir, 'src', 'bin'), { recursive: true })
    cpSync(join(repoDir, sourcePath(example)), join(projectDir, 'src', 'bin', example.file))
    run('cargo', ['lambda', 'build', '--release', '--arm64', '--bin', binary], projectDir)
    cpSync(join(projectDir, 'target', 'lambda', binary, 'bootstrap'), join(outDir, 'bootstrap'))
  },
}

/** Lambda runtime and handler string for an example. */
function lambdaSettings(example: Example): { runtime: string; handler: string } {
  switch (example.runtime) {
    case 'typescript': return { runtime: 'nodejs24.x', handler: 'index.handler' }
    case 'python': return { runtime: 'python3.13', handler: `${example.file.replace(/\.py$/, '')}.handler` }
    case 'java': return { runtime: 'java21', handler: example.handler ?? '' }
    // C# examples with their own Main method run as an executable (see the C# builder).
    case 'csharp': return example.handler
      ? { runtime: 'dotnet10', handler: example.handler }
      : { runtime: 'provided.al2023', handler: 'bootstrap' }
    case 'go':
    case 'rust': return { runtime: 'provided.al2023', handler: 'bootstrap' }
  }
}

/** The extra IAM statements and environment an extensions example needs. */
function extensionSettings(example: Example): { statements: string; environment: string } {
  const needs = example.extensions
  if (!needs) return { statements: '', environment: '' }
  const statements: string[] = []
  if (needs.bedrock) {
    statements.push(`            - Effect: Allow
              Action:
                - bedrock:InvokeModel
                - bedrock:InvokeModelWithResponseStream
              Resource: '*'`)
  }
  if (needs.decider) {
    statements.push(`            - Effect: Allow
              Action: lambda:InvokeFunction
              Resource: !Sub arn:aws:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${DECIDER_STUB}*`)
  }
  if (needs.agentcore) {
    statements.push(`            - Effect: Allow
              Action:
                - bedrock-agentcore:InvokeAgentRuntime
                - bedrock-agentcore:StopRuntimeSession
              Resource:
                - !Ref AgentRuntimeArn
                - !Sub \${AgentRuntimeArn}/runtime-endpoint/*`)
  }
  if (needs.microvm) {
    statements.push(`            - Effect: Allow
              Action:
                - lambda:RunMicrovm
                - lambda:TerminateMicrovm
                - lambda:GetMicrovm
                - lambda:CreateMicrovmAuthToken
              Resource: '*'
            - Effect: Allow
              Action: lambda:PassNetworkConnector
              Resource: !Sub arn:aws:lambda:\${AWS::Region}:aws:network-connector:aws-network-connector:*
            - Effect: Allow
              Action: iam:PassRole
              Resource: !Ref MicrovmRoleArn`)
  }
  const environment = needs.agentcore ? `      Environment:
        Variables:
          AGENT_RUNTIME_ARN: !Ref AgentRuntimeArn
` : needs.microvm ? `      Environment:
        Variables:
          MICROVM_IMAGE_ARN: !Ref MicrovmImageArn
          MICROVM_ROLE_ARN: !Ref MicrovmRoleArn
` : ''
  return { statements: statements.join('\n') + (statements.length ? '\n' : ''), environment }
}

function templateYaml(examples: Example[], group: Group): string {
  const apart = group !== 'default'
  const stubArns = [...STUB_FUNCTIONS, ...TENANT_STUB_FUNCTIONS].map((name) => `                - !Sub arn:aws:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${name}*`).join('\n')
  const exampleResources = examples.map((example) => {
    const settings = lambdaSettings(example)
    const extra = extensionSettings(example)
    return `  ${example.resource}:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: ${functionName(example)}
      CodeUri: .build/${functionName(example)}${example.runtime === 'java' ? '/function.jar' : ''}
      Handler: ${settings.handler}
      Runtime: ${settings.runtime}
      DurableConfig:
        ExecutionTimeout: 3600
        RetentionPeriodInDays: 7
      AutoPublishAlias: live
${extra.environment}      Policies:
        - arn:aws:iam::aws:policy/service-role/AWSLambdaBasicDurableExecutionRolePolicy
        - Version: '2012-10-17'
          Statement:
            - Effect: Allow
              Action: lambda:InvokeFunction
              Resource:
${stubArns}
${extra.statements}`
  }).join('\n')
  const stubResources = (apart ? [] : STUB_FUNCTIONS).map((name) => `  Stub${name.replace(/[^A-Za-z0-9]/g, '')}:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: ${name}
      CodeUri: stubs/
      Handler: index.handler
      Runtime: nodejs24.x
`).join('\n')
  const deciderStub = group === 'extensions' ? `  StubDecider:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: ${DECIDER_STUB}
      CodeUri: stubs/
      Handler: decider.handler
      Runtime: nodejs24.x
` : ''
  const tenantStubResources = (apart ? [] : TENANT_STUB_FUNCTIONS).map((name) => `  Stub${name.replace(/[^A-Za-z0-9]/g, '')}:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: ${name}
      CodeUri: stubs/
      Handler: index.handler
      Runtime: nodejs24.x
      TenancyConfig:
        TenantIsolationMode: PER_TENANT
`).join('\n')

  return `AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Description: durable-viz example handlers, deployed to record execution histories. Generated by prepare.ts.

${group === 'extensions' ? `Parameters:
  AgentRuntimeArn:
    Type: String
    Description: ARN of the AgentCore runtime that the AgentCore examples send jobs to (see agentcore.ts).
    Default: arn:aws:bedrock-agentcore:eu-north-1:123456789012:runtime/unset

` : group === 'microvm' ? `Parameters:
  MicrovmImageArn:
    Type: String
    Description: ARN of the MicroVM image that the MicroVM examples run jobs in (see microvm.ts).
  MicrovmRoleArn:
    Type: String
    Description: ARN of the role the MicroVMs assume (see microvm.ts).

` : ''}Globals:
  Function:
    Timeout: 60
    MemorySize: 512
    Architectures:
      - arm64

Resources:
${exampleResources}
${stubResources}
${deciderStub}
${tenantStubResources}`
}

const args = process.argv.slice(2)
type Group = 'default' | 'extensions' | 'microvm'
const group: Group = args.includes('microvm') ? 'microvm' : args.includes('extensions') ? 'extensions' : 'default'
// Runtimes or example file names, as record.ts takes them.
const requested = args.filter((arg) => arg !== 'extensions' && arg !== 'microvm')
const groupOf = (example: Example): Group => example.extensions?.microvm ? 'microvm' : example.extensions ? 'extensions' : 'default'
const inGroup = (example: Example) => groupOf(example) === group
const selected = EXAMPLES.filter((example) => inGroup(example)
  && (requested.length === 0 || requested.includes(example.runtime) || requested.includes(example.file)))

for (const example of selected) {
  const outDir = freshDir(join(buildDir, functionName(example)))
  console.log(`Building ${example.file} (${example.runtime})`)
  builders[example.runtime](example, outDir)
}

// The template covers every example that has been built, not only this run's selection,
// so deploying after a partial build doesn't remove functions.
const built = EXAMPLES.filter((example) => inGroup(example) && existsSync(join(buildDir, functionName(example))))
const templateFile = { default: 'template.yaml', extensions: 'template-extensions.yaml', microvm: 'template-microvm.yaml' }[group]
writeFileSync(join(recordingDir, templateFile), templateYaml(built, group))
console.log(`Wrote ${templateFile} with ${built.length} examples`)
