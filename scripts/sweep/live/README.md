# Live runs

Five runs of the blog sample app (`durable-viz-agents-sample`), recorded from a real deployment, so `live-check.mjs` runs without AWS.

- `runs/<name>.execution.json`: the execution as `get-durable-execution` returned it.
- `runs/<name>.history.json`: its events as `get-durable-execution-history` returned them.
- `handlers/`: the handlers the runs executed.

The account id in the ARNs is replaced with `123456789012`, as in the fixtures under `packages/runtime/test-fixtures`.

`handlers/order-workflow.ts` is the sample app's handler at version 10 of the function (`order-1001` to `order-1003`). `handlers/order-workflow-v11.ts` is version 11 (`order-2001-1798840791`), which adds a `check-fraud-blocklist` step the sample app's current handler no longer has. Both are kept because the histories only match the version that ran.

License: the sample app is Gunnar Grosch's own code. The sample app repo has no license file, and the copies here fall under this repo's MIT license.
