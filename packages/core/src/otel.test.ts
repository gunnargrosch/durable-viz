import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { parseFile } from './parser.js'
import { renderMermaid } from './renderers/mermaid.js'
import { detectJavaOtel, detectPythonOtel, detectTelemetry, detectTypeScriptOtel, otelModeLabel, renderOtelTree, withoutTelemetryPlugin } from './otel.js'
import type { WorkflowGraph } from './graph.js'

const examplesDir = resolve(import.meta.dirname, '../../..', 'examples')
const fixturesDir = resolve(import.meta.dirname, '..', 'test-fixtures')

describe('OpenTelemetry detection', () => {
  it('detects the TypeScript plugin factory and its mode', () => {
    const graph = parseFile(resolve(fixturesDir, 'order-workflow-otel-old.ts'))

    assert.equal(graph.otel?.mode, 'invocation')
    assert.equal(graph.otel?.workflowSpanName, 'OrderWorkflow')
    assert.equal(graph.otel?.source, 'code')
    assert.match(graph.otel?.registration ?? '', /createOtelPluginFactory/)
    assert.equal(graph.otel?.sourceLine, 12)
  })

  it('detects the Python decorator plugin factory and its mode', () => {
    const graph = parseFile(resolve(fixturesDir, 'order_processor_otel_old.py'))

    assert.equal(graph.otel?.mode, 'invocation')
    assert.equal(graph.otel?.workflowSpanName, 'Workflow')
    assert.equal(graph.otel?.source, 'code')
    assert.match(graph.otel?.registration ?? '', /create_otel_plugin_factory/)
    assert.equal(graph.otel?.sourceLine, 5)
  })

  it('detects a helper that selects the plugin from the environment', () => {
    const otel = detectTypeScriptOtel(`
      withDurableExecution(handler, { plugins: loadOtelPlugins() })
    `)

    assert.equal(otel?.mode, 'custom')
    assert.equal(otel?.registration, 'loadOtelPlugins()')
  })

  it('detects the Java unified and view-specific factories', () => {
    assert.equal(
      detectJavaOtel('DurableConfig.builder().withPlugins(OtelPlugin.factory()).build()')?.mode,
      'execution',
    )
    assert.equal(
      detectJavaOtel('DurableConfig.builder().withPlugins(OtelPlugin.factory(OtelPlugin.Mode.INVOCATION)).build()')?.mode,
      'invocation',
    )
    assert.equal(
      detectJavaOtel('DurableConfig.builder().withPlugins(InvocationOtelPlugin.factory()).build()')?.mode,
      'invocation',
    )
    assert.equal(
      detectJavaOtel('DurableConfig.builder().withPlugins(createPluginFactory()).build()')?.mode,
      undefined,
    )
  })

  it('reads the mode of a factory whose config holds a call of its own (DV-77)', () => {
    const python = detectPythonOtel(`
@durable_execution(
    plugins=[create_otel_plugin_factory(OtelPluginConfig(workflow_span_name="OrderWorkflow"), mode="invocation")],
)
def handler(event, context): ...
`)
    assert.equal(python?.mode, 'invocation')
    assert.equal(python?.workflowSpanName, 'OrderWorkflow')

    const typescript = detectTypeScriptOtel(`
withDurableExecution(handler, {
  plugins: [createOtelPluginFactory({ contextExtractor: makeExtractor(), mode: 'invocation' })],
})
`)
    assert.equal(typescript?.mode, 'invocation')

    const java = detectJavaOtel(`DurableConfig.builder().withPlugins(OtelPlugin.factory(
      OtelPlugin.Mode.EXECUTION, OtelPluginConfig.builder().workflowSpanName("A").build())).build()`)
    assert.equal(java?.mode, 'execution')
    assert.equal(java?.workflowSpanName, 'A')

    const javaInvocation = detectJavaOtel(`DurableConfig.builder().withPlugins(OtelPlugin.factory(
      OtelPlugin.Mode.INVOCATION, OtelPluginConfig.builder().workflowSpanName("A").build())).build()`)
    assert.equal(javaInvocation?.mode, 'invocation')
  })

  it('follows a relative helper and reports its runtime modes', () => {
    const graph = parseFile(resolve(fixturesDir, 'otel-helper/handler.ts'))

    assert.equal(graph.otel?.mode, 'custom')
    assert.deepEqual(graph.otel?.modes, ['execution', 'invocation'])
    assert.equal(graph.otel?.environmentVariable, 'OTEL_PLUGIN')
    assert.equal(graph.otel?.registration, 'loadOtelPlugins()')
    assert.equal(otelModeLabel(graph.otel!), 'env')

    const tree = renderOtelTree(graph)
    assert.ok(tree)
    assert.match(tree, /selected by OTEL_PLUGIN \(execution or invocation\)/)
  })

  it('follows a Python helper imported from a relative module', () => {
    const graph = parseFile(resolve(fixturesDir, 'otel-helper-python/handler.py'))

    assert.equal(graph.otel?.mode, 'custom')
    assert.deepEqual(graph.otel?.modes, ['execution', 'invocation'])
    assert.equal(graph.otel?.environmentVariable, 'OTEL_PLUGIN')
    assert.equal(detectPythonOtel('@durable_execution(plugins=[load_otel_plugins()])')?.mode, 'custom')

    const tree = renderOtelTree(graph)
    assert.ok(tree)
    assert.match(tree, /selected by OTEL_PLUGIN \(execution or invocation\)/)
  })

  it('follows a Java helper method in the same file', () => {
    const graph = parseFile(resolve(fixturesDir, 'OtelPluginHelperExample.java'))

    assert.equal(graph.otel?.mode, 'custom')
    assert.deepEqual(graph.otel?.modes, ['execution', 'invocation'])
    assert.equal(graph.otel?.environmentVariable, 'OTEL_PLUGIN_MODE')
    assert.equal(graph.otel?.registration, 'createPluginFactory()')
  })

  it('follows a Java helper imported from another class', () => {
    const graph = parseFile(resolve(fixturesDir, 'otel-helper-java/src/main/java/com/example/orders/Handler.java'))

    assert.equal(graph.otel?.mode, 'custom')
    assert.deepEqual(graph.otel?.modes, ['execution', 'invocation'])
    assert.equal(graph.otel?.environmentVariable, 'OTEL_PLUGIN_MODE')
  })

  it('leaves graphs without a plugin untouched', () => {
    const graph = parseFile(resolve(examplesDir, 'order-workflow.ts'))

    assert.equal(graph.otel, undefined)
    assert.equal(renderOtelTree(graph), undefined)
    assert.ok(!renderMermaid(graph).includes('span'))
  })

  it('renders the expected span tree', () => {
    const graph = parseFile(resolve(fixturesDir, 'order-workflow-otel-old.ts'))
    const tree = renderOtelTree(graph)

    assert.ok(tree)
    assert.match(tree, /OTel plugin: invocation mode/)
    assert.match(tree, /Workflow span: "OrderWorkflow"/)
    assert.match(tree, /Invocation/)
    assert.match(tree, /step "load-order"/)
    assert.match(tree, /attempt "load-order attempt N"/)
    assert.match(tree, /waitForCallback "manager-approval"/)
  })

  it('adds the plugin mode to the Mermaid output without repeating span names', () => {
    const graph = parseFile(resolve(fixturesDir, 'order-workflow-otel-old.ts'))
    const mermaid = renderMermaid(graph)

    assert.match(mermaid, /%% OTel plugin: invocation mode, Workflow span "OrderWorkflow"/)
    assert.ok(!mermaid.includes('span load-order'))
    assert.ok(!mermaid.includes('span manager-approval'))
  })

  it('warns about unnamed and duplicate operation names', () => {
    const graph: WorkflowGraph = {
      name: 'test',
      otel: { mode: 'execution', workflowSpanName: 'Workflow', source: 'code' },
      nodes: [
        { id: 'node_start', kind: 'start', label: 'Start' },
        { id: 'a', kind: 'step', label: 'step' },
        { id: 'b', kind: 'step', label: 'load' },
        { id: 'c', kind: 'step', label: 'load' },
        { id: 'node_end', kind: 'end', label: 'End' },
      ],
      edges: [],
    }

    const tree = renderOtelTree(graph)
    assert.ok(tree)
    assert.match(tree, /\(unnamed, span uses the operation type\)/)
    assert.match(tree, /"load" appears 2 times/)
  })
})

describe('native telemetry plugin detection', () => {
  const tsSource = `
    import { durableExecutionTelemetry, S3Exporter, OTelExporter } from '@aws/durable-execution-sdk-js-telemetry-exporter'
    export const handler = withDurableExecution(async (event, context) => {
      await context.step('a', async () => 1)
    }, {
      plugins: [durableExecutionTelemetry({ exporters: [new S3Exporter({ bucket: 'b' }), new OTelExporter({})] })],
    })
  `

  it('finds the TypeScript factory call, its line and its exporters', () => {
    const telemetry = detectTelemetry(tsSource, 'handler.ts')
    assert.equal(telemetry?.source, 'code')
    assert.equal(telemetry?.sourceLine, 6)
    assert.deepEqual(telemetry?.exporters, ['S3', 'OTel'])
  })

  it('finds the factory call in the other languages', () => {
    assert.ok(detectTelemetry('plugins=[durable_execution_telemetry(exporters=[S3Exporter()])]', 'h.py'))
    assert.ok(detectTelemetry('.withPlugins(DurableExecutionTelemetry.durableExecutionTelemetry(config))', 'H.java'))
    assert.ok(detectTelemetry('.plugin(DurableExecutionTelemetry::builder().build())', 'h.rs'))
    assert.deepEqual(
      detectTelemetry('import "github.com/aws/aws-durable-execution-sdk-go/telemetry"\ndurable.WithPlugins(telemetry.New(telemetry.Config{Exporters: []telemetry.Exporter{telemetry.NewLambdaLogExporter()}}))', 'h.go')?.exporters,
      ['LambdaLog'],
    )
  })

  it('finds nothing without the factory call, and ignores Go telemetry.New from another package', () => {
    assert.equal(detectTelemetry('export const handler = withDurableExecution(fn)', 'h.ts'), undefined)
    assert.equal(detectTelemetry('x := telemetry.New(cfg)', 'h.go'), undefined)
    assert.equal(detectTelemetry('durableExecutionTelemetry({})', 'h.cs'), undefined)
  })

  it('does not count a span exporter from an OpenTelemetry plugin as a telemetry exporter', () => {
    const source = "import { durableExecutionTelemetry } from 'x'\nplugins: [durableExecutionTelemetry({}), createOtelPluginFactory({ exporter: new OTLPTraceExporter() })]"
    assert.deepEqual(detectTelemetry(source, 'h.ts')?.exporters, [])
  })

  it('does not take an OTelExporter in the telemetry plugin for an OpenTelemetry span plugin', () => {
    assert.equal(detectTypeScriptOtel("withDurableExecution(h, { plugins: [durableExecutionTelemetry({ exporters: [new OTelExporter({})] })] })"), undefined)
    assert.equal(detectPythonOtel('@durable_execution(plugins=[durable_execution_telemetry(exporters=[OTelExporter()])])\ndef h(): pass'), undefined)
    assert.equal(detectJavaOtel('.withPlugins(DurableExecutionTelemetry.durableExecutionTelemetry(DurableExecutionTelemetryConfig.builder().exporters(List.of(new OTelExporter())).build()))'), undefined)
  })

  it('still detects a real OpenTelemetry plugin next to the telemetry plugin', () => {
    const otel = detectTypeScriptOtel("withDurableExecution(h, { plugins: [durableExecutionTelemetry({}), createOtelPluginFactory({})] })")
    assert.ok(otel)
  })

  it('removes nested calls when stripping the plugin', () => {
    assert.equal(withoutTelemetryPlugin('[durableExecutionTelemetry({ a: f(1) }), keep()]').replace(/\s/g, ''), '[,keep()]')
  })

  it('is set on the parsed graph and written to the Mermaid output as a comment', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'dv-telemetry-'))
    try {
      const file = resolve(dir, 'handler.ts')
      writeFileSync(file, tsSource)
      const graph = parseFile(file)
      assert.deepEqual(graph.telemetry?.exporters, ['S3', 'OTel'])
      assert.equal(graph.otel, undefined)
      assert.match(renderMermaid(graph), /%% Telemetry plugin: records to S3, OTel, no spans/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('plugin list scanning', () => {
  it('finds a real OpenTelemetry plugin after a telemetry plugin that has an exporters array', () => {
    const ts = detectTypeScriptOtel('withDurableExecution(h, { plugins: [durableExecutionTelemetry({ exporters: [new S3Exporter()] }), createOtelPluginFactory({})] })')
    assert.equal(ts?.mode, 'execution')
    const py = detectPythonOtel('@durable_execution(plugins=[durable_execution_telemetry(exporters=[S3Exporter()]), ExecutionOtelPluginFactory()])\ndef h(): pass')
    assert.equal(py?.mode, 'execution')
    const java = detectJavaOtel('.withPlugins(DurableExecutionTelemetry.durableExecutionTelemetry(cfg.exporters(List.of(new S3Exporter()))), OtelPlugin.factory(Mode.EXECUTION))')
    assert.equal(java?.mode, 'execution')
  })

  it('reads a plugin list whose items hold arrays of their own', () => {
    const otel = detectTypeScriptOtel('withDurableExecution(h, { plugins: [createExecutionOtelPluginFactory({ attributes: { tags: ["a", "b"] } })] })')
    assert.equal(otel?.mode, 'execution')
    assert.match(otel?.registration ?? '', /tags: \["a", "b"\]/)
  })

  it('is not thrown off by brackets in strings and comments', () => {
    const ts = detectTypeScriptOtel('withDurableExecution(h, { plugins: [durableExecutionTelemetry({ prefix: "]" }), /* ] */ createOtelPluginFactory({}), // ]\n] })')
    assert.equal(ts?.mode, 'execution')
    const py = detectPythonOtel('@durable_execution(plugins=[durable_execution_telemetry(prefix="]"),  # ]\n  ExecutionOtelPluginFactory()])\ndef h(): pass')
    assert.equal(py?.mode, 'execution')
  })

  it('reads a call that has a call inside it', () => {
    const otel = detectTypeScriptOtel('withDurableExecution(h, { plugins: loadOtelPlugins(config(), "x)") })')
    assert.equal(otel?.registration, 'loadOtelPlugins(config(), "x)")')
  })

  it('keeps a plain call and a plain name as before', () => {
    assert.equal(detectTypeScriptOtel('withDurableExecution(h, { plugins: loadOtelPlugins() })')?.registration, 'loadOtelPlugins()')
    assert.equal(detectTypeScriptOtel('withDurableExecution(h, { plugins: otelPlugins })')?.registration, 'otelPlugins')
  })
})

describe('withoutTelemetryPlugin and strings', () => {
  it('does not cut at a parenthesis inside a string', () => {
    assert.equal(withoutTelemetryPlugin('[durableExecutionTelemetry({ prefix: "(" }), createOtelPluginFactory({})]').replace(/\s/g, ''), '[,createOtelPluginFactory({})]')
    assert.equal(withoutTelemetryPlugin('[durableExecutionTelemetry({ prefix: ")" }), createOtelPluginFactory({})]').replace(/\s/g, ''), '[,createOtelPluginFactory({})]')
  })

  it('does not cut at a parenthesis inside a comment', () => {
    assert.equal(withoutTelemetryPlugin('[durableExecutionTelemetry({ /* ) */ a: 1 }), keep()]').replace(/\s/g, ''), '[,keep()]')
    assert.equal(withoutTelemetryPlugin('[durable_execution_telemetry(a=1,  # )\n b=2), keep()]').replace(/\s/g, ''), '[,keep()]')
  })

  it('finds a real OpenTelemetry plugin after a telemetry config with a parenthesis in a string', () => {
    assert.equal(detectTypeScriptOtel('withDurableExecution(h, { plugins: [durableExecutionTelemetry({ prefix: "(" }), createOtelPluginFactory({})] })')?.mode, 'execution')
  })
})

describe('telemetry detection by file extension', () => {
  it('covers every extension the TypeScript parser reads', () => {
    for (const file of ['h.ts', 'h.tsx', 'h.js', 'h.jsx', 'h.mts', 'h.mjs', 'h.cjs']) {
      assert.ok(detectTelemetry('durableExecutionTelemetry({})', file), file)
    }
  })
})
