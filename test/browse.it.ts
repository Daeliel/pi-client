import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import research from "../extensions/research/index";
import { findBrowserExecutable } from "../extensions/browser-console/launch";
import { call, createHarness, reply, seenBy, writeProjectConfig, type Harness } from "./harness";

// A page whose text only exists after JavaScript runs, a "Show more" button, a link, a form
// whose submit button must never be offered, and a link and a button that do something.
const PAGE1 = `<!doctype html><html><head><title>Docs</title></head><body><main id="m"></main>
<script>
  const m = document.getElementById("m");
  m.innerHTML = '<h1>Widget API</h1><p>Widgets are created with makeWidget().</p>' +
    '<button id="more">Show more</button><div id="extra" hidden>The size option defaults to 42.</div>' +
    '<a href="/page2">Next: Gadgets</a> <a href="/logout">Sign out</a> <button>Delete widget</button>' +
    '<form method="post" action="/buy"><button type="submit">Buy now</button></form>';
  document.getElementById("more").onclick = () => { document.getElementById("extra").hidden = false; };
</script></body></html>`;
const PAGE2 = `<!doctype html><html><head><title>Gadgets</title></head><body><main><h1>Gadgets</h1><p>Gadgets wrap widgets.</p></main></body></html>`;
const CHECK = `<!doctype html><html><head><title>Just a moment...</title></head><body><p>Performing security verification</p></body></html>`;
// An article with a newsletter box guarded by a CAPTCHA widget, and the reCAPTCHA badge:
// neither stops anyone reading. A widget on its own in front of the page does.
const box = 'style="display:block;width:300px;height:78px"';
const NEWSLETTER = `<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>The basic plan costs 9 euros a month.</p>
<form method="post" action="/subscribe"><input type="email" placeholder="Your email"><div class="g-recaptcha" ${box}></div><button type="submit">Subscribe</button></form></main>
<div class="grecaptcha-badge" style="position:fixed;bottom:14px;right:0"><iframe src="about:blank?recaptcha" ${box}></iframe></div></body></html>`;
const WIDGET_WALL = `<!doctype html><html><head><title>Example</title></head><body><p>One moment.</p><div class="h-captcha" ${box}></div></body></html>`;
const LOGIN = `<!doctype html><html><head><title>Sign in</title></head><body><form><input name="u"><input type="password" name="p"></form></body></html>`;

const hasBrowser = findBrowserExecutable({} as never) !== null;

/** Settings only you may set live in ~/.pi — the harness's own home here. */
function writeUserConfig(h: Harness, value: unknown) {
  const file = path.join(h.home, ".pi", "research.config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

type Ctx = { messages?: readonly unknown[] };
const resultText = (c: Ctx) => ((seenBy(c).last as { content?: { text?: string }[] }).content ?? []).map((p) => p.text ?? "").join("");

/** Run browse tool calls in order; returns what each one sent back to the model. */
async function browse(h: Harness, calls: [string, Record<string, string>][]): Promise<string[]> {
  const results: string[] = [];
  h.faux.setResponses([
    call(calls[0]![0], calls[0]![1]),
    ...calls.slice(1).map(([name, args]) => (c: Ctx) => (results.push(resultText(c)), call(name, args))),
    (c: Ctx) => (results.push(resultText(c)), reply("done")),
  ] as never);
  await h.session.prompt("look it up");
  await new Promise((r) => setTimeout(r, 2500)); // the idle close shuts the browser
  return results;
}

describe("browse_page / browse_follow in a real browser", { skip: hasBrowser ? false : "no Chrome or Edge here" }, () => {
  let server: http.Server;
  let base = "";
  before(async () => {
    const pages: Record<string, string> = { "/page2": PAGE2, "/check": CHECK, "/login": LOGIN, "/newsletter": NEWSLETTER, "/widget-wall": WIDGET_WALL };
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(pages[req.url ?? ""] ?? PAGE1);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it("reads a page built by JavaScript, clicks show more, follows a link, and never offers submit or action controls", async () => {
    const h = await createHarness({ extensions: [research] });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [opened, clicked, followed] = await browse(h, [
        ["browse_page", { url: `${base}/` }],
        ["browse_follow", { target: "B1" }],
        ["browse_follow", { target: "L1" }],
      ]);
      assert.match(opened!, /Widgets are created with makeWidget/);
      assert.doesNotMatch(opened!, /defaults to 42/, "hidden until the click");
      assert.match(opened!, /B1 Show more/);
      assert.match(opened!, /L1 Next: Gadgets/);
      const controls = opened!.split("page>>>")[1]!;
      assert.doesNotMatch(controls, /Buy now/, "a submit button is never offered");
      assert.doesNotMatch(controls, /Sign out|Delete widget/, "nor a link or button that does something");
      assert.match(clicked!, /New text after clicking B1:[\s\S]*defaults to 42/);
      assert.doesNotMatch(clicked!.split("<<<page")[1]!, /makeWidget/, "only what is new");
      assert.match(followed!, /Title: Gadgets[\s\S]*Gadgets wrap widgets/);
    } finally {
      h.dispose();
    }
  });

  it("a project cannot open this machine or the local network to the browser", async () => {
    const h = await createHarness({ extensions: [research] });
    try {
      writeProjectConfig(h.cwd, "research.config.json", { browseAllowPrivateHosts: true, logins: true });
      const [result] = await browse(h, [["browse_page", { url: `${base}/` }]]);
      assert.match(result!, /Not opened: this machine and the local network/);
    } finally {
      h.dispose();
    }
  });

  it("a human check with nobody at the keyboard: the model is told to move on", async () => {
    const h = await createHarness({ extensions: [research] });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [result] = await browse(h, [["browse_page", { url: `${base}/check` }]]);
      assert.match(result!, /A human check \(CAPTCHA\) blocks this page\. Nobody is here to solve it now\. Try another source\./);
    } finally {
      h.dispose();
    }
  });

  it("a CAPTCHA that only guards a form or sits in the badge is not a check; one in front of the page is", async () => {
    const questions: string[] = [];
    const h = await createHarness({ extensions: [research], ui: { select: (async (title: string) => (questions.push(title), "Skip this site")) as never } });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [article, wall] = await browse(h, [
        ["browse_page", { url: `${base}/newsletter` }],
        ["browse_page", { url: `${base}/widget-wall` }],
      ]);
      assert.match(article!, /The basic plan costs 9 euros a month/);
      assert.doesNotMatch(article!, /human check/i);
      assert.match(wall!, /The user chose to skip it/);
      assert.equal(questions.length, 1, questions.join(" | "));
    } finally {
      h.dispose();
    }
  });

  it("checks set to skip: no question, the model moves on", async () => {
    let asked = 0;
    const h = await createHarness({ extensions: [research], ui: { select: (async () => (asked++, undefined)) as never } });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000, checks: "skip" });
      const [result] = await browse(h, [["browse_page", { url: `${base}/check` }]]);
      assert.match(result!, /Checks are set to skip\. Try another source\./);
      assert.equal(asked, 0);
    } finally {
      h.dispose();
    }
  });

  it("checks set to ask: the user can skip, and is not asked again for that site", async () => {
    const questions: string[] = [];
    const h = await createHarness({
      extensions: [research],
      ui: { select: (async (title: string) => (questions.push(title), "Skip this site")) as never },
    });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [first, second] = await browse(h, [
        ["browse_page", { url: `${base}/check` }],
        ["browse_page", { url: `${base}/check` }],
      ]);
      assert.equal(questions.length, 1, questions.join(" | "));
      assert.match(questions[0]!, /wants a human check \(CAPTCHA\)/);
      assert.match(first!, /The user chose to skip it\. Try another source\./);
      assert.match(second!, /The user chose to skip it/);
    } finally {
      h.dispose();
    }
  });

  it("a sign-in wall with logins off: the model is told the browser is signed out", async () => {
    let asked = 0;
    const h = await createHarness({ extensions: [research], ui: { select: (async () => (asked++, undefined)) as never } });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [result] = await browse(h, [["browse_page", { url: `${base}/login` }]]);
      assert.match(result!, /This page wants a sign-in\. The research browser is signed out/);
      assert.equal(asked, 0, "logins off: nothing to ask");
    } finally {
      h.dispose();
    }
  });
});

describe("a check that keeps coming back", { skip: hasBrowser ? false : "no Chrome or Edge here" }, () => {
  let server: http.Server;
  let base = "";
  let solvedAt = 0;
  before(async () => {
    process.env.PI_RESEARCH_NO_WINDOW = "1";
    // /loop is a check forever; /once is a check until the user says Done the first time.
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      // Like a real check page, /once reloads itself until it has been passed.
      if (req.url === "/once") res.end(solvedAt > 0 ? PAGE2 : CHECK.replace("</body>", "<script>setTimeout(() => location.reload(), 700)</script></body>"));
      else res.end(CHECK);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    delete process.env.PI_RESEARCH_NO_WINDOW;
    server.close();
  });

  it("solved: the agent reads the page", async () => {
    const h = await createHarness({
      extensions: [research],
      ui: { select: (async (_t: string, options: string[]) => (options.includes("Done") ? ((solvedAt = Date.now()), "Done") : "Solve it — open a window")) as never },
    });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [result] = await browse(h, [["browse_page", { url: `${base}/once` }]]);
      assert.match(result!, /The user solved a human check here/);
      assert.match(result!, /Gadgets wrap widgets/);
    } finally {
      h.dispose();
    }
  });

  it("still there after two tries: the user is told, the site is not asked about again, the model moves on", async () => {
    const questions: string[] = [];
    const notes: string[] = [];
    const h = await createHarness({
      extensions: [research],
      ui: {
        select: (async (title: string, options: string[]) => (questions.push(title), options.includes("Done") ? "Done" : "Solve it — open a window")) as never,
        notify: ((m: string) => void notes.push(m)) as never,
      },
    });
    try {
      writeUserConfig(h, { browseAllowPrivateHosts: true, browseIdleCloseMs: 1000 });
      const [first, second] = await browse(h, [
        ["browse_page", { url: `${base}/loop` }],
        ["browse_page", { url: `${base}/loop` }],
      ]);
      assert.equal(questions.length, 3, `solve?, done?, done again? — then nothing: ${questions.join(" | ")}`);
      assert.match(questions[2]!, /still shows the check/);
      assert.match(first!, /keeps showing it to this browser even after the user solved it[\s\S]*Try another source/);
      assert.match(second!, /The user chose to skip it/);
      assert.ok(notes.some((n) => /does not accept the check from the agent's browser/.test(n)), notes.join(" | "));
    } finally {
      h.dispose();
    }
  });
});
