import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import liveModels from "../extensions/live-models/index.ts";
import { createHarness } from "./harness.ts";

/** A model server whose loaded model can be swapped, answering every chat with "ok". */
async function fakeServer() {
  const state = { served: "old-model", chats: [] as string[] };
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: state.served, context_window: 32768, capabilities: ["text"] }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        state.chats.push((JSON.parse(body) as { model: string }).model);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        chunk({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
        chunk({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        res.end("data: [DONE]\n\n");
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { state, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

describe("live models follow the server", () => {
  it("the server swaps its model mid-session: the next message goes to the new one, no /model", async () => {
    const srv = await fakeServer();
    const notes: string[] = [];
    const h = await createHarness({
      ui: { notify: (m: string) => notes.push(m) },
      extensions: [
        async (pi: ExtensionAPI) => {
          const agentDir = path.join(process.env.USERPROFILE!, ".pi", "agent");
          fs.mkdirSync(agentDir, { recursive: true });
          fs.writeFileSync(
            path.join(agentDir, "models.json"),
            JSON.stringify({
              providers: {
                box: {
                  baseUrl: srv.baseUrl,
                  api: "openai-completions",
                  apiKey: "test-key",
                  liveModels: true,
                  models: [{ id: "old-model", name: "Template", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 4096 }],
                },
              },
            }),
          );
          await liveModels(pi);
        },
      ],
    });
    try {
      const old = h.session.modelRuntime.getModel("box", "old-model");
      assert.ok(old, "the served model is listed");
      await h.session.setModel(old!);
      await h.session.prompt("first");
      await h.settle();
      assert.deepEqual(srv.state.chats, ["old-model"]);

      srv.state.served = "new-model";
      await h.session.prompt("second");
      await h.settle();
      assert.equal(h.session.model?.id, "new-model");
      assert.deepEqual(srv.state.chats, ["old-model", "new-model"]);
      assert.ok(notes.some((n) => /box now serves new-model .*switched to it/.test(n)), notes.join("\n"));
    } finally {
      h.dispose();
      srv.close();
    }
  });
});
