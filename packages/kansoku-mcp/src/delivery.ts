import { setTimeout as delay } from "node:timers/promises"

import { backoffDelayMs, classifyResponse } from "@kansoku-internal/delivery"

export type BatchFetch = (url: URL, options: RequestInit) => Promise<Response>

export interface DeliveryOptions {
  maxPending?: number
  batchSize?: number
  flushIntervalMs?: number
  flushTimeoutMs?: number
  requestTimeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  fetch?: BatchFetch
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number) {
  const selected = value ?? fallback
  if (!Number.isSafeInteger(selected) || selected < min || selected > max)
    throw new RangeError("MCP analytics delivery option is out of range")
  return selected
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    signal.addEventListener("abort", aborted, { once: true })
    if (signal.aborted) aborted()
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted))
  })
}

export function createDelivery<Event>(url: URL, writeKey: string, options: DeliveryOptions) {
  const maxPending = boundedInteger(options.maxPending, 1000, 1, 100_000)
  const batchSize = boundedInteger(options.batchSize, Math.min(maxPending, 50), 1, maxPending)
  const flushInterval = boundedInteger(options.flushIntervalMs, 250, 1, 60_000)
  const flushTimeout = boundedInteger(options.flushTimeoutMs, 5000, 1, 120_000)
  const requestTimeout = boundedInteger(
    options.requestTimeoutMs,
    Math.min(1500, flushTimeout),
    1,
    flushTimeout,
  )
  const retryBase = boundedInteger(options.retryBaseDelayMs, 150, 1, 30_000)
  const maxRetries = boundedInteger(options.maxRetries, 3, 0, 10)
  const fetch = options.fetch ?? globalThis.fetch
  const pending: Event[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let flight: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let active = 0
  let dropped = 0
  let closed = false

  async function deliver(batch: Event[], signal: AbortSignal): Promise<void> {
    const body = JSON.stringify(batch)
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) break
      const request = AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)])
      const result = await untilAborted(
        Promise.resolve().then(async () => {
          const response = await fetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${writeKey}`, "Content-Type": "application/json" },
            body,
            signal: request,
          })
          return classifyResponse(response, batch.length)
        }),
        request,
      ).catch(() => undefined)

      if (result?.kind === "accepted") {
        dropped += result.ack.rejected.length
        return
      }
      if (result?.kind === "permanent") break
      if (result?.kind === "too_large") {
        const midpoint = Math.ceil(batch.length / 2)
        await deliver(batch.slice(0, midpoint), signal)
        await deliver(batch.slice(midpoint), signal)
        return
      }
      if (attempt >= maxRetries || signal.aborted) break
      const wait = Math.max(
        result?.kind === "retryable" ? (result.retryAfterMs ?? 0) : 0,
        backoffDelayMs(attempt, retryBase),
      )
      // The flush deadline bounds even a Retry-After larger than Node's timer range.
      await delay(Math.min(wait, 2_147_483_647), undefined, { signal }).catch(() => undefined)
    }
    dropped += batch.length
  }

  function schedule() {
    if (!timer && !flight && pending.length) {
      timer = setTimeout(() => void flush(), flushInterval)
      timer.unref()
    }
  }

  function flush(): Promise<void> {
    if (flight) return flight
    clearTimeout(timer)
    timer = undefined
    if (!pending.length) return Promise.resolve()
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(), flushTimeout)
    flight = Promise.resolve()
      .then(async () => {
        while (pending.length && !deadline.signal.aborted) {
          const batch = pending.splice(0, batchSize)
          active = batch.length
          await deliver(batch, deadline.signal)
          active = 0
        }
        dropped += pending.length
        pending.length = 0
      })
      .finally(() => {
        clearTimeout(timeout)
        flight = undefined
        schedule()
      })
    return flight
  }

  return {
    enqueue(event: Event) {
      if (closed || active + pending.length >= maxPending) {
        dropped++
        return
      }
      pending.push(event)
      schedule()
    },
    drop() {
      dropped++
    },
    droppedCount() {
      return dropped
    },
    flush,
    close() {
      closed = true
      closing ??= flush()
      return closing
    },
  }
}
