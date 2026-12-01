import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { kindOf } from "./index";
import { addComplaint, formatComplaint, markDone, readComplaints } from "./store";

describe("complaints store", () => {
  it("records a report; the same open problem again raises its count; done ones are kept but not open", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "complaints-"));
    try {
      const base = { check: "verify", kind: "false failure" as const, what: "npm test failed: 3 failures", why: "the failures were there before my change", model: "lan/qwen" };
      assert.equal(addComplaint(dir, base).isNew, true);
      const again = addComplaint(dir, { ...base, what: "npm  test failed: 3 failures " });
      assert.equal(again.isNew, false);
      assert.equal(again.complaint.count, 2);
      addComplaint(dir, { ...base, check: "scenarios", kind: "flaky", what: "S-02 timed out" });
      assert.equal(readComplaints(dir).length, 2);

      assert.equal(markDone(dir, [1]), 1);
      const all = readComplaints(dir);
      assert.deepEqual(all.map((c) => c.status), ["done", "open"]);
      assert.equal(markDone(dir, "all"), 1);
      assert.match(formatComplaint(all[0]!, 1), /^1\. \[verify\] false failure \(×2\) · .* · lan\/qwen · done\n {3}it said: npm test failed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("free-form kinds from small models map to the known ones", () => {
    assert.equal(kindOf("False-failure"), "false failure");
    assert.equal(kindOf("the check is flaky"), "flaky");
    assert.equal(kindOf("impossible requirement"), "impossible to satisfy");
    assert.equal(kindOf("instructions are ambiguous"), "unclear instructions");
    assert.equal(kindOf("hangs forever"), "slow or stuck");
    assert.equal(kindOf("bad vibes"), "other");
  });
});
