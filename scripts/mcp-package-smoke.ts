import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const root = await mkdtemp(resolve(tmpdir(), "kansoku-mcp-package-"))
const archive = resolve(root, "kansoku-mcp.tgz")

function run(args: string[], cwd?: string) {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "inherit" })
  if (result.exitCode !== 0) throw new Error(`${args[0]} package check failed`)
  return result.stdout.toString()
}

try {
  run(["bun", "pm", "pack", "--filename", archive], resolve("packages/kansoku-mcp"))
  run(["tar", "-xzf", archive, "-C", root])
  const entry = pathToFileURL(resolve(root, "package/dist/index.js")).href
  run([
    "node",
    "--input-type=module",
    "-e",
    `
    const { createMcpAnalytics } = await import(${JSON.stringify(entry)})
    const bodies = []
    const client = createMcpAnalytics({
      endpoint: "http://example.test",
      writeKey: "example-write-key",
      server: "example",
      fetch: async (_, init) => {
        bodies.push(JSON.parse(init.body))
        return Response.json({ accepted: 1, rejected: [] }, { status: 202 })
      }
    })
    client.wrapCall(() => "search", () => ({ content: [] }))()
    await client.close()
    if (bodies.length !== 1 || bodies[0][0].source !== "agent" || client.droppedCount() !== 0) process.exit(1)
  `,
  ])
  console.log("kansoku-mcp packed ESM dispatch and delivery passed in Node")
} finally {
  await rm(root, { recursive: true, force: true })
}
