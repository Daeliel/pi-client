import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  answerText,
  frameArgs,
  listsModel,
  mentionsVideo,
  parseDuration,
  rawVideoBudget,
  secondsThatFit,
  serverError,
  shrinkArgs,
  stripBase64,
  videoMime,
} from "./video";

describe("watch_video helpers", () => {
  it("keeps the encoded video under the request limit", () => {
    const limit = 32 * 1024 * 1024;
    const raw = rawVideoBudget(limit);
    assert.ok(Math.ceil(raw / 3) * 4 < limit);
    assert.ok(raw > 23 * 1024 * 1024);
  });

  it("names the video type from the file", () => {
    assert.equal(videoMime("a/b/clip.MP4"), "video/mp4");
    assert.equal(videoMime("x.webm"), "video/webm");
    assert.equal(videoMime("x.mov"), "video/quicktime");
    assert.equal(videoMime("x.unknown"), "video/mp4");
  });

  it("notices a request about a video", () => {
    assert.ok(mentionsVideo("what happens in demo.mp4?"));
    assert.ok(mentionsVideo("watch this screen recording and tell me where it breaks"));
    assert.ok(!mentionsVideo("fix the login form"));
  });

  it("removes base64 from error text", () => {
    const b64 = "A".repeat(5000);
    const out = stripBase64(`bad request: data:video/mp4;base64,${b64} and ${b64}`);
    assert.ok(!out.includes("AAAA"));
    assert.match(out, /^bad request: \[base64 data removed\] and \[base64 data removed\]$/);
  });

  it("passes the server's own error message through", () => {
    assert.equal(serverError(413, JSON.stringify({ error: { message: "Request body too large" } })), "HTTP 413: Request body too large");
    assert.equal(serverError(400, JSON.stringify({ detail: "video not supported" })), "HTTP 400: video not supported");
    assert.equal(serverError(502, "Bad gateway"), "HTTP 502: Bad gateway");
  });

  it("takes the answer without the thinking", () => {
    assert.equal(answerText({ choices: [{ message: { content: "<think>hmm</think>\nA cat jumps." } }] }), "A cat jumps.");
    assert.equal(answerText({ choices: [{ message: { content: "only thinking</think>The answer." } }] }), "The answer.");
    assert.equal(answerText({}), "");
  });

  it("reads whether the server lists the model", () => {
    assert.deepEqual(listsModel({ data: [{ id: "a" }, { id: "b" }] }, "b"), { listed: true, served: ["a", "b"] });
    assert.deepEqual(listsModel({ data: [{ id: "a" }] }, "b"), { listed: false, served: ["a"] });
    assert.equal(listsModel({ nope: 1 }, "b"), undefined);
  });

  it("reads the length ffmpeg reports", () => {
    assert.equal(parseDuration("  Duration: 00:01:02.50, start: 0.000000, bitrate: 900 kb/s"), 62.5);
    assert.equal(parseDuration("no such file"), undefined);
  });

  it("cuts to what fits, with room to spare", () => {
    assert.equal(secondsThatFit(100, 50, 25), 45);
    assert.equal(secondsThatFit(10, 1000, 1), 1);
  });

  it("builds ffmpeg arguments", () => {
    const a = shrinkArgs("in.mov", "out.mp4", { start: 30, seconds: 20 });
    assert.deepEqual(a.slice(0, 5), ["-y", "-ss", "30", "-i", "in.mov"]);
    assert.ok(a.includes("-an") && a.includes("-t"));
    const f = frameArgs("in.mp4", "dir", { seconds: 8, count: 16 });
    assert.ok(f.join(" ").includes("fps=2.0000"));
    assert.ok(f.includes("16"));
  });
});

describe("watch_video labels", () => {
  it("shows sizes and frame times readably", async () => {
    const { mb, frameTime } = await import("./video");
    assert.equal(mb(20_000), "20 KB");
    assert.equal(mb(3 * 1048576), "3.0 MB");
    assert.equal(frameTime(65.25, 0.5), "1:05.3");
    assert.equal(frameTime(65.25, 4), "1:05");
  });
});
