# Run the MCP analytics sample

From the SDK workspace, build the packages and supply a Kansoku write key:

```bash
just build
export KANSOKU_MCP_ENDPOINT=http://127.0.0.1:8080
export KANSOKU_MCP_WRITE_KEY='your-server-write-key'
export KANSOKU_MCP_SERVER=example-docs
bun examples/mcp-server/serve.ts stdio
```

For Streamable HTTP, run `bun examples/mcp-server/serve.ts http`. The sample
prints its loopback address to stderr. `/mcp` serves a legacy session.
`/mcp/stateless` serves the per-request protocol revision. Only the stdio
protocol itself uses stdout.

Run `bun examples/mcp-server/probe.ts` to invoke the instrumented and plain
servers through a real MCP client over both transports. Run the same program
with `--journey` for one session with success and tool error followed by one
stateless success. Supply a distinct `KANSOKU_MCP_SERVER` for each owned test run.
