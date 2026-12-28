# Kansoku MCP analytics for Node

`kansoku-mcp` records terminal MCP tool attempts and discovery from your server.
It uses the event contract at `mori://shinzui/kansoku` (project-relative
`docs/guides/send-events.md#mcp-server-observations`, artifact-level URI pending).
Keep the write key in the server environment.

```typescript
import { createMcpAnalytics } from "kansoku-mcp"

const analytics = createMcpAnalytics({
  endpoint: process.env.KANSOKU_MCP_ENDPOINT!,
  writeKey: process.env.KANSOKU_MCP_WRITE_KEY!,
  server: "docs",
  labels: { clientName: { "Docs Client": "docs-client" }, intentTag: { lookup: "lookup" } },
})

const observeTool = analytics.wrapCall(resolveRegisteredTool, dispatchTool, resolveAttribution)
```

Register `observeTool` at the public request-handler boundary. Return a registered
name from the resolver or `undefined` for an unknown dispatch target. Supply the
original dispatcher and its optional trusted attribution. The wrapper preserves
the return value and thrown error. Allow this function to observe the final
dispatcher result before response serialization. A thrown error can carry an
operator-selected category through `classifyError`. A returned tool error
(`isError: true`) can carry one through `classifyResult`, which receives the
dispatcher's result. Without a recognized category, a returned tool error
contributes a failed call with an unreported error category. Only the category
leaves the process. An observation whose classifier throws is dropped and counted.

```typescript
const analytics = createMcpAnalytics({
  // ...
  classifyResult: (result) => (isAccessDenied(result) ? "permission" : undefined),
})
```

Create an analytics session with `newSession()` only when your application can
establish a session. Pass the returned context through your dispatch and discovery
hooks. A per-connection context can also hold its negotiated client and protocol
metadata. Prefer the SDK's per-request metadata where supplied. Let the context
go when its transport closes. A stateless request can omit it. Use stable
configured mappings for client, model, intent and capability labels. Pass a user
ID only after the host identifies its application principal.

Call `initialize` after a successful handshake and `listTools` after a successful
discovery page. Applications can call `missingCapability` with a configured
category. The fallback is `other`. The buffer retains only the closed observation
metadata. Pending or input-required results leave the buffer unchanged. If a
later invocation completes, its terminal result contributes a call. Detached
task completions require a caller-owned observation boundary.

The adapter sends bounded asynchronous batches. It preserves event bytes across
ambiguous retries and accounts for rejected, expired, and over-capacity entries
in `droppedCount()`. Await `flush()` to drain the current buffer or `close()` at
shutdown. `close()` is idempotent. The default flush deadline is five seconds.

The sample exercises official SDK server and client 2.4.0 with the Node bridge
2.1.2. It uses 2025-11-25 over stdio and stateful Streamable HTTP, and 2026-07-28
over stateless Streamable HTTP. Node 20.19 or later can import the packed ESM
package. The workspace sample uses Bun to run TypeScript.
