import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendLog, formatEntry, logPath, mask, readLog } from "./log";

describe("guard log", () => {
  it("keys and tokens are masked; ordinary text is kept", () => {
    const cases: [string, RegExp, string][] = [
      ["API_KEY=abc123secret npm start", /API_KEY=\*\*\*/, "abc123secret"],
      ['curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" https://x.io', /Authorization: Bearer \*\*\*/, "eyJhbGci"],
      ["git push https://ghp_ABCDEFGHIJKLMNOPQRSTUVWX@github.com/x/y", /\*\*\*/, "ghp_ABCDEF"],
      ["mysql --password=hunter2 -u root", /--password=\*\*\*/, "hunter2"],
      ["export OPENAI_API_KEY='sk-proj-AbCdEf123456GhIjKl7890'", /\*\*\*/, "sk-proj"],
      ["echo aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3", /\*\*\*/, "aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3"],
    ];
    for (const [text, shows, hidden] of cases) {
      const out = mask(text);
      assert.match(out, shows, text);
      assert.ok(!out.includes(hidden), `${text} → ${out}`);
    }
    for (const text of ["npm run build", "git log --author=me", "rm -rf node_modules", "git show 3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a"]) {
      assert.equal(mask(text), text);
    }
  });

  it("lines are written, read back newest last, and the file is trimmed to its newer half", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-log-"));
    try {
      appendLog(dir, { outcome: "blocked-by-user", tool: "bash", detail: "rm -rf ../x   with  spaces", what: ["delete ../x (outside the project)"] });
      appendLog(dir, { outcome: "allowed-once", tool: "bash", detail: "TOKEN=abc npm publish", what: ["run `npm publish`"] });
      const got = readLog(dir);
      assert.equal(got.length, 2);
      assert.equal(got[0]!.detail, "rm -rf ../x with spaces");
      assert.equal(got[1]!.detail, "TOKEN=*** npm publish");
      assert.match(formatEntry(got[0]!), /blocked \(you\) {2}· {2}delete \.\.\/x \(outside the project\) {2}· {2}bash: rm -rf/);

      const big = "x".repeat(250);
      for (let i = 0; i < 2500; i++) appendLog(dir, { outcome: "ran-unattended", tool: "bash", detail: `${i} ${big}`, what: [] });
      assert.ok(fs.statSync(logPath(dir)).size <= 512 * 1024 + 1024);
      const last = readLog(dir, 1)[0]!;
      assert.match(last.detail, /^2499 /, "the newest entry survives trimming");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
