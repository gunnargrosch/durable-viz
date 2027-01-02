# durable-viz

[![npm](https://img.shields.io/npm/v/durable-viz)](https://www.npmjs.com/package/durable-viz)
[![VS Code Marketplace](https://vsmarketplacebadges.dev/version/gunnargrosch.durable-viz.svg)](https://marketplace.visualstudio.com/items?itemName=gunnargrosch.durable-viz)
[![Open VSX](https://img.shields.io/open-vsx/v/gunnargrosch/durable-viz)](https://open-vsx.org/extension/gunnargrosch/durable-viz)
[![CI](https://github.com/gunnargrosch/durable-viz/actions/workflows/ci.yml/badge.svg)](https://github.com/gunnargrosch/durable-viz/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-green)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Visualize and build [AWS Lambda Durable Functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) workflows. Turn your handler code into a flowchart, or design a workflow from scratch and generate boilerplate code. Neither needs a deployment. When you have one, you can also [draw a deployed execution](#deployed-executions) on top of the handler, to see which path it took, what failed and what retried.

Supports **TypeScript/JavaScript**, **Python**, **Java**, **C# (.NET)**, **Rust**, and **Go** runtimes. SDK versions covered: JS 3.x, Python 3.x, Java 3.x, .NET 2.x, Rust 1.x (GA), and Go 1.x (GA).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/order-parallel-dark.png">
    <img src="docs/order-parallel-light.png" alt="Flowchart of an order workflow: validate the order, run four invoke calls in parallel (inventory, payment, fraud screening, shipping quote), then confirm" width="880">
  </picture>
</p>

Read the [blog post](https://dev.to/gunnargrosch/visualizing-aws-lambda-durable-function-workflows-with-durable-viz-1838) for a walkthrough of the View mode with examples.

## Table of Contents

- [Quick Start](#quick-start)
- [VS Code Extension](#vs-code-extension)
- [CLI Reference](#cli-reference)
- [Use with AI Agents](#use-with-ai-agents)
- [Deployed Executions](#deployed-executions)
- [Supported Primitives](#supported-primitives)
- [How It Works](#how-it-works)
- [Examples](#examples)
- [Project Structure](#project-structure)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [License](#license)

## Quick Start

Run the CLI against any file containing a durable function handler:

```shell
npx durable-viz examples/order-workflow.ts --open
```

This parses the handler, extracts the workflow structure, and opens an interactive diagram in your browser.

To use the **Build mode** workflow designer, install the [VS Code extension](#vs-code-extension) and run **Durable Viz: Build Workflow Diagram** from the command palette.

Try the included examples:

```shell
# TypeScript
npx durable-viz examples/order-workflow.ts --open
npx durable-viz examples/order-workflow-config.ts --open
npx durable-viz examples/order-parallel.ts --open
npx durable-viz examples/microvm.ts --open
npx durable-viz examples/agentcore.ts --open
npx durable-viz examples/ai.ts --open
npx durable-viz examples/order-batch-loop.ts --open
npx durable-viz examples/order-workflow-otel.ts --open

# Python
npx durable-viz examples/order_workflow.py --open
npx durable-viz examples/order_parallel.py --open
npx durable-viz examples/microvm.py --open
npx durable-viz examples/agentcore.py --open
npx durable-viz examples/ai.py --open
npx durable-viz examples/order_workflow_config.py --open
npx durable-viz examples/order_batch_loop.py --open
npx durable-viz examples/order_workflow_otel.py --open

# Java
npx durable-viz examples/OrderWorkflow.java --open
npx durable-viz examples/OrderParallel.java --open
npx durable-viz examples/OrderWorkflowConfig.java --open
npx durable-viz examples/OrderBatchLoop.java --open
npx durable-viz examples/OrderWorkflowOtel.java --open

# C# (.NET)
npx durable-viz examples/OrderWorkflow.cs --open
npx durable-viz examples/OrderParallel.cs --open
npx durable-viz examples/OrderWorkflowConfig.cs --open
npx durable-viz examples/OrderBatchLoop.cs --open

# Rust
npx durable-viz examples/order_workflow.rs --open
npx durable-viz examples/order_parallel.rs --open
npx durable-viz examples/order_workflow_config.rs --open
npx durable-viz examples/order_parallel_mixed.rs --open
npx durable-viz examples/order_batch_loop.rs --open

# Go
npx durable-viz examples/order_workflow.go --open
npx durable-viz examples/order_parallel.go --open
npx durable-viz examples/order_workflow_config.go --open
npx durable-viz examples/order_parallel_mixed.go --open
npx durable-viz examples/order_batch_loop.go --open
```

## VS Code Extension

The extension has two modes: **View** (parse handler code and render a diagram) and **Build** (design a workflow from scratch and generate boilerplate).

### Install from a Marketplace

[Install from VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=gunnargrosch.durable-viz) or [open directly in VS Code](vscode:extension/gunnargrosch.durable-viz).

For Kiro, Cursor, VSCodium, Gitpod, Theia, and other Open VSX consumers, [install from the Open VSX Registry](https://open-vsx.org/extension/gunnargrosch/durable-viz).

You can also search **"Durable Viz"** in the Extensions panel, or run:

```shell
ext install gunnargrosch.durable-viz
```

### Install from Source

```shell
cd packages/vscode
pnpm build
npx @vscode/vsce package --no-dependencies
code --install-extension durable-viz-*.vsix
```

### Modes

| Mode | Command | Direction |
| --- | --- | --- |
| **View** | `Durable Viz: Open Lambda Durable Function Workflow` | Code → Diagram. Parses the active file and renders a Mermaid flowchart. |
| **Build** | `Durable Viz: Build Workflow Diagram` | Diagram → Code. Visual canvas for designing workflows and generating handler boilerplate. |
| **Execution** | `Durable Viz: Show Execution` | Deployed run → Diagram. Draws a durable execution over the open handler. See [Deployed Executions](#deployed-executions). |

### View Mode Usage

1. Open a file containing a durable function handler.
2. Open the command palette (`Ctrl+Shift+P` / `Cmd+Shift+P`).
3. Run **Durable Viz: Open Lambda Durable Function Workflow**.

The diagram appears in a side panel. It auto-refreshes when you save the file.

### View Mode Features

| Feature | Description |
| --- | --- |
| **Scroll zoom** | Scroll wheel to zoom in/out, zooms toward cursor |
| **Click-drag pan** | Click and drag to move around the diagram |
| **Click-to-navigate** | Click any node, including Start and End, to jump to that line in the source file |
| **Auto-refresh** | Diagram updates on file save |
| **Fit to view** | Fit button and auto-fit on open |
| **Direction toggle** | Switch between top-down (TD) and left-right (LR) layout |
| **Save PNG** | Export the diagram as a high-resolution PNG, with the OTel and Telemetry badges and the run above it. The **Label** menu next to it adds the file name, the language or both, and the panel remembers the choice |
| **Source view** | View the raw Mermaid syntax or JSON graph |
| **Execution** | Pick a deployed execution and draw it on the diagram |

### Build Mode

Build mode is a visual workflow designer that runs in a VS Code webview panel. It does not require a source file. The canvas is blank when you start.

#### Workflow

- Drag durable primitives from the palette onto an interactive canvas
- Connect nodes by clicking them in sequence to create edges. Conditions auto-label `if`/`else` branches.
- Both branches can converge on the same node (convergence) and continue after the if/else
- Nest steps inside **Parallel** and **Map** nodes (drag onto the compound parent)
- Double-click any node to rename it with an inline input
- Right-click a node or edge to delete it
- Select a target language from the palette dropdown
- Click **Generate Code** for boilerplate handler code in your chosen language

Generated code opens in a new editor tab. The palette language selector filters the available primitives and determines the output language.

#### Features

| Feature | Description |
| --- | --- |
| **Drag-and-drop palette** | 16 durable primitives, filtered by language (TS/Python/Java/C#/Rust/Go) |
| **Interactive canvas** | Click-to-connect edges, drag to reposition nodes |
| **Compound nodes** | Parallel and Map nodes can contain child branches |
| **Inline rename** | Double-click any node to rename in-place (no prompt dialogs) |
| **Delete** | Remove nodes and edges via right-click context menu or <kbd>Del</kbd> key |
| **Undo/redo** | <kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Y</kbd> for full edit history |
| **Code generation** | Generate handler boilerplate in TypeScript, Python, Java, C#, Rust, or Go |
| **Condition support** | Auto-labeled if/else edges, convergence detection, nested conditions |
| **Mermaid preview** | Overlay panel showing a Mermaid diagram of the current canvas |
| **Save/load** | Save the canvas as a JSON file and reload it later |
| **Export PNG** | Export the canvas as a high-resolution transparent PNG |
| **Auto-arrange** | Automatic layout algorithm to untangle the graph |

The extension activates for `.ts`, `.js`, `.py`, `.java`, `.cs`, `.rs`, and `.go` files. A toolbar button also appears in the editor title bar for these file types.

## CLI Reference

```
Usage: durable-viz [options] [file]

Arguments:
  file                          Path to a durable function handler file

Options:
  -d, --direction <dir>         Graph direction: TD (top-down) or LR (left-right) (default: "TD")
  -n, --name <name>             Override the workflow name
  --json                        Output the raw workflow graph as JSON
  -o, --open                    Open the diagram in your browser
  --live                        With --open and a deployed run, keep the page up to date while the run goes
  -i, --image <file>            Write the diagram to a .png or .svg file with headless Chrome, Edge or Chromium
  --theme <theme>               Colors for --image, light or dark (default: light)
  --scale <n>                   Pixels per diagram unit in a --image PNG, from 0.5 to 8 (default: 4)
  --transparent                 Leave the background out of --image
  --label [parts]               Add the handler's file name, language or both (the default) above the diagram in an image
  --durable-execution-arn <arn> Show a deployed execution, over the handler file when one is given
  --history <file>              Show an execution from a saved get-durable-execution-history file
  --function <name>             Show the newest execution of a durable function, by name or ARN
  --status <status>             With --function, pick the newest execution with this status, such as FAILED
  --list-executions             With --function, list its newest executions and exit (with --json, as JSON)
  --limit <n>                   How many executions --list-executions shows, from 1 to 1000 (default: 20)
  --profile <name>              AWS profile (defaults to AWS_PROFILE, then default)
  --region <region>             AWS Region (defaults to the region in the ARN)
  --date-format <format>        Date format on the --open page of a run, locale or iso (default: "locale")
  --skill                       Print the agent skill that ships with this version and exit
  --skill-version               Print the version of that skill and exit
  -V, --version                 Output the version number
  -h, --help                    Display help
```

The file is optional when you pass `--durable-execution-arn` or `--history`.

### Output Formats

**Mermaid** (default) prints Mermaid flowchart syntax to stdout. Paste into GitHub Markdown, Notion, or any Mermaid-compatible renderer.

```shell
durable-viz handler.ts
```

**Browser** generates a self-contained HTML file and opens it. Includes zoom controls, a legend, and light and dark themes that follow your OS setting.

```shell
durable-viz handler.ts --open
```

**Image** writes a PNG or SVG file without opening a window. The format follows the file extension: PNG for slides and documents, SVG for web pages and print, where it stays sharp at any size. It runs your installed Chrome, Edge or Chromium headless, so it needs one of them and network access to `cdn.jsdelivr.net`, which serves Mermaid. If Mermaid doesn't load, it tries once more before it fails. It works with `--durable-execution-arn` and `--history` too.

What the page shows around the diagram goes into the image as a label above it. A handler that registers the OpenTelemetry or Telemetry plugin gets its `OTel: <mode>` or `Telemetry` badge. A run's image gets the run line: the execution name, its status, version and invocations, the run's error (cut to one line), and the notes that the source may have changed since the run or has operations the run doesn't. An image of a handler with none of these has no label.

```shell
durable-viz handler.ts --image diagram.png
durable-viz handler.ts -d LR --image diagram.svg
durable-viz handler.ts --image slide.png --theme dark --transparent --scale 2
durable-viz order_workflow.py --image order.png --label
```

- `--direction LR` lays the flow out left to right, which suits a wide slide. The default is top to bottom.
- `--theme light` or `--theme dark` picks the colors. Light is the default.
- `--transparent` leaves the background out, so the image sits on a slide or page of any color.
- `--scale <n>` sets the pixels per diagram unit in a PNG, from 0.5 to 8. The default is 4. A PNG never exceeds 16,000 pixels on its longest side.
- `--label` adds the handler's file name (without its folders) and its language. `--label file` or `--label language` adds one of them. Use it when images from several handlers sit side by side. It needs a handler file. On the `--open` page, the **Label** menu next to **Save PNG** makes the same choice and shows the chosen parts in the title, and `--label` picks what it starts with.
- `--theme`, `--scale` and `--transparent` need `--image`, and `--scale` needs a `.png` path. Using them any other way is an error, so a mistake in a script stops the script instead of producing an image you didn't ask for.

**JSON** outputs the raw workflow graph (nodes, edges, source lines) for custom tooling.

```shell
durable-viz handler.ts --json
```

## Use with AI Agents

Coding agents can use `--image` to draw a workflow for a README, a pull request or a slide deck, with no window to click through.

- A successful run prints one line on stdout, `Wrote PNG: <absolute path>` or `Wrote SVG: <absolute path>`, and exits with 0. Errors go to stderr with exit code 1 (a bad command line, a handler it can't find, a browser problem) or 2 (an AWS call failed).
- It creates missing folders and overwrites an existing file without asking.
- `DURABLE_VIZ_BROWSER` sets the browser to use. `DURABLE_VIZ_BROWSER_ARGS` adds flags to it, split on whitespace.
- Chrome won't start as root, and root is the default user in a Docker container. `DURABLE_VIZ_BROWSER_ARGS=--no-sandbox` gets past it. That turns off Chrome's sandbox for a page that loads a script from a CDN, so only use it in a throwaway environment you trust.

### Install the skill

durable-viz ships an [Agent Skill](https://agentskills.io/specification) that tells an agent which format to pick, which options to use, how to check the result and what to do when something fails. Save it as `SKILL.md` in a `durable-viz` folder where your agent looks for skills:

```shell
# Kiro, for all projects. Use .kiro/skills/ in a project to share it with the team.
mkdir -p ~/.kiro/skills/durable-viz && npx -y durable-viz@latest --skill > ~/.kiro/skills/durable-viz/SKILL.md

# Claude Code, for all projects. Use .claude/skills/ in a project to share it with the team.
mkdir -p ~/.claude/skills/durable-viz && npx -y durable-viz@latest --skill > ~/.claude/skills/durable-viz/SKILL.md
```

In Kiro you can also import it from this repository. In Agent Steering & Skills, choose **Import a skill**, then **Import skill from a repository URL**, and paste `https://github.com/gunnargrosch/durable-viz/tree/main/packages/cli/skills/durable-viz`. Kiro CLI 3.7.1 or later also reads `.agents/skills/` and `~/.agents/skills/`. Other agents that support Agent Skills can use the same file, so check which folder yours reads.

The skill carries a version, a hash of its text. `durable-viz --skill-version` prints the version this CLI ships, and the skill tells your agent to compare the two and offer an update when they differ. To update by hand, run the install command again.

## Deployed Executions

The static diagram shows every path a handler can take. To see the path a real run took, draw a deployed durable execution over the handler. Each operation gets its status, how many times it ran, its attempts and its time. Operations the run never reached are dimmed, and so are the edges it didn't follow. A failed step gets a red border, and hovering a node shows its last error.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/execution-overlay-dark.png">
    <img src="docs/execution-overlay-light.png" alt="The step-retries handler with a failed run drawn over it: record-start succeeded, flaky-call succeeded after 3 attempts, and broken-call failed after 2 attempts with a red border" width="640">
  </picture>
</p>

Everything here is read-only. durable-viz doesn't send callbacks, stop executions or change anything in your account.

### From the CLI

```shell
# Over the handler: a text summary in the terminal
npx durable-viz src/handler.ts --durable-execution-arn arn:aws:lambda:us-east-1:123456789012:function:orders:3/durable-execution/run-42/abc123

# The same in the browser
npx durable-viz src/handler.ts --durable-execution-arn <arn> --open

# Without source: the run on its own
npx durable-viz --durable-execution-arn <arn> --open

# Graph, overlay and run as JSON
npx durable-viz src/handler.ts --durable-execution-arn <arn> --json
```

You don't need the ARN if you know the function. `--function` draws its newest execution, and `--status` narrows it down, which is the quick way to look at the last failure. It works with `--open`, `--image` and `--json` like an ARN does, and says on stderr which execution it picked:

```shell
# The newest run of the orders function, over its handler
npx durable-viz src/handler.ts --function orders --open

# The newest failed run, as an image
npx durable-viz src/handler.ts --function orders --status FAILED --image failed-run.png

# The 20 newest runs, with their ARNs, as a table or as JSON
npx durable-viz --function orders --list-executions
npx durable-viz --function orders --list-executions --status FAILED --limit 5 --json
```

`--function` takes a name or a function ARN. `--list-executions` only prints the list, so it doesn't combine with `--open` or `--image`. Pick an ARN from the list and pass it to `--durable-execution-arn`.

To watch a run that's still going, add `--live` to `--open`. The CLI starts a small web server on `127.0.0.1` (a random free port, reachable only from your machine), opens the page from it, and keeps running:

```shell
npx durable-viz src/handler.ts --durable-execution-arn <arn> --open --live
npx durable-viz src/handler.ts --function orders --open --live
```

The banner shows **Live**. The page asks the CLI for the run every 5 seconds, slowing to every 30 seconds while nothing changes, and redraws in place, so your zoom and an open details panel stay. It stops when the run finishes, shows that it did, and the CLI exits with code 0. Press Ctrl-C to stop earlier. With `--function`, it follows the execution it picked at the start, not newer ones. A run that's already finished is drawn once, as without `--live`. If a read fails, for example because an SSO session expired, the page shows the message and tries again every 30 seconds.

`--live` only works with `--open` and a deployed run, not with `--history` (a saved file), `--json` or `--image`. It reads the run with the same calls as the page without it (`lambda:GetDurableExecution`, `lambda:GetDurableExecutionHistory` and `lambda:GetFunctionConfiguration`), so it needs no new permissions and changes nothing in your account. The server answers only `GET /` and `GET /update`, and only for requests addressed to `127.0.0.1` or `localhost`.

Credentials come from the same chain as the AWS CLI: `--profile`, then `AWS_PROFILE`, environment variables, SSO and assume-role profiles. The region comes from the execution or function ARN. For a function name, it comes from `--region`, `AWS_REGION` or the profile. If you pass `--region` and it doesn't match the ARN, the command stops with an error.

You can also work offline from a saved history:

```shell
aws lambda get-durable-execution-history --durable-execution-arn <arn> > history.json
npx durable-viz src/handler.ts --history history.json --open
```

### From VS Code

Run **Durable Viz: Show Execution**, or click **Execution** in the diagram panel. Pick a profile, a region and a durable function, and the panel opens on its newest execution. Your choices are remembered per workspace. The `durable-viz.aws.profile` and `durable-viz.aws.region` settings set the first choice.

The banner above the diagram has the run's controls:

| Control | What it does |
| --- | --- |
| Execution dropdown | Switches between the function's 50 most recent executions |
| **Live** | Shown while a run is going. Reads the run again every 5 seconds, slowing to 30 seconds while nothing changes, and updates the panel in place without moving your zoom. Pauses while the panel is hidden and stops when the run finishes |
| **Details** | The execution as a whole (see below) |
| **Console** | Opens the execution in the Lambda console |
| **Refresh** | Loads the run and the execution list again |
| **Clear** | Back to the plain diagram |

**Live** is on by default. The `durable-viz.aws.livePolling` setting changes that, and the panel remembers your last choice. If a check fails, for example because an SSO session expired, polling stops and shows the error once. Check the box again to restart it.

### Run details

With a run drawn, clicking a node opens its details instead of jumping to the code:
- **Status and timing:** Status, start time and duration of each run. Loop iterations and map items are listed one by one.
- **Attempts:** Every attempt of a step, with its result, its error and the retry delay.
- **Other fields:** The invoke target and tenant, the callback id, any custom sub type, and the operation id.
- **Go to line:** Jumps to the operation in the handler.
- **Load input and result:** Fetches the operation's payloads, error data and stack traces. Nothing is fetched until you click it.

Click **Start**, **End** or **Details** for the execution as a whole: Status, timing, invocations, name, invocation ID, ARN, function, version, timeout, retention, X-Ray trace header, KMS key and pause details. **Load input and result** fetches the execution's own input, result and error.

Nodes without run data, such as conditions, still jump to their line. The `--open` page from the CLI has the same panel, with the source line as text and no payload button, since the page doesn't call AWS.

Dates use your system time zone. Their format follows VS Code's display language, or the browser's on the `--open` page, not your OS regional settings. For `2026-12-08 13:27:24` everywhere, set `durable-viz.dateFormat` to `iso`, or pass `--date-format iso`.

### Versions and source drift

A run is pinned to the function version it started on, but the file in your editor may be newer. The banner shows the run's version and when that version was deployed. durable-viz warns when the handler file was committed after that deploy, has uncommitted changes, or (outside git) was modified after it. Operations in the run that don't match anything in the file are drawn in a separate **Not in source** group. AgentCore and MicroVM calls match the run's job by name. The extension's own session, callback, request and stop operations are not listed. A guard clause (`if (!approved) return`) takes its "yes" edge to End only in a run that returned there.

Lambda only returns the deployment package (a bundle, jar or binary), not your source, so durable-viz compares times rather than code.

### IAM permissions

The AWS identity you run durable-viz with (your CLI credentials, or the profile the VS Code extension uses) needs these actions. The Lambda functions themselves need nothing new. Scope the resource to the functions you look at:

```json
{
  "Effect": "Allow",
  "Action": [
    "lambda:ListFunctions",
    "lambda:ListDurableExecutionsByFunction",
    "lambda:GetDurableExecution",
    "lambda:GetDurableExecutionHistory",
    "lambda:GetFunctionConfiguration"
  ],
  "Resource": "arn:aws:lambda:us-east-1:123456789012:function:orders*"
}
```

`lambda:ListFunctions` only supports `"Resource": "*"`, so give it its own statement if you scope the others. The CLI never calls `lambda:ListFunctions`, and it only needs `lambda:ListDurableExecutionsByFunction` for `--function`. The VS Code extension uses both to list your functions and their runs. Without `lambda:GetFunctionConfiguration` the overlay still works, but the banner can't show when the version was deployed or check for drift.

### How runs are matched to source

Operations are matched container by container: Steps inside a parallel branch against that branch, steps inside a child context against its body, and so on. Within one container, an operation matches a node of the same kind with the same name. A `?` in a diagram name, as in `process-?`, matches any text, so every map item lands on the one item branch. Unnamed operations match unnamed nodes of the same kind, in order. Loop iterations all land on the same node, which then shows `x3` for three runs.

## Supported Primitives

The parser detects all durable execution SDK primitives.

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

TypeScript also detects `context.promise.all()`, `context.promise.any()`, `context.promise.race()`, and `context.promise.allSettled()`, plain `Promise.all()` and its relatives over durable operations, plus `microvm` calls inside `context.map` callbacks.

TypeScript/JavaScript and Python also detect the MicroVM extension operations. `microvm` is one job in a new MicroVM. `microvmSession` is one MicroVM shared by several `vm.invoke` jobs, drawn as a container with the session handler's operations inside it. The extension's internal callback, launch, request, and terminate steps are hidden.

The AgentCore extension works the same way. `agentcore` is one job in a new AgentCore Runtime session. `agentcoreSession` is one session shared by several `session.invoke` jobs, drawn as a container with the handler's operations inside it. The extension's internal session, callback, request, and stop steps are hidden.

The AI extension's `decider()` and `llm()` objects show each call (`check`, `classify`, `label`, `score`, `ask`) as a step. The label is the `name` option, or `decider.check`, `llm.ask` and so on when none is set. The node shows the operation as its subtype, such as `DeciderCheck`. A call counts only when its first argument is the durable context, and the object was created with `decider()` or `llm()` imported from the extension.

Java also detects `DurableFuture.allOf(futures...)` and `DurableFuture.anyOf(futures...)` as promise combinators, plus the async operation variants (`stepAsync`, `waitAsync`, `invokeAsync`, `runInChildContextAsync`, `mapAsync`, `waitForCallbackAsync`, `waitForConditionAsync`, `withRetryAsync`).

Rust also detects `ctx.parallel_mixed()` with its `BranchSet` branches, the concurrency combinators `ctx.join_all()`, `ctx.try_join_all()`, `ctx.select_ok()`, and `ctx.race()`, `tokio::join!` and `tokio::try_join!` over spawned operations, plus the `.future()` and `.spawn()` builder modifiers.

Go (GA v1.0) also detects `durable.ParallelMixed()` with its `NewTypedBranch` branches, `durable.All()`, `durable.AllSettled()`, `durable.Any()`, `durable.Race()`, `durable.Join()`, and `durable.Select()`, the concurrent child context `durable.Go()`, and the `StepAsync`/`InvokeAsync`/`WaitAsync`/`RunInChildContextAsync` variants.

C# also detects `Task.WhenAll()` and `Task.WhenAny()` over durable operations.

A combinator is drawn like a parallel: one branch for each operation it waits on, whether the operation is written inside the call or started earlier and passed in a variable, because those operations run at the same time. A list built with `.map()`, `.Select()` or `.stream().map()` is one branch, like a map. Operations added to a list in a loop (`push`, `add`, `append`, `Add`) are one dynamic branch, like a map, and branches added to a parallel in a loop are dynamic too. A combinator passed to another one is drawn before it.

Operations started one after another and awaited later, with no combinator, also run at the same time: in TypeScript, Java, Go and C# an operation starts when it's called, not when it's awaited, and the same is true of a Rust `.spawn()`. Two or more operations started before the first of them is awaited are drawn as a "started together" fan-out, like a combinator with one branch per operation:

```ts
const payment = context.runInChildContext('payment', chargeCard)
const inventory = context.runInChildContext('inventory', reserveStock)
await payment
await inventory
```

Operations whose time between start and await overlaps, directly or through another operation in the group, are one group, and it closes at the last await. Durable work that runs between the first start and the last await is one more branch, since it runs while the group runs. That includes a single operation started early with a step awaited before it: the two are drawn side by side. A condition, loop or try between two starts ends the group, since the operation after it may not run. An operation awaited only inside a branch, a loop or a callback, or whose handle is passed somewhere first, keeps its place in the sequence. A Rust `.future()` is lazy and runs when it's awaited, so it stays a chain.

### Config-Level Features

The parser extracts configuration metadata and displays it as annotations on diagram nodes:

| Feature | TypeScript | Python | Java | C# | Rust | Go |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| Nesting type (`FLAT`/`NESTED`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Completion config | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Step semantics (`AtMostOnce`, `AtLeastOnceAsync`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Handler-level defaults (step semantics, retry strategy) | ✓ | ✓ | ✓ | — | ✓ | ✓ |
| Can pause (`onPause`, pausing retry strategy; experimental) | ✓ | ✓ | — | — | ✓ | ✓ |
| Tenant isolation (`tenantId`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Custom subtype (`subType`) | ✓ | ✓ | — | ✓ | ✓ | ✓ |
| Concurrency limit (`maxConcurrency`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

### OpenTelemetry instrumentation

When a handler registers the OpenTelemetry plugin in source, durable-viz shows an `OTel` badge next to the title on the `--open` page and in the VS Code panel, puts it in the label of an exported image, and opens an OTel tab with the expected span tree. Click the badge to jump to the plugin registration in the handler. The tree includes the Workflow or Invocation root, operation spans, retry attempt spans, branch children, and warnings for unnamed or duplicate operation names.

It detects the code-based registrations for the SDKs that ship an OTel plugin:

| Runtime | Detected registrations |
| --- | --- |
| TypeScript / JavaScript | `createOtelPluginFactory()`, `createExecutionOtelPluginFactory()`, `createInvocationOtelPluginFactory()`, including helpers such as `plugins: loadOtelPlugins()` |
| Python | `create_otel_plugin_factory()`, `ExecutionOtelPluginFactory`, `InvocationOtelPluginFactory`, and their exported singleton factories, including helpers |
| Java | `OtelPlugin.factory()`, `ExecutionOtelPlugin.factory()`, `InvocationOtelPlugin.factory()`, including helper methods passed to `withPlugins()` |

For TypeScript/JavaScript and Python, durable-viz follows imported helper files. For Java, it follows helper methods in the same file and imported helper classes. A helper such as `plugins: loadOtelPlugins()` reports the modes it can select and the environment variable that chooses between them.

Durable-viz reads the handler source and imported helpers only. A plugin selected through `DURABLE_EXECUTION_PLUGINS`, a Lambda layer, or deployment configuration does not show up unless the handler code references the plugin. When a helper selects the mode at runtime, the badge shows `OTel: env`, its tooltip names the environment variable and the modes it can choose, and the OTel tab lists the operation spans without assuming the Workflow or Invocation root.

A default set on the handler applies to every step that doesn't set its own, at any depth:

| Runtime | Where | Options |
| --- | --- | --- |
| TypeScript / JavaScript | The `withDurableExecution` config | `defaultStepSemantics`, `defaultRetryStrategy` |
| Python | `@durable_execution(...)` | `default_step_semantics`, `default_retry_strategy` |
| Java | `DurableConfig.builder()` | `withDefaultStepSemantics`, `withDefaultRetryStrategy` |
| Go | The `durable.Start` and `durable.Wrap` options | `WithDefaultStepSemantics`, `WithDefaultRetryStrategy` |
| Rust | `Options::builder()` | `default_step_semantics`, `default_retry_strategy`, `default_retry_strategy_config` |

A step that names its own semantics keeps them. The default retry strategy shows up as `retryStrategy` on each step in the `--json` output. The diagram doesn't draw retry strategies.

### Native telemetry plugin

The telemetry plugin (`durableExecutionTelemetry`, `durable_execution_telemetry`, `DurableExecutionTelemetry` in Java and Rust, and `telemetry.New` in Go) writes one record per execution to exporters such as S3, CloudWatch Logs, DynamoDB or an OTLP log endpoint. It creates no spans, so there's no span tree. When the handler source calls the factory, the diagram gets a `Telemetry` badge. Its tooltip lists the exporters named in the file, and clicking it in VS Code jumps to the call. An `OTelExporter` in that plugin sends logs, so it doesn't add an `OTel` badge. The .NET SDK has no telemetry plugin.

### Nested operations

Operations inside `runInChildContext`, retry blocks, and MicroVM sessions are drawn as a compound dashed subgraph. The container connects to its first body operation with a dashed edge, and the solid workflow flow exits from the last nested operation. The OTel tab shows the same nesting in the expected span tree. Click any nested node to jump to its source line.

### Try and catch

The operations in a `try` block are drawn in a dashed box labelled "try", because any of them can fail into a catch. Each catch clause is an edge from an "on error" node at the foot of the box, labelled `error` or with the caught type, such as `CallbackError`, `TimeoutError, CallbackError` or `SyncException when ex.Code == 409`, to the catch's first operation. A `throw` (`raise`) inside the block, from a guard, a branch or an `else`, goes to the "on error" node too, and a rethrow from a catch goes to an enclosing try. A catch with no durable work goes to End when it rethrows or returns, and past the try when it handles the error. This is the same in TypeScript, Python, Java and C#; Go and Rust have no try/catch. A run drawn over the source takes the error edge into the catch that ran.

`finally` operations are drawn once, after the catches. A `return`, `throw`, `continue` or `break` in the block or a catch goes through them before it leaves, and a `finally` that itself returns or throws ends the run on every path. A Python `try ... else:` clause is drawn after the box, since an error in it isn't caught.

A try whose block has no durable operations has no box. If its catch has durable work, the catch is drawn as an "on error" condition. A block that only waits on a callback created before it (`await promise`, `callback.result()`, `cb.get()`, `GetResultAsync()`) counts as having no durable operations, since the callback is drawn where it's created.

A guard clause (`if (!id) return`, `if not id: raise ...`, or a `catch` that returns) is drawn as a condition whose "yes" edge goes to End and whose "no" edge continues, even when its branch has no durable calls. Go's `if err != nil { return }` is not drawn.

### Visual Encoding

In the VS Code View mode and the browser page, every node is drawn as a card. Each card has an icon and a kind label, and the color is only an accent on the icon. Start and End are yellow circles. Cards follow your VS Code theme in the extension and your OS color scheme in the browser.

In the Mermaid output, each primitive type has a distinct shape and color:

| Node | Shape | Color |
| --- | --- | --- |
| Start / End | Stadium | Blue |
| Step | Rectangle | Green |
| Invoke | Trapezoid | Amber |
| Parallel / Map / Promise Combinators | Hexagon | Purple |
| Wait / Callback | Circle | Red |
| Condition | Diamond | Indigo |
| Loop | Rounded rectangle, body in a dashed box | Olive |
| Child Context / With Retry | Subroutine | Teal |
| MicroVM | Subroutine | Terracotta |
| AgentCore | Subroutine | Green |

Config-level details (nesting type, completion rules, step semantics, tenant isolation, custom subtypes) are shown as annotations below the node label.

## How It Works

The tool performs static analysis on your source file. It never imports, executes, or deploys your code.

### TypeScript / JavaScript

Uses [ts-morph](https://github.com/dsherret/ts-morph) to parse the AST. Finds `withDurableExecution()` calls, walks the handler body, and extracts durable primitives with their names, options, and source locations. It also resolves imported `microvm` and `microvmSession` calls, aliases, inline session handlers, and named handler references.

**Advanced features** (TypeScript only):

- **Function-reference following.** If the handler calls a helper function that accepts `DurableContext`, the parser resolves it and inlines its durable calls at the call site.
- **Registry key resolution.** For dynamic `context.parallel()` calls using `.map()` over a registry object (like a specialist map), the parser enumerates the registry keys to show all possible parallel branches.

### Python

Regex-based parser. Finds `@durable_execution` decorated handlers and extracts `context.<method>()` calls with their `name=` keyword arguments. Also detects the standalone `with_retry()` function and extracts config-level metadata (nesting type, completion config, step semantics, tenant isolation) from both keyword arguments and dict-style configs. It resolves imported `microvm` and `microvm_session` calls, import aliases, and named session handlers.

### Java

Regex-based parser. Finds classes extending `DurableHandler` and extracts `ctx.<method>()` calls from the `handleRequest` method with their string literal names. Detects `DurableFuture.allOf()` and `DurableFuture.anyOf()` static calls as promise combinators, and extracts config-level metadata from builder-pattern configs (nesting type, completion config, step semantics, tenant isolation).

### C# (.NET)

Regex-based parser. Finds `DurableFunction.WrapAsync` calls to locate the workflow function, then extracts `ctx.<Method>Async()` calls from the workflow body. Supports both the **executable** model (`Main` + `LambdaBootstrap`) and the **class-library** model (`[assembly: LambdaSerializer]`), plus the **Annotations** model (`[DurableExecution]` attribute on a method with an `IDurableContext` parameter). Extracts names from `name:` named arguments, custom `SubType` labels, and both `DurableBranch<T>` and incremental `CreateParallel().Branch<T>()` patterns for parallel branches. Handles Allman-style braces (common C# convention) for `if`/`else` condition detection. When the workflow method lives in another file, the parser resolves the class from the project tree, and click-to-navigate opens that file.

### Rust

Regex-based parser. Finds `durable::run(handler)` entry points (also `run_with_options` and `wrap`), resolves the `use aws_durable_execution_sdk as <alias>;` crate alias, and extracts the fluent builder chain: `ctx.step(..).name("greet").await?` (SDK 1.0). Handles rustfmt's split style (`ctx` on one line, `.step(` on the next) and the turbofish generics on `invoke::<T>`. Names are resolved in layers: string literal, local `let` constant propagation, then identifier fallback. Branch names come from `Branch::new("name", ..)` and `BranchSet::add("name", ..)`, `.sub_type(...)` labels are shown as annotations, `.virtual_context()` marks a child context or retry block with no record of its own, and the concurrency combinators `join_all`, `try_join_all`, `select_ok`, and `race` map to the promise-combinator kinds.

### Go

Regex-based parser for the GA Go SDK. Finds `durable.Start(handler)` (also `durable.Wrap`) entry points, resolves the SDK import alias, and extracts the package-level generic calls. The operation name is the second argument (`durable.Step(ctx, "greet", ...)`), so names come straight from the string literal, with local `const`/`:=` string-constant propagation and identifier fallback. Structural scanning runs over a length-preserving mask of the source with string, rune, and comment contents blanked, so durable-looking text inside them is ignored and delimiters cannot confuse brace/paren matching; nested generic type arguments (`durable.Invoke[map[string][]string, any](...)`) are handled too. Multi-line calls are balanced, so durable operations nested inside a branch or map callback are attributed to that compound node rather than the top level. Branch names come from `durable.Branch[T]{Name: "..."}` literals and `durable.NewTypedBranch("...")` calls for `ParallelMixed`; a map callback is one branch, named after its first operation, containing the callback's operations. `WithStepSubType`, `WithCallbackSubType`, and `WithChildSubType` labels are shown as annotations. `Go` maps to a child context, and `All`, `AllSettled`, `Any`, `Race`, `Join`, and `Select` map to the promise-combinator kinds. An `if err != nil { return }` after a durable call is not drawn, so ordinary error handling is not mistaken for a workflow condition; other `if` statements, with or without an initializer (`if x, err := f(); cond`), are.

### Conditionals

All parsers detect `if` statements that wrap durable calls and represent them as condition (diamond) nodes in the graph. When a branch ends with a `return` or `throw`, every way out of it goes to End, even after an `if`, loop or try with durable work inside the branch, and a branch that ends with `continue` or `break` goes to the loop.

`switch` statements and expressions (and Python `match`, Go `select`, Rust `match`) are a chain of conditions, one per case. A case that falls through runs into the next one, and `break` at any depth leaves the switch, as do C#'s `goto case` and `goto default`. An operation on the right of `&&`, `||` or `??` (Python `and`, `or` and `x if c else y`) is drawn behind a condition, since it only sometimes runs, and a durable call in an `if`, `else if` or loop header is drawn before its condition.

### Loops

All parsers detect loops that wrap durable calls: `for`, `for...of`/`for...in`, `while`, and `do...while` in TypeScript, Java, and C# (plus `foreach`), `for`, `while`, and `async for` in Python, `for`, `while`, `while let`, and `loop` (including labeled loops) in Rust, and every `for` form in Go (`for {`, `for cond {`, three-clause, and `range`). A loop becomes a loop node with its body in a dashed box. A dashed `next` edge returns from the last body operation to the loop node, and a `done` edge leaves it. Conditions, parallel nodes, and other loops inside the body work as usual. `continue` and `break` are drawn, including labeled ones to an outer loop, switch or block. Loop bodies without braces or on one line, and `forEach`, `for_each`, `lo.ForEach`, `ForEach`, `Parallel.ForEach` and `Parallel.For` callbacks, are loops too, where a `return` in the callback goes to the next item.

When the iteration count is a plain literal (`for (let i = 0; i < 3; i++)`, `range(3)`, `0..3`, `for range 3`) the label shows it, for example `loop: attempt < 3 x3`. Loops without durable calls in their body are left out, the same as `if` statements.

## Examples

The `examples/` directory contains sample handlers for each language:

| File | Language | Primitives |
| --- | --- | --- |
| `order-workflow.ts` | TypeScript | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `order-workflow-config.ts` | TypeScript | step, map, invoke, runInChildContext, withRetry, waitForCondition, createCallback, promise.all, config features |
| `order-parallel.ts` | TypeScript | step, parallel of four invokes, step |
| `microvm.ts` | TypeScript | microvm, microvmSession, vm.invoke, wait |
| `agentcore.ts` | TypeScript | agentcore, agentcoreSession, session.invoke, wait |
| `ai.ts` | TypeScript | decider and llm steps |
| `order-batch-loop.ts` | TypeScript | step, wait, waitForCallback, condition, loop |
| `order-workflow-otel.ts` | TypeScript | step, waitForCallback, step, OTel plugin registration |
| `try-blocks.ts` | TypeScript | step, try/catch drawn as a group with error edges |
| `started-together.ts` | TypeScript | step, wait, runInChildContext started together and awaited one at a time |
| `order_workflow.py` | Python | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `order_parallel.py` | Python | step, parallel of four invokes, step |
| `order_workflow_config.py` | Python | step, map, invoke, runInChildContext, withRetry, waitForCondition, createCallback, config features (no combinator in the Python SDK) |
| `microvm.py` | Python | microvm, microvm_session, vm.invoke, wait |
| `agentcore.py` | Python | agentcore, agentcore_session, session.invoke, wait |
| `ai.py` | Python | decider and llm steps |
| `order_batch_loop.py` | Python | step, wait, waitForCallback, condition, loop |
| `order_workflow_otel.py` | Python | step, waitForCallback, step, OTel plugin registration |
| `try_blocks.py` | Python | step, try/except with typed and bare clauses |
| `OrderWorkflow.java` | Java | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `OrderParallel.java` | Java | step, parallel of four invokes, step |
| `OrderWorkflowConfig.java` | Java | step, map, invoke, runInChildContext, withRetry, waitForCondition, createCallback, allOf, config features (no subtype option in the Java SDK) |
| `OrderBatchLoop.java` | Java | step, wait, waitForCallback, condition, loop |
| `OrderWorkflowOtel.java` | Java | step, waitForCallback, step, OTel plugin registration |
| `TryBlocks.java` | Java | step, try/catch with typed and bare clauses |
| `StartedTogether.java` | Java | stepAsync, waitAsync, runInChildContextAsync started together |
| `OrderWorkflow.cs` | C# | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `OrderParallel.cs` | C# | step, parallel of four invokes, step |
| `OrderWorkflowConfig.cs` | C# | step, map, invoke, runInChildContext, waitForCondition, createCallback, Task.WhenAll, config features (no retry block in the .NET SDK) |
| `OrderBatchLoop.cs` | C# | step, wait, waitForCallback, condition, loop |
| `TryBlocks.cs` | C# | step, try/catch with typed and bare clauses |
| `StartedTogether.cs` | C# | step, wait, runInChildContext started together and awaited one at a time |
| `order_workflow.rs` | Rust | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `order_parallel.rs` | Rust | step, parallel of four invokes, step |
| `order_workflow_config.rs` | Rust | step, map, invoke, runInChildContext, withRetry, waitForCondition, createCallback, try_join_all, config features |
| `order_parallel_mixed.rs` | Rust | parallel_mixed with BranchSet (step, wait, step branches), waitForCallback, step subtype |
| `order_batch_loop.rs` | Rust | step, wait, waitForCallback, condition, loop |
| `started_together.rs` | Rust | step, wait, child context started with `.spawn()` and awaited one at a time |
| `order_workflow.go` | Go | step, parallel of two invokes, condition around waitForCallback, guard that returns |
| `order_parallel.go` | Go | step, parallel of four invokes, step |
| `order_workflow_config.go` | Go | step, map, invoke, RunInChildContext, Retry, WaitForCondition, CreateCallback, Join, config features |
| `order_parallel_mixed.go` | Go | ParallelMixed with NewTypedBranch (step, wait, step branches), waitForCallback, step subtype |
| `order_batch_loop.go` | Go | step, wait, waitForCallback, condition, loop |
| `started_together.go` | Go | StepAsync, WaitAsync, RunInChildContextAsync started together |

```shell
npx durable-viz examples/order-workflow.ts --open
```

## Project Structure

```
durable-viz/
  packages/
    core/                         # Parser + graph model + renderers
      src/
        parser.ts                 # Parser interface + dispatch by extension
        parsers/
          typescript.ts           # TypeScript/JS parser (ts-morph AST)
          python.ts               # Python parser (regex)
          java.ts                 # Java parser (regex)
          csharp.ts               # C# parser (regex)
          rust.ts                 # Rust parser (regex)
          go.ts                   # Go parser (regex)
          c-style-loops.ts        # Loop header parsing shared by Java and C#
        graph.ts                  # WorkflowGraph model + edge builder
        renderers/
          mermaid.ts              # Mermaid flowchart renderer
          codegen.ts              # Handler code generation (TS/Python/Java/C#/Rust/Go)
        index.ts                  # Public API
    runtime/                      # Deployed executions: AWS client, history fold, matching to source
      src/
        aws/                      # Lambda client, profiles and regions, error messages
        fold.ts                   # GetDurableExecutionHistory events -> run tree
        reconcile.ts              # Run tree -> overlay on a WorkflowGraph
        render.ts                 # Standalone run graph, text summary, run banner
        details.ts                # What the details panel shows for each node
        details-panel.ts          # Details panel markup, CSS and script, shared by VS Code and the CLI page
        drift.ts                  # Source changed since the deployed version?
      test-fixtures/histories/    # Recorded runs of the examples, used by the tests
    cli/                          # npx CLI
      src/
        bin.ts                    # CLI entry point + browser HTML template
    vscode/                       # VS Code extension
      src/
        extension.ts              # Webview panels for View and Build modes, live updates
        execution.ts              # Picking and loading a deployed execution
  examples/                       # Sample handlers for each language
  recording/                      # Deploys the examples and records their histories (see recording/README.md)
  pnpm-workspace.yaml
  tsconfig.base.json
```

### Architecture

The core package is language-agnostic above the parser layer. Adding a new language means implementing the `Parser` interface (two methods: `extensions` and `parseFile`). The graph model, edge builder, and all renderers are shared.

```
View Mode:   [source file] → Parser → WorkflowGraph → Renderer → [diagram / JSON]
Build Mode:  [canvas] → cyToWorkflowGraph() → WorkflowGraph → generateCode() → [boilerplate]
                              │                          │
                      TS / Python / Java / C# / Rust / Go   Mermaid / JSON / Code
```

## Limitations

- **Same-file only.** Function-reference following resolves functions defined in the same file. Imported helpers from other files are not followed.
- **Static analysis.** The diagram shows all possible paths. To see the one a run took, [draw a deployed execution](#deployed-executions) over it. Dynamic parallel branches (from `.map()`) show all registered targets, even if a given execution only uses a subset.
- **Mermaid rendering.** Arrow routing for fan-in (multiple edges converging on one node) is controlled by Mermaid's layout engine. Complex workflows with many parallel branches may have overlapping edges.
- **Python/Java/C# parsers are regex-based.** They handle standard patterns well but may miss unusual formatting (e.g., method calls split across many lines with comments between arguments).
- **Deployed executions are matched by name.** An operation whose name is computed at runtime matches only when the diagram shows it with a `?`. Two unnamed operations of the same kind in one container are matched in order, which can be wrong when a branch skips one of them. Operations with the same name in different branches of a condition are matched to the first branch's, because the history can't tell them apart: give them different names if you want the run drawn on the right one. Conditions without durable calls in their branches leave no trace in the history, so both of their edges stay undimmed.
- **MicroVM, AgentCore and AI support is TypeScript/JavaScript and Python only.** The diagram shows the user-level `microvm`, `microvmSession`, `agentcore`, `agentcoreSession`, `vm.invoke` and `session.invoke` operations. It does not expand the extensions' internal callback, launch, request, session or stop steps. The AgentCore and AI extensions are experimental in the SDKs. Recorded runs of MicroVM, AgentCore and AI calls are test fixtures.
- **Handler defaults are read from the handler file.** durable-viz doesn't see a config built in another file, or kept in a variable defined outside the handler file. A step that sets its own retry strategy, or takes a config the parser can't read (a variable, a spread, a slice of options), gets no default.
- **The .NET SDK has no pause feature**, so C# steps are never marked as pausing. Pause marks are read in the other languages, including a pausing default retry strategy set on the handler.
- **AI calls need a visible `decider()` or `llm()` object.** Calls on an object that is not assigned from those factories in the same file are not detected.

## Contributing

Contributions are welcome. To set up the development environment:

```shell
git clone https://github.com/gunnargrosch/durable-viz.git
cd durable-viz
pnpm install
pnpm build
```

Run the CLI locally:

```shell
node packages/cli/dist/bin.cjs examples/order-workflow.ts --open
```

Test the VS Code extension by pressing `F5` in the `packages/vscode` directory to launch the Extension Development Host.

Before a release, run the sweep: `pnpm sweep` checks the build against recorded runs, real sample handlers and the last npm release. See [scripts/sweep/README.md](scripts/sweep/README.md).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for a detailed list of changes.

## License

MIT
