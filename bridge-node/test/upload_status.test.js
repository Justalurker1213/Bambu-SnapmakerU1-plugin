"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { UploadStatus, progressStream } = require("../upload_status");

function harness(opts = {}) {
  let t = 1000;
  const sent = [];
  const us = new UploadStatus({ notify: (s) => sent.push(s), now: () => t, ...opts });
  return { us, sent, tick: (ms) => { t += ms; } };
}

test("start notifies immediately with receiving stage", () => {
  const { us, sent } = harness();
  us.start({ total: 100 });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].stage, "receiving");
  assert.strictEqual(sent[0].total, 100);
});

test("progress within a stage is throttled, stage changes are not", () => {
  const { us, sent, tick } = harness({ throttleMs: 250 });
  const h = us.start();
  h.update({ received: 10 });
  h.update({ received: 20 });
  assert.strictEqual(sent.length, 1);
  tick(300);
  h.update({ received: 30 });
  assert.strictEqual(sent.length, 2);
  h.update({ stage: "processing" });
  h.finish("done", { print: true });
  assert.deepStrictEqual(sent.map((s) => s.stage), ["receiving", "receiving", "processing", "done"]);
  assert.strictEqual(sent[3].print, true);
});

test("a newer upload makes the older handle inert", () => {
  const { us, sent } = harness();
  const a = us.start({ filename: "a.gcode" });
  const b = us.start({ filename: "b.gcode" });
  a.finish("failed", { error: "x" });
  assert.strictEqual(us.snapshot().filename, "b.gcode");
  assert.strictEqual(us.snapshot().stage, "receiving");
  assert.ok(sent.every((s) => s.stage !== "failed"));
  b.finish("done");
  assert.strictEqual(us.snapshot().stage, "done");
});

test("snapshot expires finished and stale uploads", () => {
  const { us, tick } = harness({ keepFinishedMs: 1000, staleMs: 5000 });
  assert.strictEqual(us.snapshot(), null);
  const h = us.start();
  tick(4000);
  assert.ok(us.snapshot());
  tick(2000);
  assert.strictEqual(us.snapshot(), null, "active upload with no updates for > staleMs is dropped");
  h.finish("done");
  assert.ok(us.snapshot());
  tick(1500);
  assert.strictEqual(us.snapshot(), null);
});

test("progressStream yields the whole buffer and reports progress", async () => {
  const buf = Buffer.alloc(200 * 1024, 7);
  const seen = [];
  const chunks = [];
  for await (const c of progressStream(buf, (sent, total) => seen.push([sent, total]), 64 * 1024)) chunks.push(c);
  assert.ok(Buffer.concat(chunks).equals(buf));
  assert.deepStrictEqual(seen.at(-1), [buf.length, buf.length]);
  assert.strictEqual(seen.length, 4);
});

test("custom activeStages: throttles within those stages, finished stages always sent", () => {
  const { us, sent, tick } = harness({ activeStages: ["plate", "starting"], throttleMs: 250 });
  const h = us.start({ stage: "plate" });
  h.update({ frac: 0.1 });
  assert.strictEqual(sent.length, 1, "throttled inside an active stage");
  h.update({ stage: "starting" });
  h.finish("done");
  assert.deepStrictEqual(sent.map((s) => s.stage), ["plate", "starting", "done"]);
  tick(30 * 1000);
  assert.strictEqual(us.snapshot(), null);
});
