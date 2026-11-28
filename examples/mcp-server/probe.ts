import { strict as assert } from "node:assert"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { Client, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { createMcpAnalytics } from "kansoku-mcp"

import { fromEnvironment, openHttp } from "./sample.ts"

type Environment = Record<string, string>

function client(name: string, stateless = false) {
  return new Client(
    { name, version: "1.0.0" },
    stateless ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined,
  )
}

export async function invoke(target: Client, checkUnknown = true) {
  const listed = await target.listTools()
  const regular = await target.callTool({ name: "search", arguments: { fixture: "success" } })
  // Keep the browser journey's calls on distinct occurrence timestamps.
  if (!checkUnknown) await delay(5)
  const failed = await target.callTool({ name: "search", arguments: { fixture: "failure" } })
  assert.equal(regular.isError, undefined)
  assert.equal(failed.isError, true)
  let unknown: number | undefined
  if (checkUnknown) {
    try {
      await target.callTool({
        name: "unregistered-sentinel",
        arguments: { private: "argument-sentinel" },
      })
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
      unknown = error.code
    }
    assert.ok(unknown, "unknown tool did not reject")
  }
  return { listed, regular, failed, unknown }
}

export async function stdio(env: Environment, instrumented = true) {
  const target = client("KansokuProbe")
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("serve.ts", import.meta.url)), "stdio"],
    env: { ...env, KANSOKU_MCP_DISABLED: instrumented ? "0" : "1" },
    stderr: "pipe",
  })
  let stderr = ""
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  try {
    await target.connect(transport)
    return await invoke(target)
  } finally {
    await target.close()
    assert.ok(!stderr.includes("argument-sentinel") && !stderr.includes("unregistered-sentinel"))
  }
}

export async function httpClient(url: string, name: string, unlinked = false) {
  const target = client(name, unlinked)
  const transport = new StreamableHTTPClientTransport(new URL(url))
  await target.connect(transport)
  return {
    target,
    async close() {
      try {
        if (!unlinked && transport.sessionId) await transport.terminateSession()
      } finally {
        await target.close()
      }
    },
  }
}

export async function http(env: Environment, instrumented = true, journey = false) {
  const analytics = instrumented ? fromEnvironment(env) : undefined
  const http = await openHttp(analytics)
  try {
    const first = await httpClient(http.url, "KansokuProbe")
    const related = async () => {
      try {
        return await invoke(first.target, !journey)
      } finally {
        await first.close()
      }
    }
    if (journey) {
      const result = await related()
      const stateless = await httpClient(http.url + "/stateless", "KansokuSecond", true)
      try {
        const call = await stateless.target.callTool({
          name: "search",
          arguments: { fixture: "success" },
        })
        assert.equal(call.isError, undefined)
      } finally {
        await stateless.close()
      }
      return result
    }
    return await related()
  } finally {
    await http.close()
    await analytics?.close()
  }
}

async function verifyAmbiguousDelivery(env: Environment) {
  const attempts: string[] = []
  const analytics = createMcpAnalytics({
    endpoint: env.KANSOKU_MCP_ENDPOINT!,
    writeKey: env.KANSOKU_MCP_WRITE_KEY!,
    server: (env.KANSOKU_MCP_SERVER ?? "example-docs") + "-retry",
    retryBaseDelayMs: 1,
    fetch: async (url, options) => {
      attempts.push(String(options.body))
      const response = await fetch(url, options)
      assert.equal(response.status, 202)
      if (attempts.length === 1) {
        await response.arrayBuffer()
        throw new Error("Simulated lost acknowledgement")
      }
      return response
    },
  })
  analytics.wrapCall(
    () => "search",
    () => ({ content: [] }),
  )()
  await analytics.close()
  assert.equal(analytics.droppedCount(), 0)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
}

if (import.meta.main) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[0].startsWith("KANSOKU_MCP_") && entry[1] !== undefined,
    ),
  )
  if (!env.KANSOKU_MCP_ENDPOINT || !env.KANSOKU_MCP_WRITE_KEY)
    throw new Error("Required MCP probe needs a service endpoint and write key")
  if (process.argv.includes("--journey")) {
    await http(env, true, true)
    console.log(JSON.stringify({ calls: 3, failedCalls: 1, linkedCalls: 2, observedSessions: 1 }))
  } else {
    assert.deepEqual(await stdio(env), await stdio(env, false))
    assert.deepEqual(await http(env), await http(env, false))
    await verifyAmbiguousDelivery(env)
    console.log(JSON.stringify({ cases: 3, skipped: 0, result: "passed" }))
  }
}
