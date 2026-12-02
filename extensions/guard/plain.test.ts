import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { plainAsk, plainOutcome, plainWhat } from "./plain";
import { dangerousCommand, editFindings, networkCommand, secretCommand, strictFindings } from "./rules";

const where = { cwd: "/home/me/project", tmp: "/tmp" };

describe("guard findings in plain words", () => {
  it("no paths or commands in the sentence", () => {
    const cases: [string, string][] = [
      [plainWhat(dangerousCommand("rm -rf /home/me/other", where)[0]!), "delete files outside your project"],
      [plainWhat(dangerousCommand("sudo apt install x", where)[0]!), "run a command as administrator"],
      [plainWhat(dangerousCommand("chmod -R 777 .", where)[0]!), "make files writable by everyone"],
      [plainWhat(editFindings("/home/me/other/a.txt", where)[0]!), "change a file outside your project"],
      [plainWhat(secretCommand("cat .env")[0]!), "look at something that can hold passwords or keys"],
      [plainWhat(editFindings(".env", where).find((f) => f.kind === "secret")!), "change a file that can hold passwords or keys"],
      [plainWhat(networkCommand("curl https://x.example")[0]!), "reach the internet after reading web pages"],
      [plainWhat(strictFindings("git commit -m x")[0]!), "run a command that can change things"],
    ];
    for (const [got, want] of cases) assert.equal(got, want);
  });

  it("one sentence, every reason once, and the highest risk", () => {
    const findings = [...strictFindings("npm install"), ...secretCommand("cat .env")];
    const ask = plainAsk(findings);
    assert.equal(ask.say, "I'd like to run a command that can change things, and look at something that can hold passwords or keys.");
    assert.equal(ask.why, "You asked me to check with you before every change. Passwords and keys should stay private.");
    assert.equal(ask.risk, "high");
    assert.equal(plainAsk(strictFindings("npm install")).risk, "low");
  });

  it("what happened afterwards", () => {
    const f = strictFindings("npm install");
    assert.equal(plainOutcome(f, true, "you"), "You let me run a command that can change things.");
    assert.equal(plainOutcome(f, false, "you"), "You stopped me: I won't run a command that can change things.");
    assert.equal(plainOutcome(f, false, "rule"), "Stopped: I can't run a command that can change things while nobody is here to approve it.");
  });
});
