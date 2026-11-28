import { expect, test } from "bun:test"

import { createMcpAnalytics, type BatchFetch } from "../src/index.js"

function config(fetch: BatchFetch) {
  return {
    endpoint: "http://example.test",
    writeKey: "write-key",
    server: "Docs",
    fetch,
    retryBaseDelayMs: 1,
  }
}

const accept = (accepted: number) => Response.json({ accepted, rejected: [] }, { status: 202 })

test("keeps original results and throws, ignores intermediate states, and emits closed metadata", async () => {
  const payload: unknown[] = []
  const analytics = createMcpAnalytics({
    ...config(async (_input, init) => {
      const batch = JSON.parse(String(init?.body)) as unknown[]
      payload.push(...batch)
      return accept(batch.length)
    }),
    labels: { model: { known: "model-v1" }, capabilityTag: { export: "export" } },
  })
  const session = analytics.newSession()
  const cancelled = new DOMException("private error sentinel", "AbortError")
  const complete = { content: [{ type: "text", text: "private result sentinel" }] }
  const invoke = analytics.wrapCall(
    (variant: string) => (variant === "unknown" ? undefined : "Search"),
    (variant: string) => {
      if (variant === "cancel") throw cancelled
      if (variant === "pending")
        return { resultType: "input_required", requestState: "private state sentinel" }
      return complete
    },
    () => ({ session, model: "known", intentTag: "unmapped" }),
  )
  expect(invoke("pending")).toHaveProperty("resultType", "input_required")
  expect(invoke("success")).toBe(complete)
  expect(invoke("unknown")).toBe(complete)
  try {
    invoke("cancel")
    throw new Error("did not throw")
  } catch (error) {
    expect(error).toBe(cancelled)
  }
  analytics.missingCapability("private request sentinel", { session })
  await analytics.close()
  expect(payload).toHaveLength(4)
  expect(payload[0]).toMatchObject({
    eventName: "mcp_tool_call",
    sessionId: session.id,
    properties: { outcome: "success", model: "model-v1" },
  })
  expect(payload[1]).toMatchObject({ eventName: "mcp_unknown_tool" })
  expect(payload[2]).toMatchObject({ properties: { outcome: "cancelled", errorKind: "cancelled" } })
  expect(payload[3]).toMatchObject({ properties: { capabilityTag: "other" } })
  expect(JSON.stringify(payload)).not.toContain("sentinel")
})

test("retries an ambiguous commit with identical bytes and honors a per-index rejection", async () => {
  const bodies: string[] = []
  const analytics = createMcpAnalytics({
    ...config(async (_input, init) => {
      bodies.push(String(init?.body))
      if (bodies.length === 1) return new Promise<Response>(() => {})
      return Response.json(
        { accepted: 1, rejected: [{ index: 0, errors: ["permanent"] }] },
        { status: 202 },
      )
    }),
    requestTimeoutMs: 20,
    flushTimeoutMs: 2000,
  })
  analytics.initialize({})
  analytics.listTools({}, 1)
  await analytics.flush()
  expect(bodies).toHaveLength(2)
  expect(bodies[1]).toBe(bodies[0])
  expect(analytics.droppedCount()).toBe(1)
})

test("splits a 413 and respects Retry-After with the remaining immutable event", async () => {
  const attempts: Array<{ count: number; at: number; body: string }> = []
  const analytics = createMcpAnalytics(
    config(async (_input, init) => {
      const body = String(init?.body)
      const count = (JSON.parse(body) as unknown[]).length
      attempts.push({ count, at: performance.now(), body })
      if (attempts.length === 1) return new Response(null, { status: 413 })
      if (attempts.length === 2)
        return new Response(null, { status: 429, headers: { "Retry-After": "1" } })
      return accept(count)
    }),
  )
  analytics.initialize({})
  analytics.listTools({}, 1)
  await analytics.flush()
  expect(attempts.map(({ count }) => count)).toEqual([2, 1, 1, 1])
  expect(attempts[2]?.body).toBe(attempts[1]?.body)
  expect((attempts[2]?.at ?? 0) - (attempts[1]?.at ?? 0)).toBeGreaterThanOrEqual(950)
  expect(analytics.droppedCount()).toBe(0)
})

test("bounds pending work and close while the collector is unavailable", async () => {
  const analytics = createMcpAnalytics({
    ...config(() => new Promise<Response>(() => {})),
    maxPending: 1,
    requestTimeoutMs: 50,
    flushTimeoutMs: 80,
  })
  const result = { isError: true }
  const tool = analytics.wrapCall(
    () => "search",
    () => result,
  )
  expect(tool()).toBe(result)
  expect(tool()).toBe(result)
  const closing = analytics.close()
  expect(analytics.close()).toBe(closing)
  await closing
  expect(analytics.droppedCount()).toBe(2)
})
