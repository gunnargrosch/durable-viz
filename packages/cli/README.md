# durable-viz

[![npm](https://img.shields.io/npm/v/durable-viz)](https://www.npmjs.com/package/durable-viz)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Static analysis for [AWS Lambda Durable Functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) workflows. Parses handler code and renders an interactive flowchart, without deploying anything. When you have a deployment, it can also draw a real execution over the handler.

Supports **TypeScript/JavaScript**, **Python**, **Java**, **C# (.NET)**, **Rust**, and **Go** runtimes. SDK versions covered: JS 3.x, Python 3.x, Java 3.x, .NET 2.x, Rust 1.x (GA), and Go 1.x (GA).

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

## Deployed Executions

Draw a deployed durable execution over its handler to see the path it took. Each operation shows its status, attempts and time. Operations the run never reached, and edges it didn't follow, are dimmed.

```shell
durable-viz handler.ts --durable-execution-arn <arn> --open
durable-viz --durable-execution-arn <arn> --open        # the run on its own
durable-viz handler.ts --history history.json --open    # from a saved history
durable-viz handler.ts --function orders --open         # the newest run of a function
durable-viz handler.ts --durable-execution-arn <arn> --open --live   # follow a running execution
durable-viz handler.ts --function orders --status FAILED --image failed-run.png
durable-viz --function orders --list-executions         # the newest runs, with their ARNs
```

In the browser, click a node to see each run of it, its attempts and errors, or click Start, End or **Details** for the execution itself. Without `--open` or `--json` you get a text summary. Credentials and region work like the AWS CLI. `--function` takes a name or a function ARN, draws the newest execution, and says on stderr which one it picked. `--list-executions` only prints the list, so it doesn't combine with `--open` or `--image`. `--open --live` serves the page on `127.0.0.1` and keeps it up to date while the run goes (every 5 to 30 seconds), until the run finishes or you press Ctrl-C. It needs a deployed run, not `--history`. The views are read-only. The AWS identity you run durable-viz with needs `lambda:GetDurableExecution`, `lambda:GetDurableExecutionHistory` and, for the deploy time, `lambda:GetFunctionConfiguration` on the functions you look at. `--function` and `--list-executions` also need `lambda:ListDurableExecutionsByFunction`. See the [main README](https://github.com/gunnargrosch/durable-viz#deployed-executions) for details.

## Output Formats

**Mermaid** (default) prints Mermaid flowchart syntax to stdout. Paste into GitHub Markdown, Notion, or any Mermaid-compatible renderer.

```shell
durable-viz handler.ts
```

**Browser** generates a self-contained HTML file and opens it.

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

**JSON** outputs the raw workflow graph for custom tooling.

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

TypeScript also supports `context.promise.all()`, `context.promise.any()`, `context.promise.race()`, and `context.promise.allSettled()`, plain `Promise.all()` and its relatives over durable operations, plus `microvm` calls inside `context.map` callbacks.

TypeScript/JavaScript and Python also support the MicroVM extension operations. `microvm` is one job in a new MicroVM. `microvmSession` is one MicroVM shared by `vm.invoke` jobs, drawn as a container with the session handler operations inside it. The extension internals are hidden. `agentcore` and `agentcoreSession` work the same way for the AgentCore extension, and `decide.check()`, `model.ask()` and the other `decider()` and `llm()` calls show as steps with their operation as subtype.

Java also supports `DurableFuture.allOf(futures...)` and `DurableFuture.anyOf(futures...)`, plus the async operation variants (`stepAsync`, `waitAsync`, `invokeAsync`, `runInChildContextAsync`, `mapAsync`, `waitForCallbackAsync`, `waitForConditionAsync`, `withRetryAsync`).

Rust also supports `ctx.parallel_mixed()` with its `BranchSet` branches, the concurrency combinators `ctx.join_all()`, `ctx.try_join_all()`, `ctx.select_ok()`, and `ctx.race()`, `tokio::join!` over spawned operations, plus the `.future()` and `.spawn()` builder modifiers.

Go (GA v1.0) also supports `durable.ParallelMixed()` with its `NewTypedBranch` branches, `durable.All()`, `durable.AllSettled()`, `durable.Any()`, `durable.Race()`, `durable.Join()`, and `durable.Select()`, the concurrent child context `durable.Go()`, and the async variants (`StepAsync`, `InvokeAsync`, `WaitAsync`, `RunInChildContextAsync`).

C# also supports `Task.WhenAll()` and `Task.WhenAny()` over durable operations.

A combinator is drawn like a parallel: one branch for each operation it waits on, whether the operation is written inside the call or started earlier and passed in a variable, because those operations run at the same time. A list built with `.map()`, `.Select()` or `.stream().map()` is one branch, like a map. Operations added to a list in a loop stay where they are, and the combinator is drawn on its own. A few forms aren't drawn side by side yet: operations started without waiting and then awaited one at a time, with no combinator, members started in a different block from the combinator, such as before an `if`, and a combinator passed to another one, which is drawn before it. Those operations keep their place in the sequence.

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
