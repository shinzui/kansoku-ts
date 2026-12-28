import { randomUUID } from "node:crypto"

import { createDelivery, type DeliveryOptions } from "./delivery.js"

export type { BatchFetch, DeliveryOptions } from "./delivery.js"

const outcomes = ["success", "tool_error", "protocol_error", "cancelled"] as const
const errors = [
  "validation",
  "permission",
  "timeout",
  "rate_limited",
  "cancelled",
  "internal",
  "other",
] as const

export type ToolOutcome = (typeof outcomes)[number]
export type ErrorKind = (typeof errors)[number]
export type LabelMap = Readonly<Record<string, string>>

export interface Attribution {
  clientName?: string
  clientVersion?: string
  protocolVersion?: string
  model?: string
  intentTag?: string
  userId?: string
  signal?: AbortSignal
  session?: Session
}

export interface Session {
  readonly id: string
}

export type SessionMetadata = Readonly<
  Pick<Attribution, "clientName" | "clientVersion" | "protocolVersion">
>

export interface McpAnalyticsOptions extends DeliveryOptions {
  endpoint: string | URL
  writeKey: string
  server: string
  serverVersion?: string
  labels?: {
    clientName?: LabelMap
    clientVersion?: LabelMap
    model?: LabelMap
    intentTag?: LabelMap
    capabilityTag?: LabelMap
  }
  /** Categorizes a thrown error. */
  classifyError?: (error: unknown) => ErrorKind | undefined
  /** Categorizes a returned result with `isError: true`. */
  classifyResult?: (result: unknown) => ErrorKind | undefined
}

interface Observation {
  eventId: string
  eventName:
    | "mcp_tool_call"
    | "mcp_initialize"
    | "mcp_tools_list"
    | "mcp_unknown_tool"
    | "mcp_missing_capability"
  schemaVersion: 1
  source: "agent"
  sourceService: string
  occurredAt: string
  receivedAt: string
  sessionId?: string
  userId?: string
  properties: Record<string, string | number>
  context: Record<string, never>
}

export interface McpAnalytics {
  newSession(metadata?: SessionMetadata): Session
  initialize(attribution: Attribution): void
  listTools(attribution: Attribution, toolCount?: number): void
  missingCapability(category: string, attribution?: Attribution): void
  wrapCall<This, Args extends unknown[], Result>(
    resolveTool: (...args: Args) => string | undefined,
    dispatch: (this: This, ...args: Args) => Result,
    attribution?: (...args: Args) => Attribution,
  ): (this: This, ...args: Args) => Result
  droppedCount(): number
  flush(): Promise<void>
  close(): Promise<void>
}

function isLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    !/[^A-Za-z0-9._-]/.test(value)
  )
}

function lookup(mapping: LabelMap | undefined, input: string | undefined) {
  if (input === undefined || !mapping || !Object.hasOwn(mapping, input)) return
  const value = mapping[input]
  return isLabel(value) ? value : undefined
}

function resultField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined
}

function isIntermediate(value: unknown) {
  const kind = resultField(value, "resultType")
  return (kind !== undefined && kind !== "complete") || resultField(value, "task") !== undefined
}

export function createMcpAnalytics(options: McpAnalyticsOptions): McpAnalytics {
  const { server, serverVersion, labels, classifyError, classifyResult, writeKey } = options
  const base = new URL(options.endpoint)
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password)
    throw new TypeError("MCP analytics requires an HTTP(S) endpoint")
  if (!isLabel(server) || (serverVersion !== undefined && !isLabel(serverVersion)))
    throw new TypeError("MCP analytics requires bounded server labels")
  if (!writeKey || /[^!-~]/.test(writeKey))
    throw new TypeError("MCP analytics requires a write key")
  base.pathname = `${base.pathname.replace(/\/$/, "")}/v1/batch`
  base.search = ""
  base.hash = ""
  const delivery = createDelivery<Observation>(base, writeKey, options)
  // Only sessions minted by this adapter can contribute an analytics ID.
  // Weak ownership avoids an adapter-wide connection map.
  const ownedSessions = new WeakMap<Session, SessionMetadata>()

  function capture(
    eventName: Observation["eventName"],
    props: Observation["properties"],
    attribution: Attribution,
    started = new Date(),
  ) {
    const session =
      attribution.session && ownedSessions.has(attribution.session)
        ? attribution.session
        : undefined
    const metadata = session ? ownedSessions.get(session) : undefined
    const common = {
      clientName:
        attribution.clientName === undefined
          ? metadata?.clientName
          : lookup(labels?.clientName, attribution.clientName),
      clientVersion:
        attribution.clientVersion === undefined
          ? metadata?.clientVersion
          : lookup(labels?.clientVersion, attribution.clientVersion),
      protocolVersion: attribution.protocolVersion ?? metadata?.protocolVersion,
      serverVersion,
      model: lookup(labels?.model, attribution.model),
    }
    const properties = { ...props }
    for (const [key, value] of Object.entries(common)) if (isLabel(value)) properties[key] = value
    delivery.enqueue({
      eventId: randomUUID(),
      eventName,
      schemaVersion: 1,
      source: "agent",
      sourceService: server,
      occurredAt: started.toISOString(),
      receivedAt: new Date().toISOString(),
      ...(session ? { sessionId: session.id } : {}),
      ...(typeof attribution.userId === "string" && attribution.userId
        ? { userId: attribution.userId }
        : {}),
      properties,
      context: {},
    })
  }

  function errorKind(error: unknown, cancelled: boolean): ErrorKind {
    if (cancelled) return "cancelled"
    const selected = classifyError?.(error)
    if (selected && errors.includes(selected)) return selected
    return resultField(error, "name") === "TimeoutError" ? "timeout" : "other"
  }

  function resultErrorKind(result: unknown): ErrorKind | undefined {
    const selected = classifyResult?.(result)
    return selected && errors.includes(selected) ? selected : undefined
  }

  return {
    newSession(metadata = {}) {
      const { clientName, clientVersion, protocolVersion } = metadata
      const session: Session = Object.freeze({ id: randomUUID() })
      ownedSessions.set(session, {
        clientName: lookup(labels?.clientName, clientName),
        clientVersion: lookup(labels?.clientVersion, clientVersion),
        protocolVersion: isLabel(protocolVersion) ? protocolVersion : undefined,
      })
      return session
    },
    initialize(attribution) {
      capture("mcp_initialize", {}, attribution)
    },
    listTools(attribution, toolCount) {
      const count =
        toolCount !== undefined &&
        Number.isInteger(toolCount) &&
        toolCount >= 0 &&
        toolCount <= 65535
          ? toolCount
          : undefined
      capture("mcp_tools_list", count === undefined ? {} : { toolCount: count }, attribution)
    },
    missingCapability(category, attribution = {}) {
      capture(
        "mcp_missing_capability",
        { capabilityTag: lookup(labels?.capabilityTag, category) ?? "other" },
        attribution,
      )
    },
    wrapCall(resolveTool, dispatch, attribute = () => ({})) {
      return function (...args) {
        const started = new Date()
        const start = performance.now()
        let tool: string | undefined
        let attribution: Attribution = {}
        let observe = true
        try {
          tool = resolveTool(...args)
          attribution = attribute(...args)
        } catch {
          delivery.drop()
          observe = false
        }
        function complete(result: unknown, failure?: { error: unknown }) {
          if (!observe) return
          try {
            if (tool === undefined) {
              capture("mcp_unknown_tool", {}, attribution, started)
              return
            }
            if (!failure && isIntermediate(result)) return
            const durationMs = performance.now() - start
            if (
              !isLabel(tool) ||
              !Number.isFinite(durationMs) ||
              durationMs < 0 ||
              durationMs > 86_400_000
            ) {
              delivery.drop()
              return
            }
            const cancelled =
              failure !== undefined &&
              (attribution.signal?.aborted || resultField(failure.error, "name") === "AbortError")
            const outcome: ToolOutcome = cancelled
              ? "cancelled"
              : failure
                ? "protocol_error"
                : resultField(result, "isError") === true
                  ? "tool_error"
                  : "success"
            const kind = failure
              ? errorKind(failure.error, cancelled === true)
              : outcome === "tool_error"
                ? resultErrorKind(result)
                : undefined
            const intentTag = lookup(labels?.intentTag, attribution.intentTag)
            capture(
              "mcp_tool_call",
              {
                toolName: tool,
                durationMs,
                outcome,
                ...(kind ? { errorKind: kind } : {}),
                ...(intentTag ? { intentTag } : {}),
              },
              attribution,
              started,
            )
          } catch {
            delivery.drop()
          }
        }
        try {
          const result = dispatch.apply(this, args)
          try {
            if (typeof resultField(result, "then") === "function") {
              void Promise.resolve(result).then(
                (value) => complete(value),
                (error: unknown) => complete(undefined, { error }),
              )
            } else {
              complete(result)
            }
          } catch {
            delivery.drop()
          }
          return result
        } catch (error) {
          complete(undefined, { error })
          throw error
        }
      }
    },
    droppedCount: delivery.droppedCount,
    flush: delivery.flush,
    close: delivery.close,
  }
}
