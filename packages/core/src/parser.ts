/**
 * Parser interface and dispatch logic.
 *
 * Each language has its own parser implementation in parsers/.
 * This module provides the common interface and a parseFile()
 * entrypoint that selects the right parser by file extension.
 */

import { readFileSync } from 'node:fs'
import type { WorkflowGraph } from './graph.js'
import { detectTelemetry } from './otel.js'

export interface ParseOptions {
  /** Override the workflow name (defaults to filename). */
  name?: string
}

export interface Parser {
  /** File extensions this parser handles (e.g. ['.ts', '.js']). */
  extensions: string[]
  /** Parse a file and return its workflow graph. */
  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph
}

// Registry of available parsers — add new languages here.
import { TypeScriptParser } from './parsers/typescript.js'
import { PythonParser } from './parsers/python.js'
import { JavaParser } from './parsers/java.js'
import { CSharpParser } from './parsers/csharp.js'
import { RustParser } from './parsers/rust.js'
import { GoParser } from './parsers/go.js'

const parsers: Parser[] = [
  new TypeScriptParser(),
  new PythonParser(),
  new JavaParser(),
  new CSharpParser(),
  new RustParser(),
  new GoParser(),
]

function getParser(filePath: string): Parser {
  const ext = filePath.slice(filePath.lastIndexOf('.'))
  const parser = parsers.find((p) => p.extensions.includes(ext))
  if (!parser) {
    const supported = parsers.flatMap((p) => p.extensions).join(', ')
    throw new Error(`No parser for ${ext} files. Supported: ${supported}`)
  }
  return parser
}

/**
 * Parse a file containing a durable function handler
 * and extract its workflow graph.
 *
 * Automatically selects the parser based on file extension.
 */
export function parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
  const parser = getParser(filePath)
  const graph = parser.parseFile(filePath, options)
  if (!graph.telemetry) {
    const telemetry = detectTelemetry(readFileSync(filePath, 'utf-8'), filePath)
    if (telemetry) graph.telemetry = telemetry
  }
  return graph
}
