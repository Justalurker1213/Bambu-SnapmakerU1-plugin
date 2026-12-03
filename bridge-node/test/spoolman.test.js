/**
 * Unit tests for spoolman.js — G-code usage parsing, toolhead mapping,
 * prorating, and the tracker's print lifecycle against fake Moonraker/Spoolman.
 * Run with: node --test test/spoolman.test.js
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { Readable } = require("stream");
const {
  parseToolUsage,
  parseToolUsageStream,
  mapToPhysical,
  usageToReport,
  sameFile,
  summarizeSpool,
  SpoolmanTracker,
} = require("../spoolman");

const SAMPLE = [
  "; HEADER_BLOCK_START",
  "; total filament length [mm] : 123",
  "; HEADER_BLOCK_END",
  "M83 ; relative extrusion",
  "T0",
  "G1 X10 Y10 E5.5",
  "G1 X20 E4.5 ; comment E999",
  "G1 E-0.8 F1800 ; retract",
  "G1 E0.8",
  "T1",
  "G1 X5 E10",
  "G2 X1 Y1 I1 J1 E2",
  "M104 S200 T0 ; T parameter is not a tool change",
  "G1 X1 E1",
  "T0",
  "G0 X0 Y0",
  "G1 E3",
  "",
].join("\n");

describe("parseToolUsage", () => {
  it("sums relative extrusion per tool, net of retractions", () => {
    const u = parseToolUsage(SAMPLE);
    assert.deepEqual(u.perTool, { 0: 13, 1: 13 });
    assert.equal(u.total, 26);
  });

  it("handles absolute extrusion with G92 resets", () => {
    const g = ["M82", "G92 E0", "G1 X1 E2", "G1 X2 E5", "G1 E4.5", "G92 E0", "G1 E1"].join("\n");
    assert.deepEqual(parseToolUsage(g).perTool, { 0: 5.5 }); // 2 + 3 - 0.5 (retract) + 1
  });

  it("ignores E inside comments and non-move commands", () => {
    assert.deepEqual(parseToolUsage("M83\n; G1 E100\nM900 K0.02\nG1 X1 E1 ; E50\n").perTool, { 0: 1 });
  });

  it("streams across chunk boundaries identically", async () => {
    const chunks = [];
    for (let i = 0; i < SAMPLE.length; i += 7) chunks.push(SAMPLE.slice(i, i + 7));
    const u = await parseToolUsageStream(Readable.from(chunks));
    assert.deepEqual(u, parseToolUsage(SAMPLE));
  });
});

describe("mapToPhysical", () => {
  it("applies BambuStudio's slot → toolhead map", () => {
    assert.deepEqual(mapToPhysical({ 0: 10, 1: 5 }, [[0, 2], [1, 3]]), { 2: 10, 3: 5 });
  });
  it("merges slots printed on the same toolhead", () => {
    assert.deepEqual(mapToPhysical({ 0: 10, 1: 5 }, [[0, 1], [1, 1]]), { 1: 15 });
  });
  it("keeps unmapped tools", () => {
    assert.deepEqual(mapToPhysical({ 0: 10, 3: 1 }, [[0, 2]]), { 2: 10, 3: 1 });
  });
});

describe("usageToReport", () => {
  it("reports everything for a complete print", () => {
    assert.deepEqual(usageToReport({ 0: 100, 1: 50 }, 150, "complete", 0), { 0: 100, 1: 50 });
  });
  it("prorates a cancelled print by filament actually used", () => {
    assert.deepEqual(usageToReport({ 0: 100, 1: 50 }, 150, "cancelled", 75), { 0: 50, 1: 25 });
  });
  it("never reports more than planned", () => {
    assert.deepEqual(usageToReport({ 0: 10 }, 10, "error", 20), { 0: 10 });
  });
  it("reports nothing when a cancelled print extruded nothing", () => {
    assert.deepEqual(usageToReport({ 0: 10 }, 10, "cancelled", 0), {});
  });
});

describe("helpers", () => {
  it("sameFile matches by basename", () => {
    assert.equal(sameFile("benchy.gcode", "sub/benchy.gcode"), true);
    assert.equal(sameFile("a.gcode", "b.gcode"), false);
  });
  it("summarizeSpool builds a readable label", () => {
    const s = summarizeSpool({ id: 7, remaining_weight: 812.4, filament: { name: "Matte Black", material: "PLA", color_hex: "1a1a1a", vendor: { name: "Bambu" } } });
    assert.deepEqual(s, { id: 7, name: "Bambu PLA Matte Black", material: "PLA", color: "#1a1a1a", remaining_weight: 812, location: "" });
  });
});

// ─── Tracker lifecycle against fake servers ───

describe("SpoolmanTracker", () => {
  let spoolSrv, spoolUrl;
  const used = [];
  let printStats = { state: "standby", filename: "", filament_used: 0 };
  let components = ["file_manager"];
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spoolman-test-"));
    spoolSrv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const m = /^\/api\/v1\/spool\/(\d+)\/use$/.exec(req.url);
        if (req.method === "PUT" && m) {
          used.push({ id: Number(m[1]), ...JSON.parse(body) });
          res.setHeader("Content-Type", "application/json");
          return res.end(JSON.stringify({ id: Number(m[1]) }));
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise((r) => spoolSrv.listen(0, "127.0.0.1", r));
    spoolUrl = `http://127.0.0.1:${spoolSrv.address().port}`;
  });

  after(() => {
    spoolSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeTracker(cfg) {
    const json = (obj) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(obj) });
    return new SpoolmanTracker({
      getConfig: () => cfg,
      saveConfig: () => {},
      stateFile: path.join(tmpDir, `state-${Math.random()}.json`),
      moonrakerFetch: (p) => {
        if (p.startsWith("/printer/objects/query")) return json({ result: { status: { print_stats: printStats } } });
        if (p === "/server/info") return json({ result: { components } });
        if (p.startsWith("/server/files/gcodes/")) {
          return Promise.resolve({ ok: true, status: 200, body: Readable.from([SAMPLE]) });
        }
        return Promise.reject(new Error(`unexpected ${p}`));
      },
      hasPrinter: () => true,
      log: () => {},
    });
  }

  it("records mapped usage for a completed bridge print", async () => {
    used.length = 0;
    const cfg = { enabled: true, url: spoolUrl, tools: { 2: 11, 3: 12 }, autoTrack: false };
    const t = makeTracker(cfg);
    t.rememberUsage("benchy.gcode", parseToolUsage(SAMPLE));
    await t.beginJob("benchy.gcode", [[0, 2], [1, 3]]);
    t.stop();

    // Stale "complete" state from the previous print must not finish the job.
    printStats = { state: "complete", filename: "benchy.gcode", filament_used: 0 };
    await t.poll();
    assert.equal(used.length, 0);
    assert.ok(t.state.job);

    printStats = { state: "printing", filename: "benchy.gcode", filament_used: 5 };
    await t.poll();
    printStats = { state: "complete", filename: "benchy.gcode", filament_used: 26 };
    await t.poll();

    assert.deepEqual(used.sort((a, b) => a.id - b.id), [{ id: 11, use_length: 13 }, { id: 12, use_length: 13 }]);
    assert.equal(t.state.job, null);
    assert.equal(t.state.history[0].state, "complete");
  });

  it("auto-tracks a print started on the printer and prorates a cancel", async () => {
    used.length = 0;
    const cfg = { enabled: true, url: spoolUrl, tools: { 0: 21 }, autoTrack: true };
    const t = makeTracker(cfg);
    t.stop();
    printStats = { state: "printing", filename: "from_screen.gcode", filament_used: 1 };
    await t.poll(); // picks up the job (downloads + parses the file)
    assert.equal(t.state.job.source, "printer");
    await t.poll(); // marks it as seen printing
    printStats = { state: "cancelled", filename: "from_screen.gcode", filament_used: 13 };
    await t.poll();
    // T0 planned 13 of 26 mm; half the job ran → 6.5 mm. T1 has no spool assigned.
    assert.deepEqual(used, [{ id: 21, use_length: 6.5 }]);
    assert.deepEqual(t.state.history[0].skipped, [1]);
  });

  it("skips reporting when the printer's Moonraker has its own Spoolman", async () => {
    used.length = 0;
    components = ["file_manager", "spoolman"];
    const cfg = { enabled: true, url: spoolUrl, tools: { 0: 1, 1: 2 }, autoTrack: true };
    const t = makeTracker(cfg);
    t.stop();
    printStats = { state: "printing", filename: "x.gcode", filament_used: 1 };
    await t.poll();
    await t.poll();
    printStats = { state: "complete", filename: "x.gcode", filament_used: 26 };
    await t.poll();
    assert.equal(used.length, 0);
    assert.match(t.state.history[0].note, /double counting/);
    components = ["file_manager"];
  });

  it("queues reports while Spoolman is unreachable and retries", async () => {
    used.length = 0;
    const cfg = { enabled: true, url: "http://127.0.0.1:1", tools: { 0: 5 }, autoTrack: true };
    const t = makeTracker(cfg);
    t.stop();
    printStats = { state: "printing", filename: "y.gcode", filament_used: 1 };
    await t.poll();
    await t.poll();
    printStats = { state: "complete", filename: "y.gcode", filament_used: 26 };
    await t.poll();
    assert.equal(t.state.pendingReports.length, 1);
    cfg.url = spoolUrl; // Spoolman comes back
    printStats = { state: "standby", filename: "", filament_used: 0 };
    await t.poll();
    assert.equal(t.state.pendingReports.length, 0);
    assert.deepEqual(used, [{ id: 5, use_length: 13 }]);
  });
});
