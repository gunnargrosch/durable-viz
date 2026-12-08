# Recording execution histories

The tests for deployed executions (`packages/runtime`) run against real histories, not hand-written ones. This folder deploys every example in `../examples` as a durable function, runs each one with inputs that reach its branches, answers its callbacks, and saves the history to `packages/runtime/test-fixtures/histories/`.

The two MicroVM examples are not recorded. They need a MicroVM image and execution role.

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

`extra/step-retries.ts` is a recording-only handler with steps that retry and fail, which none of the examples do.

## What gets saved

Each fixture holds the example name, the case, the input, the `GetDurableExecution` summary and the history events. The history is read with `IncludeExecutionData` off, so results and payloads are not saved. The account id in ARNs is replaced with `123456789012`, and callback ids (which embed the function ARN) are replaced with `callback-1`, `callback-2` and so on.

## Stubs

The examples invoke other functions by name. `stubs/index.mjs` stands in for all of them and echoes its input. Two stubs are tenant-isolated (`tenant-fulfillment`, `notify-fn`), because a Lambda function either requires a tenant id or rejects one. The examples that invoke with a tenant id call those.

## Clean up

```shell
sam delete --stack-name durable-viz-recording --profile <profile> --region <region>
```
