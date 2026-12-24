// The Node entry (src/node.ts): a real HTTP server around the same app.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { listen } from "../src/node.js";
import { FakeDb } from "./fakedb.js";

test("node http server serves OAuth metadata and MCP", async () => {
  const app = createApp({ publicUrl: "http://127.0.0.1:18081" }, new FakeDb());
  const server = await listen(app, "127.0.0.1", 18081);
  try {
    const base = "http://127.0.0.1:18081";
    assert.equal(await (await fetch(base + "/healthz")).text(), "ok");
    const meta = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
    assert.equal(meta.token_endpoint, base + "/token");
    const token = await app.provider.issuePersonalToken("tg:5", "cli");
    const r = await fetch(base + "/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.result.serverInfo.name, "deukgeuni");
    assert.match(body.result.instructions, /득근이/);
  } finally {
    await new Promise((res) => server.close(res));
  }
});
