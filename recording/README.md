# Recording execution histories

The tests for deployed executions (`packages/runtime`) run against real histories, not hand-written ones. This folder deploys every example in `../examples` as a durable function, runs each one with inputs that reach its branches, answers its callbacks, and saves the history to `packages/runtime/test-fixtures/histories/`.

The two MicroVM examples are not recorded. They need a MicroVM image and execution role.

The AI and AgentCore examples are recorded apart from the rest, as the "extensions" group, because their packages are alpha releases. See [Record the extensions](#record-the-extensions).

## What you need

- An AWS account and a profile that can deploy with SAM.
- Node.js 24, Python 3.13, a JDK 21 and Maven, the .NET 10 SDK, Go, and Rust with [cargo-lambda](https://www.cargo-lambda.info/).

All functions build for Linux arm64 on your machine. Docker is not needed.

## Record

```shell
# Build every example and write template.yaml
PYTHON=python3.13 JAVA_HOME=/path/to/jdk21 node recording/prepare.ts

# Deploy (from recording/)
cd recording
sam deploy --stack-name durable-viz-recording --resolve-s3 --capabilities CAPABILITY_IAM \
  --profile <profile> --region <region>
cd ..

# Run the cases and save the histories
AWS_PROFILE=<profile> AWS_REGION=<region> node recording/record.ts
```

`prepare.ts` and `record.ts` both take runtimes or example file names to work on a subset, for example `node recording/record.ts python OrderWorkflow.cs`. The template always covers every example that has been built, so a partial build doesn't remove functions on the next deploy.

The cases for each example are in `examples.ts`. A case sets the input and how to answer callbacks. The choices are approve, reject, fail, or a custom result for handlers that expect another shape.

`extra/step-retries.ts` is a recording-only handler with steps that retry and fail, which none of the examples do. The other files in `extra/` are recording-only handlers too: combinators with failing members, and `DotnetReplay.cs`, which shows where the .NET SDK throws a failed operation's error after the function suspends.

## Record the extensions

`ai.ts`, `ai.py`, `agentcore.ts` and `agentcore.py` have their own stack (`durable-viz-recording-extensions`) and, for AgentCore, their own agent runtime.

- **The packages.** The published alpha of the JavaScript extensions has no `agentcoreSession` yet, and the Python extensions are not on PyPI. So both are built from checkouts of the SDK repositories. The default locations are `~/Projects/durable-sdks/aws-durable-execution-sdk-js` and `.../aws-durable-execution-sdk-python`. Set `DURABLE_SDK_JS_DIR` and `DURABLE_SDK_PYTHON_DIR` to use others.
- **The decision model.** `stubs/decider.mjs` stands in for a Strands Decider model. The AI examples call it through `lambda_transport` and `lambdaTransport`. It answers yes when the text mentions a human, and picks the first choice the text mentions, so the `standard` and `human` cases take different branches. `llm()` calls a real model on Amazon Bedrock (the SDK's default, `global.anthropic.claude-haiku-5-5`), so the account needs access to it in the Region.
- **The agent.** The AgentCore examples send their jobs to an AgentCore Runtime agent that runs the worker in `agentcore/worker.ts`. `agentcore.ts` bundles it, uploads it to S3, and deploys it with `agentcore/template.yaml` (direct code deployment, no container). The agent answers each job through a durable callback, so those cases use `callbacks: 'none'`.

```shell
# 1. Deploy the agent. It prints AgentRuntimeArn=...
AWS_PROFILE=<profile> AWS_REGION=<region> node recording/agentcore.ts

# 2. Build the four examples and deploy them with the agent's ARN
PYTHON=python3.13 node recording/prepare.ts extensions
cd recording
sam deploy --template-file template-extensions.yaml --stack-name durable-viz-recording-extensions \
  --resolve-s3 --capabilities CAPABILITY_IAM --parameter-overrides AgentRuntimeArn=<arn> \
  --profile <profile> --region <region>
cd ..

# 3. Record
AWS_PROFILE=<profile> AWS_REGION=<region> node recording/record.ts ai.ts ai.py agentcore.ts agentcore.py
```

The session case waits 5 minutes between two jobs, so recording takes about 6 minutes.

## What gets saved

Each fixture holds the example name, the case, the input, the `GetDurableExecution` summary and the history events. The history is read with `IncludeExecutionData` off, so results and payloads are not saved. The account id in ARNs is replaced with `123456789012`, and callback ids (which embed the function ARN) are replaced with `callback-1`, `callback-2` and so on.

## Stubs

The examples invoke other functions by name. `stubs/index.mjs` stands in for all of them and echoes its input. Two stubs are tenant-isolated (`tenant-fulfillment`, `notify-fn`), because a Lambda function either requires a tenant id or rejects one. The examples that invoke with a tenant id call those.

## Clean up

```shell
sam delete --stack-name durable-viz-recording --profile <profile> --region <region>

# The extensions group
sam delete --stack-name durable-viz-recording-extensions --profile <profile> --region <region>
AWS_PROFILE=<profile> AWS_REGION=<region> node recording/agentcore.ts delete
```
