# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.19.0] - 2027-01-02

### Added

- **Exported images carry what the page shows around the diagram.** `--image`, Save PNG on the `--open` page and Save PNG in the VS Code panel took only the diagram, so an image of a handler with the OpenTelemetry plugin looked like one without it, and an image of a failed run didn't say it failed. The image now has a label above the diagram: the `OTel: <mode>` and `Telemetry` badges, and for a run the execution name, status, version, invocations, the run's error (cut to one line) and the notes that the source may not match the run. The new `--label` adds the handler's file name (without its folders) and its language, for images that sit side by side, and `--label file` or `--label language` one of them. On the `--open` page and in the VS Code panel, a **Label** menu next to **Save PNG** makes the same choice, and the chosen parts show in the title next to the OTel badge, as they will in the image. The panel remembers it, and the `durable-viz.imageLabel` setting sets its first choice. An image with nothing to label is unchanged. The label is drawn by shared code (`imageLabel` and `imageLabelScript` in the core package, `runImageLabelRows` in the runtime package), and the skill has the new flag.
- **`order-workflow` and `order-parallel` are the same program in all six languages.** New `order_workflow.py` and `OrderWorkflow.java`, and `OrderWorkflow.cs`, `order_workflow.go` and `order_workflow.rs` rewritten to match `order-workflow.ts`: a step, a parallel of two invokes, a step, an approval for totals over 5000 with a guard that returns, a step. New `order_parallel.py`, `OrderParallel.java`, `OrderParallel.cs`, `order_parallel.go` and `order_parallel.rs` match `order-parallel.ts`: a step, a parallel of four invokes, a step. All ten are recorded again or for the first time in the recording stack. `order-workflow-config` is the same program in all six languages too: a step with at-most-once semantics and a subtype, a map (flat, tolerating two failures, four at a time), an invoke as a tenant, a virtual child context, an approval callback made with `createCallback`, a retry block, a wait for condition and a combinator over a step and an invoke. New `order_workflow_config.py`, `OrderWorkflowConfig.java` and `OrderWorkflowConfig.cs` replace `order_processor_with_retry.py` and `OrderProcessorFutures.java`, and the TypeScript, Go and Rust examples are rewritten. The Python, Java and .NET examples leave out what their SDKs lack (Python has no combinator, Java has no subtype option, .NET has no retry block), and the parity check lists each as an exception with its reason. `order-workflow-otel` is the same program in the three languages whose SDKs have an OpenTelemetry plugin (TypeScript, Python, Java): `validate-order`, a `manager-approval` wait for callback and `fulfill-order`, with the plugin in invocation mode and the workflow span name `OrderWorkflow`. New `order_workflow_otel.py` and `OrderWorkflowOtel.java`, and `order-workflow-otel.ts` replaces `order_workflow_otel.ts`. They replace `order_processor_otel.py` and `OrderProcessorOtel.java`, which were different programs, and the old `OrderProcessor.java`, `OrderProcessor.cs` and `order_processor.py` are removed, since `order-workflow` covers them. Go, Rust and .NET have no OpenTelemetry span plugin. `try-blocks` is the same program in Python, Java and C# (a typed catch and a catch-all around two steps, then a rethrowing catch), and TypeScript, whose `catch` has no type, has one catch clause in its first try, listed as an exception in the parity check. `order_parallel_mixed.go` and `order_parallel_mixed.rs` are one program: three branches of different types (one with a wait and a step), a `manager-approval` wait for callback after, and at most three running at once; the Go callback subtype is left out because the Rust `wait_for_callback` builder has no subtype option.
- **`--open --live` follows a running execution.** With a deployed run (`--durable-execution-arn`, or `--function`, which picks one execution at the start), the CLI serves the page on `127.0.0.1` and a random free port, opens it, and keeps running. The banner shows **Live**. The page asks for the run every 5 seconds, slowing to every 30 seconds while nothing changes, and redraws in place, so zoom and an open details panel stay, as in the VS Code panel. It stops when the run finishes, says so, and the CLI exits with code 0 (Ctrl-C also exits 0). A run that has already finished is drawn once. `--live` without `--open`, or with `--history`, `--json` or `--image`, exits with an error. It only reads the run with the calls the CLI already makes, so it needs no new permissions, and the server answers only `GET /` and `GET /update` for requests addressed to `127.0.0.1` or `localhost`. The run signature and the back-off delays are now in the runtime package, as `runSignature`, `nextLiveDelay`, `LIVE_MIN_DELAY_MS` and `LIVE_MAX_DELAY_MS`.

### Fixed

- **Python records the retry strategy of a step.** `StepConfig(retry_strategy=RetryPresets.none())` gave the step no `retryStrategy`, as TypeScript, Java, Go, C# and Rust do. It's the strategy's name (`custom` for a lambda). It isn't drawn, but `--json` and code generation use it.
- **TypeScript and Java record a step's retry strategy written inline or kept in a variable.** `{ retryStrategy: () => ({ shouldRetry: false }) }` gave the step no `retryStrategy` in TypeScript (it is now `custom`). Java recorded none for a step at all; it now reads the strategy from the step's `StepConfig`, or from one built into a local variable and passed by name. The field isn't drawn, but `--json` and code generation use it.
- **The mode of an OpenTelemetry plugin is read when its config holds a call.** Python's `create_otel_plugin_factory(OtelPluginConfig(workflow_span_name="OrderWorkflow"), mode="invocation")` was drawn as execution mode, because the reader took the arguments up to the first closing parenthesis, the one that ends `OtelPluginConfig(...)`. The TypeScript and Java readers had the same pattern. They now match the parenthesis of the factory call.
- **Config text is written the same way in every language.** TypeScript wrote `completionConfig: { toleratedFailureCount: 2 }` as `tolerated failure count: 2`, and Go, Rust, C# and Python write `toleratedFailures:2`. TypeScript now does too (`minSuccessful:1 toleratedFailures:2 toleratedPct:10%`). Java read only the presets (`CompletionConfig.firstSuccessful()`), so `CompletionConfig.toleratedFailureCount(2)`, `minSuccessful(3)` and `toleratedFailurePercentage(0.25)` drew no completion. Python drew a child context with `ChildConfig(is_virtual=True)` as nested, and now as flat like the other languages.
- **A map branch is named after its first operation in TypeScript and Go.** They named it `each item` and drew that on the edge, and the other four languages left the edge unlabelled. Go also marked the branch as not dynamic.
- **Python and Java record the retry strategy of a retry block.** `WithRetryConfig(retry_strategy=create_retry_strategy(...))` and `WithRetryConfig.builder().retryStrategy(RetryStrategies.exponentialBackoff(...))` gave the block no `retryStrategy`, as TypeScript, Go and Rust do. It isn't drawn, but `--json` and code generation use it.
- **A Rust retry attempt's operations are drawn as run.** A `with_retry` block that isn't virtual runs each attempt in a child context named `attempt-1`, `attempt-2` and so on. The overlay didn't look inside it, so the block's steps showed as not run. The block itself counts as one run, not one more per attempt.
- **C# reads a parallel branch written as an expression that calls a generic method.** `new DurableBranch<object>("check-inventory", async (ctx, _) => await ctx.InvokeAsync<In, Out>(...))` was drawn as a plain step named after the branch, because the comma in `<In, Out>` cut the branch's lambda in two. It's now an invoke.
- **A running run stops at what it's waiting on.** A run waiting on a callback, a wait or a running step drew the edge out of it, and the next condition, as taken, as if it had got past it. The path now stops there.
- **A wait for callback that's waiting says so.** A run waiting for an answer to `waitForCallback` showed the wait as "running" in the text summary and on its card, as if code were executing. It now shows "waiting for callback" once its submitter has finished.
- **A successful run no longer takes a guard's "yes" edge.** When a guard's "no" side leads to another condition, such as `if (results.failureCount > 0) throw ...` followed by `if (event.total > 5000)`, a run that went on past both drew the guard's "yes" edge to End as taken too. The guard only checked whether the operation after it ran, and a condition has no history of its own. It now checks whether an operation after that condition ran, the same way the failed-run fix in 0.18.1 does.
- **Combinator operations started in another block are drawn in the combinator.** An operation started before an `if` or a `try` and passed to a combinator inside it stayed in the sequence, and the combinator was drawn without it. It's now a branch of the combinator, in every language.
- **C# draws a `Task.WhenAll` inside a `try`.** `try { await Task.WhenAll(a, b); } catch ...` drew the two operations and the catch but no combinator.
- **Go finds a handler that takes `struct{}`.** `func handler(ctx durable.Context, _ struct{}) (any, error)` drew Start to End with none of its operations.
- **Python finds a handler with more decorators after `@durable_execution`.** A handler such as `@durable_execution` followed by `@metrics.log_metrics(...)` was not found.
- **Python keeps a handler's body past a multi-line string.** A triple-quoted string with lines in column 0 ended the handler early, and the operations after it were lost.
- **Python reads operation names given by position.** `context.step(fn, "generate joke")` was labelled `step`. The name is read from where the SDK takes it: the second argument of `step`, `wait`, `parallel`, `run_in_child_context` and `wait_for_callback`, and the third of `map`. String constants, such as `REVIEW_OPERATION_NAME = "review"`, are read as their value.
- **Checks inside a step are not drawn as workflow conditions.** An `if` or a `throw` inside a step's function, a retry strategy or a wait strategy was drawn as a condition after the step, often with "yes" going to End.
- **`continue` and `break` skip the rest of a loop body.** `if (skip) continue` was drawn as a straight line through the body. It's now a condition whose "yes" goes back to the loop, or past it for `break`, in every language and at any depth.
- **Python ignores durable calls in docstrings.** "Uses context.invoke() calls" in a docstring drew an `invoke` node.
- **A JavaScript parallel over an array of functions draws its branches.** `context.parallel([async (ctx) => ..., ...])` drew a parallel with no branches. Each function is now a branch, even when it calls `.map`.
- **A Java operation in a ternary is drawn as conditional.** `input.containsKey("orderId") ? ... : context.step("generate-order-id", ...)` drew the step as always running.
- **Python draws a step after a nested function definition.** `context.step(judge, "judge")` after a nested `def judge` was lost.
- **The last step of a Python loop body goes back to the loop.** In a loop inside a branch that returns, the last step went to End instead of back to the loop header.
- **TypeScript finds a wait for callback with a type argument inside a branch.** `ctx.waitForCallback<Decision>(...)` inside a parallel branch was not drawn.
- **Python draws `with_retry` given a function reference.** `with_retry(context, func=drain, ...)` split over lines drew nothing. It's now a retry block with the function's operations inside it.
- **Python draws a step called in an `if` or loop header.** `if not context.step(check_leader, name="leader"):` drew the whole call as the condition's text and no step. The step is drawn before the condition (at the start of each pass for a `while`), and the condition reads `not leader`.
- **Python draws a helper's steps where the helper runs.** A nested function that takes its own `DurableContext` had its steps drawn where it was defined as well as where it ran.
- **An unnamed operation is labelled as unnamed.** `context.map(workItems, fn)` was labelled `workItems`, C#'s `ctx.WaitAsync(delay)` was labelled `delay`, and Python's `context.wait(seconds(5))` was labelled `seconds`. Besides reading like names, these labels kept the run overlay from matching the operation to its run, which has no name. Each parser now reads the name only from where its SDK takes it, and an unnamed operation is labelled with its kind, such as `map`. An unnamed C# `InvokeAsync` keeps its function name as the target.
- **C# interpolated names show `?` for the part only known at run time.** `name: $"enrich-{id}"` was labelled `enrich-{id}`, which didn't match the run's `enrich-42`. It's now `enrich-?`, as in the other languages.
- **A try block is drawn as a group, with an error edge from the group.** A `try`/`catch` was drawn as an "on error" decision after the try's last operation, so it read as if only that operation could fail into the catch (Python drew some tries as a `no <Error>` decision before the try instead). The operations in a try block are now a box labelled "try", and each catch clause is an edge from an "on error" node at the foot of the box, labelled `error` or with the caught type, such as `CallbackError`. A catch with no durable work goes to End when it rethrows or returns, and past the try when it handles the error. `finally` is on both paths. This is the same in TypeScript, Python, Java and C#. A run drawn over the source takes the error edge into the catch that ran, and no longer takes the way on from the operation that failed, including the way out of a combinator whose member failed.
- **Conditions, loops and tries inside a parallel branch are drawn.** A branch was drawn as a plain chain, so an `if` inside a branch function had no "yes" and "no" edges. A parallel inside a branch now shows its own branches too.
- **Operations started one after another and awaited later are drawn side by side.** In TypeScript, Java, Go and C#, a durable operation starts when it's called, so `const a = context.runInChildContext(...); const b = ...; await a; await b` runs `a` and `b` at the same time. It was drawn as a chain. Two or more operations started before the first of them is awaited are now a "started together" fan-out, drawn like a combinator, with one branch per operation, and its card reads "Started together" with the number of operations. The same goes for Rust's `.spawn()`. Rust's `.future()` is lazy and stays a chain. Operations whose time between start and await overlaps are one group, closing at the last await, and durable work that runs between the first start and the last await is one more branch, also for a single operation started early with a step awaited before it. A group stops at a condition, loop or try between two starts, since the operation after it may not run.
- **Rust's `tokio::try_join!` is a combinator.** Only `tokio::join!` was recognised, so handles passed to `try_join!` were drawn as plain awaits.
- **A map over a function with no durable work draws no step inside it, in every language.** Python drew a step named `branch` (or after the function), Go a step `process item`, and TypeScript a step named after a function reference, though the run has no such step. An item function with only an `if` and no durable operation, such as a guard that throws, drew the `if` as a branch in Go, TypeScript, Java and C#. Both now draw the map on its own.
- **An operation left open when a run ends isn't shown as running.** In a run that failed while a child context started alongside the failing step was still going, the context showed "running". Anything still open when the execution has ended is now "cancelled", or "stopped" for a stopped run.
- **A run takes only the side of a condition it went.** In an `if` / `else if` chain, a condition whose "yes" side starts with a try drew both its "yes" and its "no" as taken, and a later condition the run never reached drew a taken edge when a step after the whole chain ran.
- **Go parallel branches built by a function are drawn.** Branches built by a helper such as `branch := func(name string) durable.Branch[string] {...}` and listed as `branch("branch-0")` were missing, and 0.18.2 drew the helper's step once at the top level instead. Each call is now a branch, with the name it passes.
- **A `throw` inside a try goes to its catch.** A guard such as `if (bad) throw ...`, a branch that ends with `throw` (`raise`), or an `else` that only throws, inside a `try` block, was drawn going to End. It now goes to the try's "on error" node, and a rethrow from a catch goes to an enclosing try.
- **A branch that ends with `return`, `throw`, `continue` or `break` ends on every path.** When the branch ended with an `if`, loop or try with durable work before the `return`, only one way out was drawn as ending, and a catch or try block that ended that way wasn't marked at all. An `else` with only `continue` or `break` now goes to the loop instead of End. A guard at the end of a loop inside a branch that returns goes back to the loop, as in `for block in content: if "text" in block: return block`.
- **`finally` is drawn once and on every path.** A `return` or `throw` in a try block or catch skipped the `finally`, and some languages drew it once per path. It's now drawn once, a `return`, `throw`, `continue` or `break` goes through it, and a `finally` that itself returns or throws ends the run. C# catch labels show a `when` filter.
- **A Python `try ... else:` clause is drawn after the try box.** Its operations were inside the box, as if an error in them were caught.
- **`switch` and `match` are drawn as conditions.** `switch` in TypeScript, Java and C#, C# switch expressions, Python `match` and Go `select` drew their cases one after another. Each case is now a condition. A case that falls through runs into the next, `break` at any depth leaves the switch, and C#'s `goto case` and `goto default` jump to that case. Rust `match` arms with helper calls are followed.
- **Labeled `continue` and `break` are drawn.** `continue outer`, `break outer` and `break Label` out of a labeled switch or block jump to the right place in TypeScript, Java, Go and Rust.
- **An operation after `&&`, `||` or `??` is conditional.** `ok && await ctx.step(...)` (Python `and`, `or` and `x if c else y`) drew the operation as always running. It's now behind a condition with the exact logic under which it runs.
- **Durable calls in `if`, `else if` and loop headers are drawn.** A call in an `if` or `while` header was dropped in some languages, and in Python a header over several lines, an `elif` header, and more than one call in a header weren't read. The call is drawn before its condition, and a `while` header's call at the start of each pass. Several durable calls on one Python line are all drawn.
- **Loops written without braces, on one line, or as callbacks are drawn.** `for x in y: step()`, braceless bodies, and `forEach`, `for_each`, `lo.ForEach`, `ForEach`, `Parallel.ForEach` and `Parallel.For` callbacks are loops. A `return` in the callback goes to the next item.
- **Operations added to a list in a loop are drawn in their combinator or parallel.** `list.push(ctx.step(...))` in a loop, then `Promise.all(list)` (and `add`, `append`, `Add`, `BranchSet` in a loop), drew the loop and a combinator with nothing in it. The operation is now a dynamic branch.
- **Rust helper functions are followed.** A same-file `async fn` that takes the context is drawn where it's called, and an early `return` in it leaves the helper. An `Err` return ends the run when the caller uses `?`. `let ... else { continue }` is a guard.
- **Go draws multi-line `if` headers and its other `if` forms.** An `if` header over several lines, or with a function literal, wasn't read as a condition. `if err != nil { return }` after a durable call is still not drawn.
- **Pausing default retry strategies are read in every language that has them.** A step that inherits a handler's pausing default retry strategy is marked as pausing in Python, Java, Go and Rust, as in TypeScript. The .NET SDK has no pause feature.
- **Java reads the config of the handler it draws.** A file with several `DurableConfig.builder()` chains used the last value of each setting for every handler.
- **Python finds helpers passed the context.** A function called as `helper(context, ...)` is followed even without a `DurableContext` type on its parameter.
- **A named TypeScript wait shows its name.** `context.wait('cool-down', ...)` was labelled `wait: cool-down`, unlike every other operation and language. It's now `cool-down`.

## [0.18.2] - 2027-01-01

### Fixed

- **Combinators draw the operations they wait on, side by side.** Operations passed to a combinator run at the same time, but they were drawn one after another, followed by a combinator node with nothing in it, and operations written inside the call were left out. A combinator is now drawn like a parallel, with one branch per operation, whether the operation is written in the call or started earlier and passed in a variable. This covers `context.promise.all`, `allSettled`, `any` and `race` and plain `Promise.*` in TypeScript and JavaScript, `DurableFuture.allOf` and `anyOf` in Java, `All`, `Join`, `AllSettled`, `Any`, `Race` and `Select` in Go, `try_join_all`, `join_all`, `select_ok`, `race` and `tokio::join!` in Rust, and `Task.WhenAll` and `Task.WhenAny` in C#. A list built with `.map()` or its equivalent is one branch, like a map. A future passed to several combinators is drawn in the first one. A run drawn over the source shows each operation in its branch, and a combinator that records nothing of its own, such as `Promise.all`, takes its status from its operations.
- **A parallel or map that succeeded says how many branches failed.** A parallel whose branch failed still succeeds, because it hands the failure back to the handler, so its card and its line in the text summary said "succeeded" above a failed branch. An agent read that as the parallel failing. Both now add the count, such as `succeeded, 166 ms, 1 of 2 branches failed`, and map items the same way. A FLAT parallel or map, which has no branch contexts, counts failed operations.
- **A nested `Task.WhenAll` comes first.** In `Task.WhenAll(Task.WhenAll(a, b), c)` the inner combinator was drawn after the outer one. It's now drawn before it.
- **Java's `anyOf` is a race.** It resolves with the first operation to finish, successful or not, so it is drawn as a race instead of "first successful".
- **C# draws every durable call on a line.** Only the first call on a line was drawn, so `Task.WhenAll(ctx.StepAsync(..., name: "a"), ctx.StepAsync(..., name: "b"))` showed `a` and lost `b`.
- **The body of a child context inside a branch is drawn.** A child context in a parallel branch or passed to a combinator, such as Go's `durable.Go` or Java's `runInChildContextAsync`, showed only its name. Its operations are now drawn inside it, as for a child context anywhere else.
- **Combinator cards name the kind, not a JavaScript function.** The kind line on a combinator card read `Promise.all` in every language. It now reads `All`, `Any`, `Race` or `All settled`, and the card's name line keeps the call's own name.

## [0.18.1] - 2027-01-01

### Fixed

- **A run that stopped at a condition drew the path it didn't take.** A condition has no history of its own, so a condition right after another one counted as reached whenever the first one was. A run that threw on the "yes" side of a guard, such as `if (results.failureCount > 0) throw ...`, showed its "no" edge as taken. A branch into a condition now counts as taken only if something past it ran, and a finished run dims the conditions and loops it never reached, like the operations. This applies to the CLI and the VS Code panel.
- **Printed Mermaid has no `click` lines.** `durable-viz HANDLER` printed `click ... call onNodeClick(...)` lines, which do nothing in Markdown. The `--open` page and the VS Code panel keep them.
- **An empty option value is an error.** `--durable-execution-arn ""`, as from an unset shell variable, was read as no option at all, so the CLI drew the handler without the run and exited with 0. An empty value, or an empty handler path, now exits with 1.
- **An option in place of a value is an error.** `--function --status FAILED` looked up a function named `--status`, and `--image --theme dark` failed with "too many arguments". An option that needs a value and is followed by another option now exits with 1 and says which one.
- **The agent skill covers questions about a run.** Agents only loaded the skill when asked for a picture, and answered "why did my last order fail?" from the raw execution history. The skill's description now names those questions, it starts with the text summary for them, and it says what to do when the handler changed after the run's version was deployed.

## [0.18.0] - 2027-01-01

### Added

- **`--image <file>` in the CLI.** Writes the diagram to a `.png` or `.svg` file with headless Chrome, Edge or Chromium. There is no window and no click on **Save PNG**, so scripts and coding agents can use it for documents and slides. It works with deployed executions too. `--theme light|dark`, `--transparent` and `--scale <n>` (PNG only) shape the image. `DURABLE_VIZ_BROWSER` picks the browser, and `DURABLE_VIZ_BROWSER_ARGS` adds flags, such as `--no-sandbox` for Chrome in a container that runs as root. If Mermaid doesn't load from its CDN, it tries once more before it fails.
- **Find a run without its ARN.** `--function <name>` draws the newest execution of a function, and `--status FAILED` the newest failed one. It works with `--open`, `--image` and `--json`. `--list-executions` prints the newest runs with their ARNs, as a table or as JSON, with `--limit` and `--status`. Both need `lambda:ListDurableExecutionsByFunction`.
- **Agent skill.** `durable-viz --skill` prints step-by-step instructions that an agent can save as a skill, and `--skill-version` prints its version. The skill ships in the npm package, and the README has install commands for Kiro and Claude Code. `--help` now has examples and says what an agent can rely on: The `Wrote PNG: <path>` line and the exit codes.
- **Handler-level defaults.** A default step semantics or retry strategy set on the handler applies to every step that sets none of its own, in TypeScript, Python, Java, Go and Rust. A step that names its own semantics keeps them. The default retry strategy is stored as `retryStrategy` in the `--json` output and isn't drawn. The README lists the option names.
- **Can pause.** Steps and callbacks with an `onPause` hook or a pausing retry strategy (`pauseEvery`, `pause: true`) show "can pause" in TypeScript, Python, Go and Rust. The SDK feature is experimental.
- **Telemetry badge.** A handler that registers the native telemetry plugin gets a `Telemetry` badge in the CLI page and the VS Code panel, with the exporters it names in the tooltip. The plugin writes records, not spans, so there is no span tree.
- **More config forms.** C# `new CompletionConfig { MinSuccessful = 1 }` and `RetryStrategy = ...`, Python `CompletionConfig(min_successful=...)` and Rust `.retry_strategy_config(..)` are read.

### Changed

- **Node.js 22 or later.** The CLI now needs Node.js 22. Node.js 20 reached end of life in April 2026, and the AWS SDK for JavaScript drops it in its releases from January 2027. On Node.js 20, npm warns when you install, and the AWS SDK prints a warning when you draw a deployed execution. The VS Code extension is not affected, because it runs on the editor's own Node.js.

### Fixed

- **`--open` no longer says "Opened" when no browser opens.** It prints `Saved: <path>`, then a warning on stderr if the launcher fails, such as a missing `xdg-open` on a headless host. The exit code stays 0 (#22).
- **The newest runs, not the oldest.** The request for a function's executions set `ReverseOrder`, which for this Lambda API means oldest first. The VS Code extension therefore listed the 50 oldest runs of a function, so one with more than 50 opened on an old run. It now gets the newest.
- **Save PNG** scales very large diagrams down to the browser's canvas limit instead of failing.
- **Smaller SVG files.** An exported SVG writes only the styles that differ from the defaults, so files are about a tenth of their old size (3.1 MB to 380 KB for the order workflow example). It looks the same: PNGs of the examples are byte for byte identical to before.
- **OTel badge.** A telemetry plugin that lists an `OTelExporter` no longer gets an `OTel` badge. A plugin list with an array of its own (`exporters: [...]`) no longer hides an OTel plugin listed after it.
- **Python.** A step is named from its own `name=`, not from one inside its lambda (`metrics.add_metric(name=...)`), and `name="a-" + str(i)` keeps `a-` (#19). A step no longer takes the semantics of a later step within 10 lines.
- **Go.** `WithRetry(durable.MustNewRetryStrategy(...))` gets a retry label.
- **Rust.** `durable::run(move |_e, ctx| handler(.., ctx))`, a closure that forwards to a named function, is found as the entry point.
- **TypeScript.** `withDurableExecution` imported under an alias or through a namespace import is found.
- **C#, slow parses.** A comment of a few hundred characters no longer hangs the parser. The search for a workflow class in another file stops at the solution or git root, and a `WrapAsync` call inside a string literal no longer counts as a handler.
- **C#, config.** `NestingType = NestingType.Flat` in an object initializer is read and shows as `FLAT`. A `config:` argument that holds a lambda no longer hides the rest of the config.

### Known limits

- durable-viz doesn't see a default from a config built in another file, or from a variable defined elsewhere. A step that sets its own retry strategy, or takes a config the parser can't read, gets no default. Only TypeScript marks steps that inherit a pausing default retry strategy.
- durable-viz doesn't detect pause marks in Java or C#.

## [0.17.0] - 2026-12-18

### Added

- **AgentCore extension for TypeScript/JavaScript and Python.** `agentcore` is one job in a new AgentCore Runtime session. `agentcoreSession` (`agentcore_session`) is one session shared by several `session.invoke` jobs, drawn as a container with the handler's operations inside it. Both have their own node kind, card, Mermaid shape and Build mode palette entry. The extension's own session, callback, request and stop steps are hidden.
- **AI extension for TypeScript/JavaScript and Python.** Each `check`, `classify`, `label`, `score` and `ask` call on a `decider()` or `llm()` object is a step. The label is the call's `name` option, or `decider.check`, `llm.ask` and so on when there is none. The operation shows as the subtype, such as `DeciderCheck`. A call counts only when the first argument is the durable context, and the object came from the extension's factory. Namespace and aliased imports work.
- **Guard clauses.** A branch with no durable calls that ends the run, such as `if (!id) return`, `if not id: raise ...` or a `catch` that returns, is now a condition whose "yes" edge goes to End and whose "no" edge continues. Before, the condition was dropped and the diagram showed a straight line. Go's `if err != nil { return }` is left out, because it follows nearly every call. In the examples, the check after `waitForCallback` (`if (!approval.approved) return ...`) now shows up.
- **Deployed runs of AgentCore and AI calls.** AgentCore calls and session jobs match their runs, and the extension's internal operations are not listed under **Not in source**. A guard clause's "yes" edge to End is taken only in a run that returned there. Before, End was reached by the normal flow too, so the edge showed as taken in every finished run.
- Recorded runs of the AI and AgentCore examples are test fixtures, and the recording scripts have an extensions group. See `recording/README.md`.
- Examples: `agentcore.ts`, `agentcore.py`, `ai.ts` and `ai.py`.
- Condition nodes accept an optional `thenExits` for a then-branch with no durable calls that ends the run.

### Fixed

- **Step semantics use one set of names in every runtime.** The SDKs renamed `AtMostOncePerRetry` to `AtMostOnce` and `AtLeastOncePerRetry` to `AtLeastOnce`, and added `AtLeastOnceAsync`. Python showed `AT MOST ONCE`, Rust the raw name, Go nothing, and Java `AT MOST ONCE PER RETRY`. Every spelling now shows `AtMostOncePerRetry` or `AtLeastOnceAsync`. The default, at least once, shows no annotation, so an explicit `AtLeastOnce` in Python, Go and C# no longer adds one.
- Python: `@durable_execution` in a comment is no longer taken for the handler (#18).
- Python: A `return` in a block nested in a branch no longer counts as the branch returning. One-line guards such as `if x: return y` are read, and so are lambdas passed to `run_in_child_context`. A helper that only passes the context to an extension call is followed.
- Java: `if` statements without braces are read, as are `else` bodies without braces.
- TypeScript: A child context or retry callback with an expression body (`async (ctx) => ctx.step(...)`) shows its steps. Before, it showed an empty container.

### Known limits

- The AgentCore and AI extensions are experimental in the SDKs. An AI call is found only when its object is assigned from `decider()` or `llm()` in the same file.
- No MicroVM run was recorded for the tests.
- `default_step_semantics` and the handler-level default retry strategy change what an unannotated step does. They are not shown.

## [0.16.0] - 2026-12-08

### Added

- **Deployed executions.** Draw a durable execution from your AWS account over its handler, in the CLI (`--durable-execution-arn`) and in VS Code (**Durable Viz: Show Execution**). Each operation shows its status, attempts and time. Paths the run didn't take are dimmed, and failed steps get a red border. Without a handler file, the run is drawn on its own. Everything is read-only.
- **Run details.** Click a node for each run of it, its attempts, errors and retry delays. Click Start, End or **Details** for the execution itself: Timing, name, ARN, version, timeout, retention, trace header, KMS key. In VS Code, **Load input and result** fetches payloads on request. Nothing is fetched before that.
- **Version check.** The banner shows the version a run used and when it was deployed, and warns when the handler changed after that. Operations that match nothing in the file go in a **Not in source** group.
- **VS Code run banner.** Opens on the function's newest execution, with a dropdown for the 50 most recent, and **Console**, **Refresh** and **Clear** buttons.
- **Live updates in VS Code.** A running execution updates in place every 5 to 30 seconds while the panel is visible, without resetting the zoom. Turn it off with the **Live** checkbox or `durable-viz.aws.livePolling`.
- **CLI options.** `--history <file>` draws a saved `get-durable-execution-history` file without AWS calls. `--profile` and `--region` work like the AWS CLI, with the region taken from the ARN. Without `--open` or `--json`, a run prints as a text summary.
- **Date format.** `durable-viz.dateFormat` or `--date-format iso` shows dates as `2026-12-08 13:27:24` instead of in the display language's format.

### Fixed

- **Python:** A lambda with several parameters as a `map` callback (`lambda ctx, item, idx, items: ...`) was split at its commas and lost, so the map had no item branch. It now shows the steps inside it.
- **Python:** `context.invoke(function_name=..., name=...)` is labeled with the operation name, like the other runtimes, and keeps the function as its target. Before, the label was the function name and arguments on later lines were not read.
- **Java:** `runInChildContext` and `withRetry` with an expression body, such as `childCtx -> childCtx.step(...)`, show the operations inside them. Before, only block bodies (`childCtx -> { ... }`) were read.
- **TypeScript:** `completionConfig: { minSuccessful: 1 }`, the SDK 3.x form, shows as "min successful: 1" instead of the raw object text. `withRetry` with `wrapWithRunInChildContext: false` shows as flat.

### Changed

- The examples build and run against the current SDKs (JS 3.2, Python 3.1, Java 3.1, .NET 2.2, Go 1.0, Rust 1.0), and their recorded runs are the test fixtures. Diagrams are unchanged, except that tenant-id invokes target `tenant-fulfillment` and the TypeScript config example uses the SDK 3.x completion config.
- New `@durable-viz/runtime` package for the AWS side, so `core` stays free of the AWS SDK.

### Known limits

- Runs are matched to source by name. Runtime-computed names only match where the diagram shows a `?`, and unnamed operations match in order.
- A condition without durable calls in its branches leaves no trace in the history, so its edges aren't dimmed.
- No MicroVM run was recorded for the tests.
- Sending callbacks and stopping executions are not supported yet. The CLI `--open` page doesn't update live.

## [0.15.1] - 2026-12-02

### Fixed

- **Parallel and map branches show their own steps in every runtime.** A branch written as a named function, a method reference, a factory such as `func=make_branch(run)`, or an inline lambda or closure now contains its durable calls in order, each with a source line you can click. This covers Python (including `@durable_parallel_branch` and `ParallelBranch(...)`), TypeScript, Java, C#, Go and Rust. Before, such branches were empty placeholders, and the steps inside them were either repeated in the main flow or dropped. In diagrams of existing examples, the branch name moves to the edge and the nodes inside show the step names.
- **`else if` and `else` chains** (`elif` in Python). Each clause is its own condition, and a branch that does not return rejoins the flow after the last clause. Before, TypeScript dropped the `else` bodies, and the other runtimes chained every body one after another.
- An `else` branch that ends in a `return` or `throw` goes to End, and when the `else` has no durable calls the "no" path of the condition goes to End. Before, the diagram drew an edge to the next step that the run never takes.
- **`try`/`catch` and `except` blocks** in Python, TypeScript, Java and C#. A catch becomes a condition such as "on PaymentError", and a block that ends in `return` or `throw` goes to End. Before, the error path was drawn as part of the main flow. Go and Rust early returns (`if err != nil`, `if x.is_err()`) keep working and now also work next to else branches.
- A condition whose then-branch ends with a loop, such as an `except` block that undoes steps in a loop, no longer sends its "no" path into that loop. The "no" path now skips the whole branch.
- A Java parallel opened in a `try (var p = ctx.parallel(...))` resource list keeps its node and branches.
- A parallel or map node takes the call's own name, not the name of a step inside a branch (C#, Rust and Python).
- Brackets and parentheses in comments near a call no longer confuse argument parsing. In Python, `# list[BatchItem]` used to become a branch.
- A name built at runtime shows a `?` placeholder in Python f-strings, Go concatenations and `Sprintf` calls, and Java concatenations and `String.format` calls, as TypeScript already did.
- Rust `map` callbacks show their steps as one dynamic branch, like the other runtimes. A callback can be a closure, a named function or a factory.
- The End node points at the start of the final `return`, not at a closing parenthesis on its own line.
- Java reads `nestingType`, `stepSemantics` and similar flags from the call's own text, so they no longer leak in from the next statement. Rust matches a step to the `.name(...)` in its own call chain, which fixes a step that took the name of a later step.

### Added

- Condition nodes accept an optional `thenSkip`, the number of later `elif`, `else` or catch nodes that a then-branch skips when it rejoins the flow, and an optional `elseReturns` for an `else` without durable calls that ends the run. Nodes accept an optional `exits` for a branch that ends the run.

### Known limits

- TypeScript catch clauses are labeled "on error", since a catch has no declared error type. A durable call inside an `if` condition is dropped when the same chain has other durable bodies.
- C# draws a `finally` block after the catches, so a catch that returns skips it in the diagram. Catch `when (...)` filters are not shown.
- Go does not read `if x, err := ...; cond {` initializer forms or multi-line `if` headers as conditions.
- Rust `match` arms and calls to helper functions are not followed.
- Branches added in a loop are not detected in Java and Go.

## [0.15.0] - 2026-11-26

### Added

- **Lambda MicroVM extension support for TypeScript/JavaScript and Python.** The diagram shows `microvm` calls as one job, `microvmSession` calls as a container, and each `vm.invoke` as a MicroVM job inside the session. The session handler's normal durable operations appear in the same container. Import aliases and named session handlers are resolved.
- TypeScript/JavaScript also detects `microvm` calls inside `context.map` callbacks, so each dynamic branch can show its own MicroVM job.
- A MicroVM node kind with a card icon, Mermaid shape, VS Code Build mode palette entry, and codegen placeholders.
- MicroVM examples for TypeScript and Python.

### Changed

- MicroVM cards use the kind label to name the role: `MicroVM`, `MicroVM session`, or `MicroVM job`. The internal subtype line is hidden from those cards.

### Fixed

- The Python parser no longer matches `context.wait()` inside names such as `session_context.wait()`.
- The Python parser no longer inlines a nested helper at its `def` line.

## [0.14.1] - 2026-11-26

### Fixed

- Python child-context and retry helpers split across multiple lines no longer appear twice. The helper body stays inside the compound container instead of also being inlined at the top level.

## [0.14.0] - 2026-11-25

### Changed

- **New look for View mode.** The VS Code panel and the CLI `--open` page now draw nodes as dark cards with a line icon, a kind label and the node name. Start and End are yellow circles, parallel, loop and nested bodies sit in thin rounded containers, edge labels are boxed, and the legend uses the node icons.
- The diagram follows your theme. In VS Code, colors derive from the editor theme, and the diagram re-renders when you switch between light and dark. In the browser it follows the OS color scheme.
- Save PNG exports the styled diagram with a solid background and a 24px margin. Before, the export lost the page styles and clipped the labels.
- New extension icon, exported at 256x256.
- The README opens with an image of the View mode in place of a Mermaid block, with light and dark versions.
- The Source tab still shows the classic Mermaid text, so it pastes into READMEs and GitHub.

### Added

- `renderMermaid` accepts `style: 'card'`. The default `classic` output is unchanged.
- `examples/order-parallel.ts`, a short workflow with a parallel step.

### Notes

- Build mode keeps its current look.

## [0.13.0] - 2026-11-25

### Added

- **Nested operations in child contexts and retry blocks.** TypeScript/JavaScript, Python, Java, C#, Rust, and Go now attach operations inside `runInChildContext` and retry bodies. The diagram draws each container and its body in one compound dashed subgraph, with the solid workflow flow passing through the nested operations.
- The OTel tab includes nested operations in the expected span tree.

### Changed

- The VS Code extension now bundles the repo changelog in the VSIX, so the Open VSX changes page shows release notes.
- Updated the repo, CLI, and VS Code READMEs for nested operations and the compound subgraph layout.

## [0.12.2] - 2026-11-23

### Added

- Java operation coverage now includes every async variant: `stepAsync`, `waitAsync`, `invokeAsync`, `runInChildContextAsync`, `mapAsync`, `waitForCallbackAsync`, `waitForConditionAsync`, and `withRetryAsync`.
- Java code generation now emits `DurableFuture.allOf` and `DurableFuture.anyOf`.
- Python now parses the functional `handler = durable_execution(handler_fn)` entry point.
- TypeScript now resolves named handlers passed to `withDurableExecution(handler)`.
- C# now resolves workflows defined in another file, including `DurableFunction.WrapAsync(SomeClass.Method, ...)`. Click-to-navigate opens the workflow file.

### Fixed

- C# workflow signatures with nullable, array, and nested generic types now parse.
- Java `invokeAsync` now extracts the target function instead of the operation name.

### Changed

- Updated the repo and CLI READMEs with the Java async variants and C# multi-file behavior.

## [0.12.1] - 2026-11-23

### Changed

- Removed the per-node `span <name>` annotation from diagrams. Named operations already show the span name in the node label. The OTel tab keeps the span tree, attempt spans, branch children, and warnings for unnamed or duplicate names.
- Updated the repo, CLI, and VS Code READMEs to describe the badge and OTel tab without the redundant node annotation.

## [0.12.0] - 2026-11-23

### Added

- **OpenTelemetry detection.** TypeScript/JavaScript, Python, and Java handlers that register the OTel plugin now show an `OTel` badge, a `span <name>` annotation on each operation, and an OTel tab with the expected span tree. The tree includes the Workflow or Invocation root, attempt spans, branch children, and warnings for unnamed or duplicate operation names.
- Imported helper resolution. TypeScript/JavaScript and Python follow imported helper files. Java follows same-file helper methods and imported helper classes. When a helper selects the view at runtime, the badge shows `OTel: env` and its tooltip names the environment variable and possible modes.
- New examples: `order_workflow_otel.ts`, `order_processor_otel.py`, and `OrderProcessorOtel.java`.

### Changed

- The OTel badge navigates to the plugin registration line in the handler.
- Updated the repo, CLI, and VS Code READMEs with OTel detection, helper resolution, and the badge behavior.

### Fixed

- The OTel badge label no longer wraps inside the pill in a narrow panel.

## [0.11.0] - 2026-11-20

### Added

- **Rust SDK GA (v1.0.0) support.** Updated the Rust examples, parser documentation, and generated handler for the GA crate. Generated handlers now use `durable::init_default_subscriber()?`, and flat child contexts and `with_retry` blocks emit `.virtual_context()`.
- Rust parser detects `.virtual_context()` on `run_in_child_context` and `with_retry` and renders the node as flat, matching the virtual-context behavior of the GA SDK.

### Changed

- Updated the repo, CLI, and VS Code READMEs to list Rust 1.0 (GA) and the GA builder API.
- Rust code generation emits the single type parameter of GA's `ctx.invoke::<O>(...)` and the two-argument `with_retry` closure required by the SDK.
- The Rust examples use GA's `RetryDecision::retry(...)` constructor for non-exhaustive retry decisions.

### Fixed

- Clicking the End node navigated one row past the handler's last statement in every language: brace-delimited handlers landed on the closing brace (or a blank line before it), and Python landed on the blank line after the body. End now resolves to the last non-empty line inside the handler for TypeScript, Python, Java, C#, Rust, and Go (TypeScript uses the last statement's end line).

## [0.10.0] - 2026-11-16

### Added

- **Go SDK GA (v1.0.0) support.** Updated the Go examples and code generation for the GA SDK. Go code generation now emits a required `WaitStrategy` for `WaitForCondition`; a nil strategy is rejected at the call in v1.0.
- **`ParallelMixed` support.** Go `durable.ParallelMixed()` with `NewTypedBranch` branches and Rust `ctx.parallel_mixed()` with `BranchSet` branches render as parallel nodes with their named branches. The C# incremental `ctx.CreateParallel().Branch<T>()` API is also detected.
- **Custom operation subtypes.** TypeScript `subType`, Python `sub_type`, C# `SubType`, Rust `.sub_type(...)`, and Go `WithStepSubType`/`WithCallbackSubType`/`WithChildSubType` are shown as annotations on the diagram. Go code generation emits the subtype options, and the new Go and Rust examples exercise them.
- **Rust SDK 0.2 examples.** Updated the examples for the single `wait_for_callback` output type parameter, the `with_retry` attempt argument, `durable::init_default_subscriber`, and subtype labels.
- New examples: `order_parallel_mixed.go` and `order_parallel_mixed.rs`.

### Changed

- Clicking the Start or End node now navigates to the handler declaration and the end of the handler, the same way as the other nodes.
- Updated the repo, CLI, and VS Code READMEs with the covered SDK versions, new examples, `ParallelMixed`, custom subtypes, and Start/End navigation.
- Updated the Java, Python, and .NET examples for the current SDK callback signatures and .NET `SubType` config. All examples now parse with the CLI.

### Fixed

- Rust and Go parser comments and documentation now describe the supported SDK versions accurately.

## [0.9.0] - 2026-10-07

### Added

- **Loop support in View mode, all six languages.** `for`, `for...of`/`for...in`, `while`, and `do...while` (TypeScript), `for`, `while`, and `async for` (Python), `for`, enhanced `for`, `while`, and `do...while` (Java), `for`, `foreach`, `while`, and `do...while` (C#, including Allman braces), `for`, `while`, `while let`, and `loop` with labels (Rust), and every `for` form including `range` (Go). A loop that wraps durable calls becomes a `loop` node; its body is drawn in a dashed box, a dashed `next` edge returns to the loop node, and a `done` edge leaves it. Conditions, parallel nodes, and other loops nest inside the body. Literal iteration counts (`i < 3`, `range(3)`, `0..3`) are shown as `x3`.
- `buildEdges` returns to the enclosing loop header from the end of a loop body, including when the body ends with a condition or a parallel node.
- A Loop entry in the legend of the extension and the CLI HTML output. Long loop headers wrap onto several lines.
- Six loop examples (`order-batch-loop.ts`, `order_batch_loop.py`, `OrderBatchLoop.java`, `OrderBatchLoop.cs`, `order_batch_loop.rs`, `order_batch_loop.go`).

### Fixed

- Go, Rust, Java, and C# skipped the statement that directly follows an `if` block when no blank line separated them, so for example a `charge` step after `if vip { ... }` disappeared from the diagram. Python was not affected.
- Source lines of operations inside an `if` block were one too high in Go, Rust, Java, and C# (Allman-style C# was already correct), so click-to-navigate landed on the next line.
- C# and Python now locate an `if` block by its own line instead of the first identical line, which matters when the same line appears more than once.
- Condition labels lost `<`, `>`, parentheses, brackets, braces, and pipes (`order.Total > 10000` showed as `order.Total 10000`, `items.iter()` as `items.iter`). Condition and loop labels are now quoted in the Mermaid output, so they appear as written.
- CLI `--version` is read from `packages/cli/package.json` at build time instead of a hardcoded string, so it can no longer drift from the released version.
- `pnpm test` in `@durable-viz/core` ran only the test files in subdirectories under `sh`, because `**` was not expanded recursively. The script now lists both levels explicitly.

### Documentation

- README: added the missing `order_workflow_config.rs` example and fixed the code generation languages in the project structure (Go was missing).

## [0.8.0] - 2026-09-23

### Added

- **Go parser** for the [AWS Durable Execution SDK for Go](https://github.com/aws/aws-durable-execution-sdk-go) (preview, module `github.com/aws/aws-durable-execution-sdk-go`). Finds `durable.Start(handler)` / `durable.Wrap(handler)` entry points, resolves the SDK import alias, and extracts the package-level generic primitives whose name is the second argument (`durable.Step(ctx, "greet", ...)`). Resolves local string constants for dynamic names, follows same-file helper functions that accept a `durable.Context`, balances parentheses across multi-line calls so nested operations stay inside their compound node, and reads branch names from `durable.Branch[T]{Name: "..."}`. Concurrency combinators (`All`, `AllSettled`, `Any`, `Race`, `Join`, `Select`) map to the promise-combinator kinds and `Go` maps to a child context.
- **Go code generation.** The builder emits a `package main` handler with `durable.Start(handler)`, per-primitive snippets, branch literals, `WithMaxConcurrency`, `WithCompletion`, `WithNesting`, `WithChildVirtual`, `WithSemantics`, `WithRetry`, and `WithTenantID`, including conditional `time` and `aws` imports.
- Two Go examples: `order_workflow.go` (basic) and `order_workflow_config.go` (config features and combinators).
- Go support in the VS Code Build-mode palette, code-generation target, and `.go` editor title activation.
- Robust Go scanning: string, rune, and comment contents are masked before structural analysis, so durable-looking text inside them is ignored and delimiters cannot confuse brace/paren matching; nested generic type arguments are handled.

## [0.7.0] - 2026-08-25

### Added

- **Rust parser** for the [AWS Durable Execution SDK for Rust](https://github.com/aws/aws-durable-execution-sdk-rust) (preview, crate `aws-durable-execution-sdk`). Detects the fluent builder API (`ctx.step(..).name("greet").await?`), resolves the `use aws_durable_execution_sdk as <alias>;` crate alias, and handles rustfmt's split style (`ctx` on one line, `.step(` on the next) plus turbofish generics. Names resolve in layers: string literal, local `let` constant propagation, identifier fallback. Concurrency combinators (`join_all`, `try_join_all`, `select_ok`, `race`) map to the promise-combinator kinds.
- **Rust code generation.** The builder now emits a full `#[tokio::main]`/`durable::run` handler with per-primitive builder snippets, including `Branch::new(...)`, `.nesting()`, `.completion()`, `.max_concurrency()`, `.tenant_id()`, `.retry_strategy()`, and the combinator calls.
- **.NET Lambda Annotations model.** C# parser now detects the `[DurableExecution]` attribute model in addition to `DurableFunction.WrapAsync`.
- **Concurrency limit (`maxConcurrency`).** Parsed across all five languages, rendered as a `concurrency N` annotation, and emitted in TypeScript, C#, and Rust codegen.
- **Promise combinators in the builder.** Four new palette primitives (Join All, Any, Race, All Settled) for TypeScript and Rust.
- **Open VSX publishing.** The release workflow publishes to the Open VSX Registry alongside the VS Code Marketplace via the `ovsx` CLI.
- **ESLint.** Added a flat ESLint config with `typescript-eslint` and a `lint` script per package, wired into CI.
- Two Rust examples: `order_workflow.rs` (basic) and `order_workflow_config.rs` (config features and combinators).

### Changed

- Updated all three READMEs (repo, CLI, extension) for Rust support, the annotations model, and `maxConcurrency`.

### Fixed

- Removed unused variables and imports surfaced by the new lint pass across `core` and `vscode`.
- CLI `--version` now reports the actual package version (was hardcoded to `0.1.3`).

## [0.6.1] - 2026-07-24

### Added

- **.NET config feature extraction.** C# parser now detects `StepSemantics.AtMostOncePerRetry` from `StepConfig` and `TenantId` from `InvokeConfig`.
- **.NET codegen for config features.** C# codegen emits `StepConfig` and `InvokeConfig` with semantics and tenant isolation when present.

### Changed

- **.NET SDK GA compatibility.** Verified all 9 primitives against the .NET Durable Execution SDK v1.0.0.
- **Updated package READMEs.** CLI and VS Code extension READMEs now list all four languages (including C#), reflect Java GA status, and document Build mode.
- **Config feature table.** Step semantics and tenant isolation now marked as supported for .NET.

### Fixed

- **Java parser:** `withRetry` is now detected in both the old standalone form (`withRetry(ctx, ...)`) and the new instance method form (`ctx.withRetry(...)`) introduced in Java SDK v2.0.0.

## [0.6.0] - 2026-07-22

### Added

- **Build mode.** A visual workflow designer in the VS Code extension. Design the diagram first, then generate handler boilerplate.
  - Drag-and-drop palette with 11 primitives filtered by language (TS/Python/Java/C#).
  - Interactive canvas with click-to-connect edges, compound nodes for Parallel/Map, inline rename, delete, undo/redo.
  - **Conditions** auto-label `if`/`else` edges, enforce edge limits (one predecessor, two outgoing), block duplicate/cross-branch edges and self-loops. Supports nested conditions and convergence (branches merging on a shared node).
  - **Code generation** via shared codegen module (`packages/core/src/renderers/codegen.ts`) with topological sort, condition if/else branching, parallel/map branch assembly, edge routing, and variable name deduplication.
  - Mermaid preview, save/load as JSON, export PNG, auto-arrange layout.
  - Compound nodes stay at fixed size with dynamically centered children that follow when the parent is dragged.
  - Arrange button stacks disconnected nodes vertically and restores children after layout.

## [0.5.0] - 2026-06-28

### Added

- **C# (.NET) parser** for the [AWS Lambda Durable Execution SDK for .NET](https://github.com/aws/aws-lambda-dotnet/issues/2418) preview (`Amazon.Lambda.DurableExecution` 0.x). Detects all durable primitives from `IDurableContext`: `StepAsync`, `WaitAsync`, `CreateCallbackAsync`, `WaitForCallbackAsync`, `WaitForConditionAsync`, `RunInChildContextAsync`, `InvokeAsync`, `ParallelAsync`, `MapAsync`.
- Supports both the **executable** programming model (`Main` + `LambdaBootstrap`) and the **class-library** model (`[assembly: LambdaSerializer]`).
- Extracts names from C# `name:` named arguments and detects `DurableBranch<T>` patterns for parallel branches.
- Handles Allman-style `if`/`else` braces (common C# convention) for condition detection.
- Supports generic type arguments in method calls (e.g., `StepAsync<T>()`, `InvokeAsync<TPayload, TResult>()`).
- Two example files: `OrderWorkflow.cs` (executable model) and `OrderProcessor.cs` (class-library model).
- 16 test cases covering all primitives and both entry-point models.
- VS Code extension activates for `.cs` files.

## [0.4.1] - 2026-06-27

### Fixed

- Mermaid edge labels used invalid `#nbsp;` instead of `&nbsp;`, causing rendering errors
- Pipe characters (`|`) in condition node labels (e.g., `||` operators) now escaped to prevent Mermaid 11 parse errors
- Duplicate nodes generated from try/catch blocks inside condition branches (switched to `getChildStatements`)
- Dynamic step names showing generic "step" label — TypeScript now handles PropertyAccessExpression, Identifier, TemplateExpression, and CallExpression; Python now extracts function references and variable `name=` arguments; Java now supports dotted identifiers, function refs, and variable refs
- Java parser now handles nested generics in class declarations and multi-line method calls
- Broken VS Code Marketplace badge replaced with shields.io

## [0.4.0] - 2026-06-27

### Added

- **Python `with_retry` support.** Detects `with_retry(context, func, config, name?)` standalone function calls (SDK v1.6.0). Previously only supported for TypeScript and Java.
- **Java `DurableFuture.allOf()` / `DurableFuture.anyOf()` support.** Detects static `DurableFuture.allOf(futures...)` and `DurableFuture.anyOf(futures...)` calls, rendered as promise combinator nodes (same as TypeScript `context.promise.all()` / `context.promise.any()`).
- **Config-level feature extraction** across all three languages:
  - `nestingType` / `NestingType.FLAT` on parallel, map, runInChildContext, and withRetry nodes
  - `completionConfig` / completion rules (firstSuccessful, allCompleted, etc.) on parallel and map nodes
  - `stepSemantics` / `StepSemantics.AT_MOST_ONCE_PER_RETRY` on step nodes
  - `tenantId` on invoke nodes (multi-tenant isolation)
- Config annotations displayed in Mermaid node labels (e.g. `flat`, `first successful`, `AtMostOncePerRetry`, `tenant tenant-abc-123`)
- New example files exercising all new features: `order_processor_with_retry.py`, `OrderProcessorFutures.java`, `order-workflow-config.ts`

### Changed

- Updated supported primitives table in README with full three-language parity status
- Mermaid renderer now appends config annotations below node labels using `<br>` separators

## [0.3.0] - 2026-05-15

### Added

- `withRetry` primitive support for TypeScript and Java parsers
  - TypeScript: detects `withRetry(context, "name", fn, config)` calls (SDK v2.0.0-alpha.1)
  - Java: detects both `ctx.withRetry(...)` and static `withRetry(ctx, "name", ...)` calls (SDK v1.1.0)
  - Rendered as subroutine shape with teal color (same as Child Context)

## [0.2.0] - 2026-04-23

### Changed

- Java SDK support upgraded from preview to GA following the [AWS Lambda Durable Execution SDK for Java general availability announcement](https://aws.amazon.com/about-aws/whats-new/2026/04/lambda-durable-execution-java-ga/)
- Java parser now extracts parallel/map branch names from `List.of()` and `Arrays.asList()` calls
- Updated Java example to showcase `parallel` primitive
- Removed Java SDK preview limitation from documentation

## [0.1.3] - 2026-03-25

### Added

- Direction toggle (TD/LR) in browser and VS Code extension, with state persisted across auto-refresh
- Source view panel with Mermaid and JSON tabs in browser and VS Code extension
- Fade-in transition on initial load to prevent layout blink

### Fixed

- Save PNG in VS Code extension (added `img-src data:` to Content Security Policy)
- PNG export resolution for landscape (LR) diagrams by using SVG viewBox dimensions
- Direction toggle re-render centering by resetting transform and deferring fit-to-view

### Changed

- PNG export now uses transparent background instead of solid color
- PNG export resolution increased from 2x to 4x

## [0.1.2] - 2026-03-25

### Added

- Save PNG button in browser and VS Code extension

### Fixed

- npm publish configuration

## [0.1.1] - 2026-03-25

### Added

- README files with Mermaid diagram for npm and VS Code Marketplace

## [0.1.0] - 2026-03-25

### Added

- TypeScript/JavaScript parser using ts-morph AST with function-reference following and registry key resolution
- Python parser (regex-based) with `@durable_execution` decorator detection
- Java parser (regex-based, preview) with `DurableHandler` class detection
- All durable execution primitives: step, invoke, parallel, map, wait, waitForCallback, createCallback, waitForCondition, runInChildContext
- Conditional branch detection with early-return handling
- Mermaid flowchart renderer with color-coded node types
- JSON output for custom tooling
- CLI with `--open` browser output, `--json`, `--direction`, and `--name` options
- VS Code extension with interactive side panel, click-to-navigate, scroll zoom, click-drag pan, auto-refresh on save
- Browser output with dark theme, zoom controls, and color legend
