import { expect, test } from "bun:test"

import { http, httpClient, invoke, stdio } from "./probe.ts"
import { fromEnvironment, openHttp } from "./sample.ts"

const nativeTest = test.skipIf(process.env.KANSOKU_TEST_NO_DOM !== "1")

interface Event {
  source: string
  eventName: string
  sessionId?: string
  properties: Record<string, unknown>
}

function receiver() {
  const events: Event[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        new URL(request.url).pathname !== "/v1/batch" ||
        request.headers.get("authorization") !== "Bearer example-write-key"
      )
        return new Response(null, { status: 403 })
      const batch = (await request.json()) as Event[]
      events.push(...batch)
      return Response.json({ accepted: batch.length, rejected: [] }, { status: 202 })
    },
  })
  return {
    events,
    env: { KANSOKU_MCP_ENDPOINT: server.url.href, KANSOKU_MCP_WRITE_KEY: "example-write-key" },
    close: () => server.stop(true),
  }
}

nativeTest(
  "real stdio and Streamable HTTP preserve SDK replies and capture terminal attempts",
  async () => {
    const sink = receiver()
    try {
      expect(await stdio(sink.env)).toEqual(await stdio(sink.env, false))
      expect(await http(sink.env)).toEqual(await http(sink.env, false))
      expect(
        sink.events
          .filter((event) => event.eventName === "mcp_tool_call")
          .map((event) => event.properties.outcome),
      ).toEqual(["success", "tool_error", "success", "tool_error"])
      for (const kind of ["mcp_initialize", "mcp_tools_list", "mcp_unknown_tool"])
        expect(sink.events.filter((event) => event.eventName === kind)).toHaveLength(2)
      expect(sink.events.every((event) => event.source === "agent" && event.sessionId)).toBe(true)
      const text = JSON.stringify(sink.events)
      expect(text).not.toContain("unregistered-sentinel")
      expect(text).not.toContain("argument-sentinel")
      expect(text).not.toContain("No document found")
    } finally {
      sink.close()
    }
  },
  15000,
)

nativeTest(
  "the journey includes one unlinked modern request and two linked legacy calls",
  async () => {
    const sink = receiver()
    try {
      await http(sink.env, true, true)
      const calls = sink.events.filter((event) => event.eventName === "mcp_tool_call")
      expect(calls).toHaveLength(3)
      expect(calls[0]?.sessionId).toBeTruthy()
      expect(calls[1]?.sessionId).toBe(calls[0]?.sessionId)
      expect(calls[1]?.properties).not.toHaveProperty("errorKind")
      expect(calls[2]?.sessionId).toBeUndefined()
      expect(calls[2]?.properties).toMatchObject({
        protocolVersion: "2026-07-28",
        clientName: "KansokuSecond",
      })
    } finally {
      sink.close()
    }
  },
  15000,
)

nativeTest(
  "overlapping clients and reconnects keep request metadata and analytics sessions separate",
  async () => {
    const sink = receiver()
    const analytics = fromEnvironment(sink.env)
    const listener = await openHttp(analytics)
    try {
      const pair = await Promise.all([
        httpClient(listener.url, "KansokuProbe"),
        httpClient(listener.url, "KansokuSecond"),
      ])
      try {
        await Promise.all(pair.map(({ target }) => invoke(target, false)))
      } finally {
        await Promise.all(pair.map((entry) => entry.close()))
      }
      const reopened = await httpClient(listener.url, "KansokuProbe")
      try {
        await invoke(reopened.target, false)
      } finally {
        await reopened.close()
      }
      await analytics.flush()
      const calls = sink.events.filter((event) => event.eventName === "mcp_tool_call")
      expect(calls).toHaveLength(6)
      expect(new Set(calls.map((event) => event.sessionId)).size).toBe(3)
      for (const id of new Set(calls.map((event) => event.sessionId))) {
        expect(id).toBeTruthy()
        expect(
          new Set(
            calls
              .filter((event) => event.sessionId === id)
              .map((event) => event.properties.clientName),
          ).size,
        ).toBe(1)
      }
      expect(calls.filter((event) => event.properties.clientName === "KansokuProbe")).toHaveLength(
        4,
      )
      expect(calls.filter((event) => event.properties.clientName === "KansokuSecond")).toHaveLength(
        2,
      )
    } finally {
      await listener.close()
      await analytics.close()
      sink.close()
    }
  },
  15000,
)
