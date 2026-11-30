import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import research from "../extensions/research/index";
import { findBrowserExecutable } from "../extensions/browser-console/launch";
import { deepResearchOn } from "../extensions/shared/deep-research";
import { call, createHarness, reply, seenBy, type Harness } from "./harness";

// A small site with its own search box (a GET form) and a results page.
const HOME = `<!doctype html><html><head><title>Widget Hub</title></head><body>
<header><form action="/search" method="get"><input name="q" placeholder="Search widgets"></form></header>
<main><h1>Widget Hub</h1><p>${"All about widgets. ".repeat(20)}</p></main></body></html>`;
const results = (q: string) =>
  `<!doctype html><html><head><title>Results</title></head><body><main><h1>Results for ${q}</h1><p>The blue widget is the most popular, 4.8 stars.</p><p>${"More results. ".repeat(20)}</p></main></body></html>`;

const hasBrowser = findBrowserExecutable({} as never) !== null;
type Ctx = { messages?: readonly unknown[] };
const lastText = (c: Ctx) => {
  const last = seenBy(c).last as { content?: { text?: string }[] | string };
  return typeof last.content === "string" ? last.content : (last.content ?? []).map((p) => p.text ?? "").join("");
};

function userConfig(h: Harness) {
  const file = path.join(h.home, ".pi", "research.config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 }));
}

describe("/research deep", { skip: hasBrowser ? false : "no Chrome or Edge here" }, () => {
  let server: http.Server;
  let base = "";
  before(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      const u = new URL(req.url ?? "/", "http://x");
      res.end(u.pathname === "/search" ? results(u.searchParams.get("q") ?? "") : HOME);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it("explores with the deep guide, searches the site, saves a screenshot and the brief, then says where it is", async () => {
    const notes: string[] = [];
    const h = await createHarness({ extensions: [research], input: ["text", "image"], ui: { notify: ((m: string) => void notes.push(m)) as never } });
    try {
      userConfig(h);
      let system = "";
      let searched = "";
      let shot = "";
      const brief = ".pi/research/widgets-on-the-test-site.md";
      h.faux.setResponses([
        (c: Ctx) => ((system = seenBy(c).systemPrompt), call("browse_page", { url: `${base}/` })),
        (c: Ctx) => {
          assert.match(lastText(c), /S1 Search widgets/);
          return call("browse_follow", { target: "S1", text: "blue widget" });
        },
        (c: Ctx) => ((searched = lastText(c)), call("browse_follow", { target: "screenshot" })),
        (c: Ctx) => ((shot = lastText(c)), call("write", { path: brief, content: "# Widgets\n\nThe blue widget is the most popular.\n" })),
        () => reply("Found it: the blue widget. Brief saved."),
      ] as never);
      await h.session.prompt("/research deep widgets on the test site");
      await h.settle();
      await new Promise((r) => setTimeout(r, 2500)); // the idle close shuts the browser

      assert.match(system, /## Deep research \(this run\)[\s\S]*widgets on the test site/);
      assert.match(system, /up to 60 browser steps/);
      assert.match(system, new RegExp(brief.replace(/[.]/g, "\\.")));
      assert.match(searched, /Results for blue widget[\s\S]*most popular/);
      assert.match(shot, /Saved as \.pi\/research\/widgets-on-the-test-site\/shot-1\.jpg/);
      assert.ok(fs.existsSync(path.join(h.cwd, ".pi", "research", "widgets-on-the-test-site", "shot-1.jpg")));
      assert.ok(notes.some((n) => /Research brief: \.pi\/research\/widgets-on-the-test-site\.md \(1 screenshot/.test(n)), notes.join(" | "));
      assert.equal(deepResearchOn(), false, "the run is over");
    } finally {
      h.dispose();
    }
  });

  it("a run that stops without the brief is asked once to write it", async () => {
    const h = await createHarness({ extensions: [research] });
    try {
      userConfig(h);
      let reminder = "";
      h.faux.setResponses([
        () => reply("The blue widget looks best."),
        (c: Ctx) => ((reminder = lastText(c)), call("write", { path: ".pi/research/best-widget.md", content: "# Best widget\n" })),
        () => reply("Brief saved."),
      ] as never);
      await h.session.prompt("/research deep best widget");
      await h.settle();
      assert.match(reminder, /Write the research brief now to \.pi\/research\/best-widget\.md/);
      assert.ok(fs.existsSync(path.join(h.cwd, ".pi", "research", "best-widget.md")));
      assert.equal(deepResearchOn(), false);
    } finally {
      h.dispose();
    }
  });
});
