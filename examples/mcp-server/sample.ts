import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

import { NodeStreamableHTTPServerTransport, toNodeHandler } from "@modelcontextprotocol/node"
import {
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type CallToolRequest,
  type CallToolResult,
  type ServerContext,
} from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { createMcpAnalytics, type Attribution, type McpAnalytics, type Session } from "kansoku-mcp"

export const exampleClients = ["KansokuProbe", "KansokuSecond"] as const

export function fromEnvironment(env = process.env) {
  const endpoint = env.KANSOKU_MCP_ENDPOINT
  const writeKey = env.KANSOKU_MCP_WRITE_KEY
  if (!endpoint || !writeKey)
    throw new Error("KANSOKU_MCP_ENDPOINT and KANSOKU_MCP_WRITE_KEY are required")
  return createMcpAnalytics({
    endpoint,
    writeKey,
    server: env.KANSOKU_MCP_SERVER ?? "example-docs",
    serverVersion: "1.0.0",
    labels: {
      clientName: Object.fromEntries(exampleClients.map((name) => [name, name])),
      clientVersion: { "1.0.0": "1.0.0" },
    },
    classifyError(error) {
      if (error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams)
        return "validation"
    },
  })
}

function makeServer(analytics: McpAnalytics | undefined, link: boolean) {
  const server = new Server(
    { name: "example-docs", version: "1.0.0" },
    { capabilities: { tools: {} } },
  )
  let session: Session | undefined
  function negotiated() {
    const client = server.getClientVersion()
    return {
      clientName: client?.name,
      clientVersion: client?.version,
      protocolVersion: server.getNegotiatedProtocolVersion(),
    }
  }
  server.oninitialized = () => {
    if (!analytics) return
    const metadata = negotiated()
    if (link) session = analytics.newSession(metadata)
    analytics.initialize({ ...metadata, session })
  }
  server.onclose = () => {
    session = undefined
  }

  function attribution(context: ServerContext): Attribution {
    const { envelope, signal } = context.mcpReq
    // The 2.4.0 public declaration leaves its envelope interface empty.
    // Read the documented keys and check the values at the boundary.
    const clientInfo: unknown = envelope && Reflect.get(envelope, CLIENT_INFO_META_KEY)
    const protocol: unknown = envelope && Reflect.get(envelope, PROTOCOL_VERSION_META_KEY)
    const name = clientInfo && typeof clientInfo === "object" && Reflect.get(clientInfo, "name")
    const version =
      clientInfo && typeof clientInfo === "object" && Reflect.get(clientInfo, "version")
    const fallback: Attribution = session ? {} : negotiated()
    return {
      session,
      clientName: typeof name === "string" ? name : fallback.clientName,
      clientVersion: typeof version === "string" ? version : fallback.clientVersion,
      protocolVersion: typeof protocol === "string" ? protocol : fallback.protocolVersion,
      signal,
    }
  }

  const search = {
    name: "search",
    description: "Search the bundled documentation example.",
    inputSchema: {
      type: "object" as const,
      properties: { fixture: { enum: ["success", "failure"] } },
      required: ["fixture"],
    },
  }
  server.setRequestHandler("tools/list", (_request, context) => {
    analytics?.listTools(attribution(context), 1)
    return { tools: [search] }
  })

  const resolveTool = (request: CallToolRequest) =>
    request.params.name === search.name ? search.name : undefined
  function dispatch(request: CallToolRequest): CallToolResult {
    if (!resolveTool(request))
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool")
    const fixture = request.params.arguments?.fixture
    if (fixture !== "failure" && fixture !== "success")
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Expected a fixture selection")
    return server.projectCallToolResult(
      {
        content: [
          { type: "text", text: fixture === "failure" ? "No document found" : "Example document" },
        ],
        ...(fixture === "failure" ? { isError: true } : {}),
      },
      undefined,
    )
  }
  // Use the SDK's validated public handler. Its context supplies the observed
  // request metadata and its serializer still owns the response.
  server.setRequestHandler(
    "tools/call",
    analytics
      ? analytics.wrapCall(
          (request: CallToolRequest, _context: ServerContext) => resolveTool(request),
          (request, _context) => dispatch(request),
          (_request, context) => attribution(context),
        )
      : dispatch,
  )
  return server
}

export async function openStdio(analytics?: McpAnalytics) {
  const server = makeServer(analytics, true)
  await server.connect(new StdioServerTransport())
  return server
}

interface Connection {
  server: Server
  transport: NodeStreamableHTTPServerTransport
  expires: number
}

export async function openHttp(analytics?: McpAnalytics, port = 0) {
  const sessions = new Map<string, Connection>()
  const stateless = createMcpHandler(() => makeServer(analytics, false), { legacy: "reject" })
  const handleStateless = toNodeHandler(stateless)
  const maximum = 32
  const ttl = 5 * 60_000
  function expire() {
    for (const [key, connection] of sessions) {
      if (connection.expires > Date.now()) continue
      sessions.delete(key)
      void connection.server.close()
    }
  }
  const sweep = setInterval(expire, 30_000)
  sweep.unref()

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url
    if (path === "/mcp/stateless") {
      await handleStateless(request, response)
      return
    }
    if (path !== "/mcp") {
      response.writeHead(404).end()
      return
    }
    const key = request.headers["mcp-session-id"]
    expire()
    if (typeof key === "string") {
      const found = sessions.get(key)
      if (!found) {
        response.writeHead(404).end()
        return
      }
      found.expires = Date.now() + ttl
      await found.transport.handleRequest(request, response)
      return
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end()
      return
    }
    if (sessions.size >= maximum) {
      response.writeHead(503).end()
      return
    }
    const server = makeServer(analytics, true)
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized(id) {
        if (sessions.size >= maximum) throw new Error("Example session limit reached")
        sessions.set(id, { server, transport, expires: Date.now() + ttl })
      },
      async onsessionclosed(id) {
        sessions.delete(id)
        await server.close()
      },
    })
    await server.connect(transport)
    try {
      await transport.handleRequest(request, response)
    } finally {
      if (!transport.sessionId || !sessions.has(transport.sessionId)) await server.close()
    }
  }

  const listener = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject)
    listener.listen(port, "127.0.0.1", () => {
      listener.off("error", reject)
      resolve()
    })
  })
  const address = listener.address()
  if (!address || typeof address === "string") throw new Error("HTTP fixture address unavailable")
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close() {
      clearInterval(sweep)
      await stateless.close()
      const open = [...sessions.values()]
      sessions.clear()
      await Promise.all(open.map(({ server }) => server.close()))
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      )
    },
  }
}
