# Pre-release sweep

The sweep checks the local build against real handlers and recorded runs before a release. No release until it is clean: run it with the local build before you tag, and review every difference it lists.

It needs Node 22 or newer, git, npm and a built repo. It adds no dependencies. Everything it downloads goes into `.sweep/`, which git ignores.

## Order

From the repo root:

```shell
pnpm build
node scripts/sweep/clone.mjs          # once, and after sources.json changes
pnpm sweep                            # the automatic steps below
node scripts/sweep/panel-check.mjs    # manual
# independent review (review-brief.md) # manual
```

`pnpm sweep` runs these steps in order and prints a summary. It exits 1 if any step failed. `--skip <step>` leaves one out.

1. **Build check.** Each of `packages/core`, `runtime` and `cli` must have a build that is newer than its `src`. If not, it stops and tells you to run `pnpm build`.
2. **`overlay-check.mjs`.** Lays every recorded run in `packages/runtime/test-fixtures/histories` over its handler (from `recording/extra` or `examples`) and checks the overlay against the history. Clean: `no problems` and exit 0. A problem is a taken edge into an operation marked not run, a condition with no taken edge or with two, a run operation that is neither matched nor listed as unmatched, or a status without a run.
3. **`summary-check.mjs`.** Checks the text summary of every recorded run: the "Not run" list is exactly the nodes the overlay marks not run, and each line's status matches the run's status. Clean: `no problems`.
4. **`live-check.mjs`.** Does the overlay check on five real runs of the blog sample app (see `live/README.md`), with no AWS call. Clean: every run prints `ok`.
5. **`parity-check.mjs`.** Compares each example workflow across the languages it's written in (`parity.json`) with the workflow's reference file, as the JSON graph and as Mermaid. Only node IDs, source lines, field order, timeouts and text copied from the code (condition text, loop headers, caught error types, retry strategies, the OTel registration) are normalized. Clean: `Parity clean` and exit 0. A difference an SDK can't avoid goes in `parity.json` as an exception on that file, with a `reason` and the exact `json` and `mermaid` lines it allows. `--only <workflow>` checks one, `--full` prints every line.
6. **`snapshot.mjs`.** Parses every handler with the built `packages/core` and compares the result with `snapshots/`. Clean: `no differences` for every source and exit 0. Every difference is listed with the handler path and the nodes and edges that changed.
7. **`compare-release.mjs`.** Downloads the newest release from npm and compares it with the local `packages/cli/dist/bin.cjs` over every handler. Clean: no fewer operations and no new errors that aren't reviewed. Edge changes are listed for you to read. Exit 1 on an unreviewed fewer-operations line or new error.

   A fix that removes a wrong operation shows up as "fewer operations". Once you've checked such a line against the handler's code, add it to `reviewed/<release>.json` with the DV issue that explains it, for example `"examples/x.py: 3 -> 2": "DV-40: ..."`. The script then counts it as reviewed, and lists entries that are no longer seen so you can remove them. Start a new file for each release you compare against.

## Manual steps

**Panel check.** Renders recorded runs in the VS Code panel's webview in headless Chromium and writes PNGs to `.sweep/panel/`. Playwright is not a dependency. Point `PLAYWRIGHT_DIR` at an installed `playwright` package that has Chromium:

```shell
PLAYWRIGHT_DIR=$HOME/Projects/pitchline/node_modules/playwright node scripts/sweep/panel-check.mjs
PLAYWRIGHT_DIR=... node scripts/sweep/panel-check.mjs ts-try-blocks.rethrow py-ai.human
PLAYWRIGHT_DIR=... node scripts/sweep/panel-check.mjs --all
```

Clean: no page errors (exit 0) and PNGs that look right. Open them. The script cannot tell a wrong diagram from a right one. It bundles `packages/vscode/src/extension.ts` in memory with `buildWebviewHtml` exported, so nothing in the repo changes. It fails with a clear message if that function is renamed.

**Independent review.** `review-brief.md` is the prompt for a reviewer that has not seen the changes (a fresh agent or a person). Give it the brief and one file from `review-lists/`. The lists are the 119 published and community handlers reviewed for 0.19.0, as paths under `.sweep/sources/`. The reviewer compares each diagram with its code and reports only real discrepancies. Clean: every file correct, or only known limits. Before each release, update the "known limits" and "how the new version draws" paragraphs in the brief. The `sample-ai-workflows` list also has the one handler from `aws-lambda-durable-functions-callback`.

## Commands

`node scripts/sweep/clone.mjs [name...]` clones every source in `sources.json` into `.sweep/sources/<name>` at its pinned commit. It fetches only that commit and skips sources that are already there. `--update` moves sources to the latest commit of their default branch and rewrites `sources.json`. After an update, run `snapshot.mjs`, read what changed, then update the snapshots.

`node scripts/sweep/snapshot.mjs [name...]` compares. `--update` rewrites. Names limit it to some sources (`examples`, `core-test-fixtures` and `recording-extra` are the repo's own folders).

`node scripts/sweep/compare-release.mjs [version] [--brief] [--only name,name]` compares a release, the newest on npm by default. `--brief` prints edge changes as counts per file. The release is unpacked to `.sweep/releases/<version>/`, and what it draws is cached there by handler content. A first run over all 2,600 handlers takes about 10 minutes (two Node processes per handler). The next run takes about 5.

## Update snapshots after a reviewed change

A changed snapshot means the diagram for some handler changed. Read each difference in the snapshot output. If it is what the change should do, rewrite the snapshots and commit them with the code change:

```shell
node scripts/sweep/snapshot.mjs --update
git diff scripts/sweep/snapshots
```

If it is not, fix the code. Never update snapshots to make a failing sweep pass without reading the diff.

Snapshots hold only what durable-viz produces: node kinds and labels (names that appear in the handler), edges and error messages. They never hold source code.

## Add a repo

```shell
node scripts/sweep/add-source.mjs https://github.com/<owner>/<repo> [--group published|community] [--name <name>]
```

This clones the default branch into `.sweep/sources`, adds its URL, full commit SHA and license to `sources.json`, and prints how many handlers it found. The license comes from the repo's license file (`MIT-0`, `MIT`, `Apache-2.0`, or `other` if it is not one it recognises, or `none`). The group is `community` unless a license was found. Check the license yourself when it says `other`.

Then review what the handlers draw (the independent review above, with a list of the new handlers), and run `node scripts/sweep/snapshot.mjs --update <name>`.

## Licenses

`sources.json` records the license of every source. Repos with license `none` are cloned for checking only. Never copy their code into this repo: not into `examples/`, not into a test fixture, not into a snapshot. A README that says "MIT" without a license file does not count as a license. Published copies under `packages/core/test-fixtures/published` come only from `MIT-0` sources. The live runs in `live/` are the author's own code.

## Files

- `sources.json`: the repos, each with URL, commit, license and group (`sdk`, `published`, `community`).
- `lib.mjs`: shared helpers.
- `snapshots/`: what each source's handlers drew when last reviewed.
- `live/`: the recorded runs and handlers for `live-check.mjs`.
- `parity.json`: the example workflows, their files in each language and the reference, with the listed exceptions.
- `panel/vscode-stub.cjs`: stands in for the `vscode` module in the panel check.
- `review-brief.md`, `review-lists/`: the independent review.
- `reviewed/`: differences against a release that were checked against the code, with the issue that explains each.
