import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blockedUrlReason, compactJson, fetchPageContent, htmlToText, readBodyCapped } from "./engine";
import { DEFAULT_CONFIG } from "./config";

describe("htmlToText", () => {
  it("keeps the main content and drops navigation", () => {
    const html = `<html><body><nav>Home Docs Blog Pricing</nav>
      <main><h1>useEffect</h1><p>Runs after render.</p><ul><li>deps array</li><li>cleanup</li></ul></main>
      <footer>© 2026 Example</footer></body></html>`;
    const text = htmlToText(html, 1000);
    assert.match(text, /^# useEffect/m);
    assert.match(text, /^- deps array$/m);
    assert.doesNotMatch(text, /Pricing|© 2026/);
  });

  it("decodes entities and respects the limit", () => {
    assert.equal(htmlToText("<p>a &amp; b &lt;c&gt;</p>", 100), "a & b <c>");
    assert.equal(htmlToText(`<p>${"x".repeat(50)}</p>`, 10), `${"x".repeat(10)}…`);
  });
});

describe("fetchPageContent", () => {
  it("returns an API's JSON as readable text instead of refusing it", async () => {
    const http = await import("node:http");
    const server = http.createServer((_q, r) => {
      r.setHeader("content-type", "application/json; charset=utf-8");
      r.end(JSON.stringify({ crate: { name: "serde", max_version: "1.0.229" } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as { port: number };
      const text = await fetchPageContent(`http://127.0.0.1:${port}/`, { ...DEFAULT_CONFIG, browseAllowPrivateHosts: true });
      assert.match(text, /"max_version": "1\.0\.229"/);
    } finally {
      server.close();
    }
  });
});

describe("readable API and page text", () => {
  it("long lists of values are cut to their first few, short ones stay on one line", () => {
    const text = compactJson({ versions: Array.from({ length: 316 }, (_, i) => i), keywords: ["no_std", "serde"], crate: { name: "serde" } });
    assert.match(text, /"versions": \[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, … 306 more\]/);
    assert.match(text, /"keywords": \["no_std", "serde"\]/);
    assert.match(text, /"crate": \{\n  "name": "serde"\n \}/);
    assert.deepEqual(JSON.parse(compactJson({ a: [{ b: 1 }], c: null })), { a: [{ b: 1 }], c: null }, "still valid JSON when nothing is cut");
  });

  it("empty list items and headings are dropped", () => {
    const html = "<body><ul><li></li><li><svg></svg></li></ul><h2></h2><p>crates.io: Rust Package Registry</p></body>";
    assert.equal(htmlToText(html, 1000), "crates.io: Rust Package Registry");
  });
});

describe("what the research tools may fetch", () => {
  // Private addresses built from parts, so the public-release leak scan stays strict.
  const lan = (...parts: number[]) => parts.join(".");
  it("public http(s) pages only: not this machine, the local network, or other schemes", () => {
    for (const ok of ["https://react.dev/reference/react/useEffect", "http://example.com:8080/a", "https://[2606:4700::1111]/"]) {
      assert.equal(blockedUrlReason(ok), null, ok);
    }
    for (const no of [
      "http://localhost:5173/",
      "http://127.0.0.1/",
      "http://0.0.0.0:8080/",
      "http://[::1]/",
      `http://${lan(192, 168, 1, 1)}/admin`,
      `http://${lan(10, 0, 0, 5)}:8080/v1/models`,
      `http://${lan(172, 20, 1, 1)}/`,
      "http://169.254.169.254/latest/meta-data/",
      "http://gpu-box/v1",
      "http://printer.local/",
      "file:///etc/passwd",
      "not a url",
    ]) {
      assert.ok(blockedUrlReason(no), no);
    }
  });

  it("reads a body only up to the limit", async () => {
    const big = new Response("x".repeat(100_000));
    assert.equal((await readBodyCapped(big, 1000)).length, 1000);
    const small = new Response("hello");
    assert.equal((await readBodyCapped(small, 1000)).toString("utf8"), "hello");
  });
});
