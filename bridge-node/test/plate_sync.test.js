/**
 * Tests for build-plate re-targeting (plate.js), filament sync into
 * BambuStudio.conf (filament_sync.js) and spool matching (spoolman.js).
 * Run with: node --test test/plate_sync.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const plate = require("../plate");
const fsync = require("../filament_sync");
const { matchSpool, loadedFromTask } = require("../spoolman");

const GCODE = [
  "; HEADER_BLOCK_START", "; HEADER_BLOCK_END",
  "; EXECUTABLE_BLOCK_START",
  "PRINT_START", "M140 S65", "M190 S65", "G28 Z", "BED_MESH_CALIBRATE PROBE_COUNT=11,11",
  "T0", "G1 X1 E1", "M140 S60", "T1", "G1 X2 E1", "M140 S0",
  "; EXECUTABLE_BLOCK_END",
  "; CONFIG_BLOCK_START",
  "; curr_bed_type = Textured PEI Plate",
  "; textured_plate_temp = 60,70", "; textured_plate_temp_initial_layer = 65,70",
  "; hot_plate_temp = 55,80", "; hot_plate_temp_initial_layer = 58,80",
  "; cool_plate_temp = 35,0", "; cool_plate_temp_initial_layer = 35,0",
  "; eng_plate_temp = 55,80", "; eng_plate_temp_initial_layer = 55,80",
  "; CONFIG_BLOCK_END", "",
].join("\n");

describe("plate.plateOptions", () => {
  it("lists plates usable by every filament in the print", () => {
    const o = plate.plateOptions(GCODE);
    assert.equal(o.current, "textured");
    assert.deepEqual(o.tools, [0, 1]);
    const byId = Object.fromEntries(o.plates.map((p) => [p.id, p]));
    assert.equal(byId.textured.available, true);
    assert.equal(byId.smooth.available, true);
    assert.equal(byId.smooth.bedTemp, 80);
    assert.equal(byId.cool.available, false); // filament 2 has cool_plate_temp 0
  });
});

describe("plate.applyPlate", () => {
  it("rewrites bed temperatures, Z offset and bed type for a smooth plate", () => {
    const r = plate.applyPlate(GCODE, "smooth");
    assert.equal(r.changed, true);
    assert.match(r.content, /^M140 S58$/m);         // first layer 65 -> 58
    assert.match(r.content, /^M190 S58$/m);
    assert.match(r.content, /^M140 S55$/m);         // other layers 60 -> 55
    assert.match(r.content, /^M140 S0$/m);          // off stays off
    assert.match(r.content, /^G28 Z Z_OFFSET -0.07$/m);
    assert.match(r.content, /^BED_MESH_CALIBRATE PROBE_COUNT=11,11 Z_OFFSET=-0.07$/m);
    assert.match(r.content, /^; curr_bed_type = High Temp Plate$/m);
  });
  it("is a no-op for the plate the file was sliced for", () => {
    assert.equal(plate.applyPlate(GCODE, "textured").changed, false);
  });
  it("refuses a plate a filament doesn't support", () => {
    assert.throws(() => plate.applyPlate(GCODE, "cool"), /isn't supported/);
  });
  it("round-trips back to textured, removing the Z offset", () => {
    const smooth = plate.applyPlate(GCODE, "smooth").content;
    const back = plate.applyPlate(smooth, "textured").content;
    assert.match(back, /^G28 Z$/m);
    assert.match(back, /^BED_MESH_CALIBRATE PROBE_COUNT=11,11$/m);
  });
});

const PRESETS = ["Snapmaker PLA Basic @U1", "Snapmaker PLA Matte @U1", "Generic PETG @U1", "Bambu PLA Basic @U1", "Generic TPU @U1"];
const TASK = {
  filament_type: ["PLA", "PETG", "", "TPU"],
  filament_sub_type: ["Matte", "", "", ""],
  filament_vendor: ["Snapmaker", "Elegoo", "", "Generic"],
  filament_color_rgba: ["E53935FF", "1E88E5FF", "", "212121FF"],
  filament_exist: [true, true, false, true],
};

describe("filament_sync", () => {
  it("matches loaded filament to the closest U1 preset", () => {
    assert.equal(fsync.matchPreset({ vendor: "Snapmaker", type: "PLA", subtype: "Matte" }, PRESETS), "Snapmaker PLA Matte @U1");
    assert.equal(fsync.matchPreset({ vendor: "Elegoo", type: "PETG" }, PRESETS), "Generic PETG @U1");
    assert.equal(fsync.matchPreset({ vendor: "Bambu", type: "PLA" }, PRESETS), "Bambu PLA Basic @U1");
    assert.equal(fsync.matchPreset({ type: "PA-CF" }, PRESETS), null);
  });

  it("builds a 4-slot plan and writes it in BambuStudio's format", () => {
    const plan = fsync.buildPlan(TASK, PRESETS);
    assert.equal(plan.length, 4);
    assert.equal(plan[2].loaded, false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bsconf-"));
    const conf = path.join(dir, "BambuStudio.conf");
    const original = { app: { language: "en" }, presets: { filaments: ["Old A", "Old B", "Old C"], filament_colors: "#111111,#222222,#333333", printer: "Snapmaker U1 (0.4 nozzle)" } };
    const body = JSON.stringify(original, null, 4);
    fs.writeFileSync(conf, body + "\n" + fsync.md5Line(body));
    fsync.applyPlanToConf(conf, plan);
    const raw = fs.readFileSync(conf, "utf-8");
    const { json, hadChecksum } = fsync.splitConf(raw);
    assert.equal(hadChecksum, true);
    assert.ok(raw.endsWith(fsync.md5Line(json)), "checksum line matches the new JSON");
    const j = JSON.parse(json);
    assert.deepEqual(j.presets.filaments, ["Snapmaker PLA Matte @U1", "Generic PETG @U1", "Old C", "Generic TPU @U1"]);
    assert.equal(j.presets.filament_colors, "#E53935,#1E88E5,#333333,#212121");
    assert.equal(j.presets.filament_color_types, "1,1,1,1");
    assert.equal(j.presets.printer, "Snapmaker U1 (0.4 nozzle)");
    assert.equal(j.app.language, "en");
    assert.ok(fs.existsSync(conf + ".bridge-backup"));
  });
});

describe("spoolman.matchSpool", () => {
  const spools = [
    { id: 1, remaining_weight: 500, filament: { material: "PLA", color_hex: "1E88E5", name: "Blue" } },
    { id: 2, remaining_weight: 800, filament: { material: "PLA", color_hex: "E53935", name: "Red" } },
    { id: 3, remaining_weight: 800, filament: { material: "PETG", color_hex: "E53935", name: "Red PETG" } },
  ];
  it("picks same material, closest colour", () => {
    assert.equal(matchSpool({ type: "PLA", color: "#E0403A" }, spools).spool.id, 2);
    assert.equal(matchSpool({ type: "petg", color: "#E53935" }, spools).spool.id, 3);
  });
  it("returns null when the colour is clearly different", () => {
    assert.equal(matchSpool({ type: "PLA", color: "#FFFF00" }, spools), null);
  });
  it("reads loaded filament from print_task.json", () => {
    const l = loadedFromTask(TASK);
    assert.deepEqual(l[0], { loaded: true, type: "PLA", subtype: "Matte", color: "#E53935" });
    assert.equal(l[2].loaded, false);
  });
});

describe("SpoolmanTracker.syncFromPrinter", () => {
  const http = require("http");
  const { SpoolmanTracker } = require("../spoolman");
  const spoolList = [
    { id: 10, remaining_weight: 900, filament: { material: "PLA", color_hex: "E53935" } },
    { id: 11, remaining_weight: 900, filament: { material: "PETG", color_hex: "1E88E5" } },
    { id: 12, remaining_weight: 900, filament: { material: "PLA", color_hex: "FFFFFF" } },
  ];

  it("assigns spools from what's loaded, keeps manual picks, follows filament swaps", async () => {
    const srv = http.createServer((q, r) => { r.setHeader("Content-Type", "application/json"); r.end(JSON.stringify(spoolList)); });
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    let task = JSON.parse(JSON.stringify(TASK));
    const cfg = { enabled: true, url: `http://127.0.0.1:${srv.address().port}`, tools: { 1: 99 } }; // T2 picked by hand
    const t = new SpoolmanTracker({
      getConfig: () => cfg, saveConfig: () => {}, hasPrinter: () => true, log: () => {},
      stateFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sm-")), "s.json"),
      moonrakerFetch: async () => ({ ok: true, json: async () => task }),
    });
    try {
      await t.syncFromPrinter();
      assert.equal(cfg.tools[0], 10);   // red PLA
      assert.equal(cfg.tools[1], 99);   // manual pick kept on first look
      assert.equal(cfg.tools[3], undefined); // TPU: no matching spool
      // Swap toolhead 1 to white PLA
      task.filament_color_rgba[0] = "FAFAFAFF";
      await t.syncFromPrinter();
      assert.equal(cfg.tools[0], 12);
      // Swap toolhead 2 for a different blue PETG spool: now re-matched
      task.filament_vendor[1] = "Generic";
      task.filament_color_rgba[1] = "1A86E0FFFF".slice(0, 8);
      await t.syncFromPrinter();
      assert.equal(cfg.tools[1], 11);
      // Unload toolhead 1: auto-assigned spool is dropped
      task.filament_exist[0] = false;
      await t.syncFromPrinter();
      assert.equal(cfg.tools[0], undefined);
    } finally {
      srv.close();
    }
  });
});
