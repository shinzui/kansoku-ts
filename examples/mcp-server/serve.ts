import { fromEnvironment, openHttp, openStdio } from "./sample.ts"

const analytics = process.env.KANSOKU_MCP_DISABLED === "1" ? undefined : fromEnvironment()
const transport = process.argv[2] ?? "stdio"
if (transport !== "stdio" && transport !== "http") throw new Error("Expected stdio or http")
if (transport === "stdio") {
  const server = await openStdio(analytics)
  process.stdin.once("end", () => {
    void server.close().finally(() => analytics?.close())
  })
} else {
  const server = await openHttp(analytics, Number(process.env.KANSOKU_MCP_PORT ?? "8081"))
  process.stderr.write(server.url + "\n")
  const close = () => void server.close().finally(() => analytics?.close())
  process.once("SIGINT", close)
  process.once("SIGTERM", close)
}
