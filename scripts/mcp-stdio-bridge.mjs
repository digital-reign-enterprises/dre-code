#!/usr/bin/env node
// Zero-dependency stdio-to-HTTP MCP relay for stdio-only clients (e.g. Claude Desktop).
// Forwards newline-delimited JSON-RPC messages from stdin to DRE Code's running
// localhost MCP Workspace Server and writes JSON-RPC responses back to stdout.

import { createInterface } from 'node:readline'

const url = process.env.DRE_MCP_URL || process.argv[2]
const token = process.env.DRE_MCP_TOKEN || process.argv[3] || ''

if (!url) {
  process.stderr.write('[dre-mcp-bridge] Missing DRE_MCP_URL environment variable or URL argument.\n')
  process.exit(1)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let parsed = null
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: trimmed
    })

    if (res.status === 202 || res.status === 204) return

    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    const bodyText = await res.text()

    if (!res.ok) {
      if (parsed && parsed.id !== undefined) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32000, message: `DRE Code MCP server HTTP ${res.status}: ${bodyText.slice(0, 300)}` }
          }) + '\n'
        )
      }
      return
    }

    if (contentType.includes('text/event-stream')) {
      for (const rawLine of bodyText.split(/\r?\n/)) {
        if (rawLine.startsWith('data:')) {
          const payload = rawLine.slice(5).trim()
          if (payload) process.stdout.write(payload + '\n')
        }
      }
      return
    }

    if (bodyText.trim()) {
      // Ensure single-line JSON-RPC framing over stdout
      try {
        process.stdout.write(JSON.stringify(JSON.parse(bodyText)) + '\n')
      } catch {
        process.stdout.write(bodyText.trim() + '\n')
      }
    }
  } catch (err) {
    if (parsed && parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: {
            code: -32001,
            message: `Could not reach DRE Code MCP server (${url}). Make sure DRE Code is open. (${err instanceof Error ? err.message : String(err)})`
          }
        }) + '\n'
      )
    }
  }
})
