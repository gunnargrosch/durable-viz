# durable-viz

[![npm](https://img.shields.io/npm/v/durable-viz)](https://www.npmjs.com/package/durable-viz)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Static analysis for [AWS Lambda Durable Functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) workflows. Parses handler code and renders an interactive flowchart, without deploying anything. When you have a deployment, it can also draw a real execution over the handler.

Supports **TypeScript/JavaScript**, **Python**, **Java**, **C# (.NET)**, **Rust**, and **Go** runtimes. SDK versions covered: JS 3.x, Python 3.x, Java 3.x, .NET 2.x, Rust 1.0 (GA), and Go 1.0 (GA).

## Quick Start

```shell
npx durable-viz handler.ts --open
```

Opens an interactive diagram in your browser with scroll zoom, click-drag panning, direction toggle, source view, PNG export, and light and dark themes that follow your OS setting.

## Usage

```
Usage: durable-viz [options] [file]

Arguments:
  file                          Path to a durable function handler file

Options:
  -d, --direction <dir>         Graph direction: TD (top-down) or LR (left-right) (default: "TD")
  -n, --name <name>             Override the workflow name
  --json                        Output the raw workflow graph as JSON
  -o, --open                    Open the diagram in your browser
  --durable-execution-arn <arn> Show a deployed execution, over the handler file when one is given
  --history <file>              Show an execution from a saved get-durable-execution-history file
  --profile <name>              AWS profile (defaults to AWS_PROFILE, then default)
  --region <region>             AWS Region (defaults to the region in the ARN)
  --date-format <format>        Date format on the --open page of a run, locale or iso (default: "locale")
  -V, --version                 Output the version number
  -h, --help                    Display help
```

## Deployed Executions

Draw a deployed durable execution over its handler to see the path it took. Each operation shows its status, attempts and time. Operations the run never reached, and edges it didn't follow, are dimmed.

```shell
durable-viz handler.ts --durable-execution-arn <arn> --open
durable-viz --durable-execution-arn <arn> --open        # the run on its own
durable-viz handler.ts --history history.json --open    # from a saved history
```

In the browser, click a node to see each run of it, its attempts and errors, or click Start, End or **Details** for the execution itself. Without `--open` or `--json` you get a text summary. Credentials and region work like the AWS CLI. The views are read-only and need `lambda:GetDurableExecution`, `lambda:GetDurableExecutionHistory` and, for the deploy time, `lambda:GetFunctionConfiguration`. See the [main README](https://github.com/gunnargrosch/durable-viz#deployed-executions) for details.

## Output Formats

**Mermaid** (default) prints Mermaid flowchart syntax to stdout. Paste into GitHub Markdown, Notion, or any Mermaid-compatible renderer.

```shell
durable-viz handler.ts
```

**Browser** generates a self-contained HTML file and opens it.

```shell
durable-viz handler.ts --open
```

**JSON** outputs the raw workflow graph for custom tooling.

```shell
durable-viz handler.ts --json
```

## Supported Primitives

| Primitive | TypeScript | Python | Java | C# (.NET) | Rust | Go |
| --- | --- | --- | --- | --- | --- | --- |
| Step | `context.step()` | `context.step()` | `ctx.step()` | `ctx.StepAsync()` | `ctx.step()` | `durable.Step()` |
| Invoke | `context.invoke()` | `context.invoke()` | `ctx.invoke()` | `ctx.InvokeAsync()` | `ctx.invoke()` | `durable.Invoke()` |
| Parallel | `context.parallel()` | `context.parallel()` | `ctx.parallel()` | `ctx.ParallelAsync()` | `ctx.parallel()` | `durable.Parallel()` |
| Map | `context.map()` | `context.map()` | `ctx.map()` | `ctx.MapAsync()` | `ctx.map()` | `durable.Map()` |
| Wait | `context.wait()` | `context.wait()` | `ctx.wait()` | `ctx.WaitAsync()` | `ctx.wait()` | `durable.Wait()` |
| Wait for Callback | `context.waitForCallback()` | `context.wait_for_callback()` | `ctx.waitForCallback()` | `ctx.WaitForCallbackAsync()` | `ctx.wait_for_callback()` | `durable.WaitForCallback()` |
| Create Callback | `context.createCallback()` | `context.create_callback()` | `ctx.createCallback()` | `ctx.CreateCallbackAsync()` | `ctx.create_callback()` | `durable.CreateCallback()` |
| Wait for Condition | `context.waitForCondition()` | `context.wait_for_condition()` | `ctx.waitForCondition()` | `ctx.WaitForConditionAsync()` | `ctx.wait_for_condition()` | `durable.WaitForCondition()` |
| Child Context | `context.runInChildContext()` | `context.run_in_child_context()` | `ctx.runInChildContext()` | `ctx.RunInChildContextAsync()` | `ctx.run_in_child_context()` | `durable.RunInChildContext()` |
| With Retry | `withRetry(context, ...)` | `with_retry(context, ...)` | `ctx.withRetry(...)` | via `StepConfig` | `ctx.with_retry()` | `durable.Retry()` |
| MicroVM | `microvm()`, `microvmSession()` | `microvm()`, `microvm_session()` | — | — | — | — |
| AgentCore | `agentcore()`, `agentcoreSession()` | `agentcore()`, `agentcore_session()` | — | — | — | — |
| AI (`decider`, `llm`) | `decide.check()`, `model.ask()` | `decide.check()`, `model.ask()` | — | — | — | — |

TypeScript also supports `context.promise.all()`, `context.promise.any()`, `context.promise.race()`, and `context.promise.allSettled()`, plus `microvm` calls inside `context.map` callbacks.

TypeScript/JavaScript and Python also support the MicroVM extension operations. `microvm` is one job in a new MicroVM. `microvmSession` is one MicroVM shared by `vm.invoke` jobs, drawn as a container with the session handler operations inside it. The extension internals are hidden. `agentcore` and `agentcoreSession` work the same way for the AgentCore extension, and `decide.check()`, `model.ask()` and the other `decider()` and `llm()` calls show as steps with their operation as subtype.

Java also supports `DurableFuture.allOf(futures...)` and `DurableFuture.anyOf(futures...)`, plus the async operation variants (`stepAsync`, `waitAsync`, `invokeAsync`, `runInChildContextAsync`, `mapAsync`, `waitForCallbackAsync`, `waitForConditionAsync`, `withRetryAsync`).

Rust also supports `ctx.parallel_mixed()` with its `BranchSet` branches, the concurrency combinators `ctx.join_all()`, `ctx.try_join_all()`, `ctx.select_ok()`, and `ctx.race()`, plus the `.future()` and `.spawn()` builder modifiers.

Go (GA v1.0) also supports `durable.ParallelMixed()` with its `NewTypedBranch` branches, `durable.All()`, `durable.AllSettled()`, `durable.Any()`, `durable.Race()`, `durable.Join()`, and `durable.Select()`, the concurrent child context `durable.Go()`, and the async variants (`StepAsync`, `InvokeAsync`, `WaitAsync`, `RunInChildContextAsync`).

TypeScript, Python, C#, Rust, and Go custom operation subtypes (`subType` / `sub_type` / `SubType` / `WithStepSubType` / `.sub_type(...)`) are shown as annotations on the diagram.

Operations inside child contexts, retry blocks, and MicroVM sessions are drawn as nested subgraphs.

Handlers that register the OpenTelemetry plugin in source get an OTel badge and an OTel tab with the expected span tree. Detection covers TypeScript/JavaScript, Python, and Java, and follows helper functions in imported files. When a helper picks the mode at runtime, the badge shows `OTel: env` and the tooltip names the environment variable and its possible modes.

## Visual Encoding

The browser page draws every node as a card with an icon and a kind label. The shapes and colors below describe the Mermaid output.

| Node | Shape | Color |
| --- | --- | --- |
| Start / End | Stadium | Blue |
| Step | Rectangle | Green |
| Invoke | Trapezoid | Amber |
| Parallel / Map | Hexagon | Purple |
| Wait / Callback | Circle | Red |
| Condition | Diamond | Indigo |
| Loop | Rounded rectangle, body in a dashed box | Olive |
| Child Context / With Retry | Subroutine | Teal |
| MicroVM | Subroutine | Terracotta |
| AgentCore | Subroutine | Green |

## Build Mode

For visual workflow design with code generation, use the [VS Code extension](https://marketplace.visualstudio.com/items?itemName=gunnargrosch.durable-viz) (also on [Open VSX](https://open-vsx.org/extension/gunnargrosch/durable-viz)) and run **Durable Viz: Build Workflow Diagram**.

## Links

- [GitHub Repository](https://github.com/gunnargrosch/durable-viz)
- [AWS Lambda Durable Functions Documentation](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)

## License

MIT
