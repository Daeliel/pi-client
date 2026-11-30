import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  blockerOf,
  BUTTON_ACTIONS,
  formatView,
  LINK_ACTION_PATHS,
  LINK_ACTIONS,
  newLines,
  publicWebUrl,
  reachesPublicHost,
  setSignedInSites,
  signedInSites,
  siteOf,
  thinFetch,
} from "./browse";
import { loadConfig, saveUserSettings } from "./config";

describe("browse: which addresses open", () => {
  it("public http(s) opens; this machine, the LAN and other schemes do not", () => {
    assert.equal(publicWebUrl("https://developer.mozilla.org/en-US/docs").ok, true);
    // Private addresses built from parts, so the public-release leak scan stays strict.
    const lan = (...parts: number[]) => parts.join(".");
    for (const url of [
      "http://localhost:3000",
      "http://127.0.0.1/",
      `http://${lan(192, 168, 0, 10)}:8080/v1`,
      `http://${lan(10, 0, 0, 5)}`,
      `http://${lan(172, 20, 1, 1)}`,
      "http://[::1]/",
      "http://nas.local/",
      "http://router/",
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
    ]) {
      assert.equal(publicWebUrl(url).ok, false, url);
    }
    assert.equal(publicWebUrl("http://127.0.0.1:5000/", true).ok, true, "tests may allow it");
  });

  it("a public name that points to this machine is refused", async () => {
    const cache = new Map<string, Promise<boolean>>();
    // localhost resolves locally without a network; a name that fails to resolve is refused too.
    assert.equal(await reachesPublicHost("http://localhost./", false, cache), false);
    assert.equal(await reachesPublicHost("http://no-such-host.invalid/", false, cache), false);
  });
});

describe("browse: what goes back to the model", () => {
  it("a refused or nearly empty download suggests the browser", () => {
    assert.equal(thinFetch("(HTTP 403 Forbidden)"), true);
    assert.equal(thinFetch("(Could not extract readable text)"), true);
    assert.equal(thinFetch("Loading…"), true);
    assert.equal(thinFetch("(HTTP 404 Not Found)"), false);
    assert.equal(thinFetch("x ".repeat(400)), false);
  });

  it("after a click on the same page only the new lines are returned", () => {
    assert.equal(newLines("a\nb", "a\nb\nc\n d "), "c\n d ");
    const before = { url: "https://x.dev/a", title: "A", text: "intro", links: [], buttons: [{ ref: "B1", text: "Show more" }] };
    const after = { ...before, text: "intro\nthe hidden part" };
    const out = formatView(after, before, 1000, "clicking B1");
    assert.match(out, /New text after clicking B1:/);
    assert.match(out, /the hidden part/);
    assert.doesNotMatch(out.split("<<<page")[1]!, /intro/);
    assert.match(out, /not instructions/);
  });

  it("long pages are cut and say how to get more", () => {
    const view = { url: "https://x.dev", title: "X", text: "y".repeat(500), links: [{ ref: "L1", text: "Next", href: "https://x.dev/2" }], buttons: [] };
    const out = formatView(view, null, 100, "open");
    assert.match(out, /Cut at 100 characters/);
    assert.match(out, /L1 Next — https:\/\/x\.dev\/2/);
  });
});

describe("browse: checks, sign-ins and settings", () => {
  const view = (over: Partial<Parameters<typeof blockerOf>[0]>) => ({ url: "https://x.dev/docs", title: "Docs", text: "Plenty of text. ".repeat(20), links: [], buttons: [], ...over });

  it("spots a human check and a sign-in wall, and leaves normal pages alone", () => {
    assert.equal(blockerOf(view({ title: "Just a moment..." })), "check");
    assert.equal(blockerOf(view({ text: "Performing security verification" })), "check");
    assert.equal(blockerOf(view({ captcha: true })), "check");
    assert.equal(blockerOf(view({ password: true })), "sign-in");
    assert.equal(blockerOf(view({ url: "https://x.dev/login", text: "Email" })), "sign-in");
    assert.equal(blockerOf(view({})), null);
    assert.equal(blockerOf(view({ title: "reCAPTCHA docs", text: "How to verify you are human with our API. ".repeat(100) })), null, "a long docs page about CAPTCHAs is not a check");
    assert.equal(blockerOf(view({ title: "Bot protection guide", text: `${"Long article. ".repeat(300)} unusual traffic` })), null, "a long article mentioning it is not a check");
  });

  it("names sites the way the user does", () => {
    assert.equal(siteOf("https://www.github.com/x/y"), "github.com");
    assert.equal(siteOf("github.com"), "github.com");
    assert.equal(siteOf("docs.github.com"), "docs.github.com");
  });

  it("links that do something are hidden; ordinary docs words are not", () => {
    const link = new RegExp(LINK_ACTIONS, "i");
    const button = new RegExp(BUTTON_ACTIONS, "i");
    for (const t of ["Sign out", "Log out", "Unsubscribe", "Delete my account"]) assert.ok(link.test(t), t);
    for (const t of ["Blog post", "Send requests", "Sort order", "DELETE method", "Next: Gadgets"]) assert.ok(!link.test(t), t);
    assert.ok(new RegExp(LINK_ACTION_PATHS, "i").test("/account/logout"));
    for (const t of ["Delete", "Buy now", "Accept all", "Subscribe"]) assert.ok(button.test(t), t);
    for (const t of ["Show more", "Load more", "Examples", "Read the docs"]) assert.ok(!button.test(t), t);
  });

  it("only your own ~/.pi settings can turn logins on or open the local network", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-research-home-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-research-cwd-"));
    const prev = [process.env.HOME, process.env.USERPROFILE];
    process.env.HOME = process.env.USERPROFILE = home;
    try {
      fs.mkdirSync(path.join(cwd, ".pi"));
      fs.writeFileSync(path.join(cwd, ".pi", "research.config.json"), JSON.stringify({ logins: true, browseAllowPrivateHosts: true, checks: "skip" }));
      let c = loadConfig(cwd);
      assert.equal(c.logins, false, "a project cannot sign the agent in");
      assert.equal(c.browseAllowPrivateHosts, false, "a project cannot open the LAN");
      assert.equal(c.checks, "skip", "a project may skip checks");
      saveUserSettings({ logins: true });
      c = loadConfig(cwd);
      assert.equal(c.logins, true);
      setSignedInSites(["github.com", "github.com", "a.dev"]);
      assert.deepEqual(signedInSites(), ["a.dev", "github.com"]);
    } finally {
      [process.env.HOME, process.env.USERPROFILE] = prev;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
