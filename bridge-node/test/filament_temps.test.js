/**
 * Tests for filament_temps.js: which filaments a print really uses, and
 * Spoolman temperature overrides. Run with: node --test test/filament_temps.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const ft = require("../filament_temps");

// Shaped like a BambuStudio U1 file: project with 4 filaments, only filament 3 (T2) prints.
const GCODE = [
  "; HEADER_BLOCK_START", "; HEADER_BLOCK_END",
  "; EXECUTABLE_BLOCK_START",
  "PRINT_START",
  "M140 S65",
  "M104 T2 S140",
  "T2",
  "M104 S0 T0 A0", "M104 S0 T1 A0", "M104 S0 T2 A0", "M104 S0 T3 A0",
  "M104 T2 S130",
  "M109 T2 S130",
  "M109 S170",
  "M104 S130",
  "M190 S65",
  "M109 S225",
  "M83",
  "; CHANGE_LAYER",
  "G1 X10 E5",
  "M104 S220 ; layer 2 temperature",
  "G1 X20 E5",
  "M140 S60 ; set bed temperature",
  "M104 S70 T1 ; cooldown idle",
  "; EXECUTABLE_BLOCK_END",
  "; CONFIG_BLOCK_START",
  "; curr_bed_type = Textured PEI Plate",
  "; filament_type = PLA;PLA;PLA;PETG",
  "; filament_colour = #000000;#D1D3D5;#F7E6DE;#C12E1F",
  '; filament_settings_id = "A";"B";"Bambu PLA Basic @U1";"D"',
  "; nozzle_temperature = 220,220,220,250",
  "; nozzle_temperature_initial_layer = 220,220,225,250",
  "; textured_plate_temp = 60,60,60,70",
  "; textured_plate_temp_initial_layer = 65,65,65,70",
  "; CONFIG_BLOCK_END", "",
].join("\n");

const lines = (s) => s.split("\n");
const changedLines = (a, b) => lines(a).map((l, i) => [l, lines(b)[i]]).filter(([x, y]) => x !== y);

describe("filamentPlan", () => {
  it("lists only filaments that extrude, with their slicer settings", () => {
    const p = ft.filamentPlan(GCODE);
    assert.equal(p.projectCount, 4);
    assert.equal(p.initialTool, 2);
    assert.deepEqual(p.used.map((u) => u.tool), [2]);
    assert.equal(p.used[0].color, "#F7E6DE");
    assert.equal(p.used[0].preset, "Bambu PLA Basic @U1");
    assert.equal(p.used[0].nozzle, 220);
    assert.equal(p.used[0].nozzleFirst, 225);
  });
});

describe("applyNozzleTemps", () => {
  it("moves preset temperatures and start-G-code cleaning temps, keeps fixed ones", () => {
    const r = ft.applyNozzleTemps(GCODE, { 2: { nozzle: 210 } });
    assert.deepEqual(r.applied, [{ tool: 2, from: 220, to: 210, firstFrom: 225, firstTo: 215 }]);
    const out = lines(r.content);
    assert.ok(out.includes("M104 T2 S140"), "fixed preheat untouched");
    assert.ok(out.includes("M104 S0 T2 A0"), "off untouched");
    assert.ok(out.includes("M104 T2 S120") && out.includes("M109 T2 S120") && out.includes("M104 S120"), "nozzle −90 clean temp moves");
    assert.ok(out.includes("M109 S160"), "nozzle −50 clean temp moves");
    assert.ok(out.includes("M109 S215"), "first layer keeps the slicer's +5 offset");
    assert.ok(out.includes("M104 S210 ; layer 2 temperature"), "steady-state temperature");
    assert.ok(out.includes("M104 S70 T1 ; cooldown idle"), "other tools untouched");
    assert.ok(out.includes("; nozzle_temperature = 220,220,210,250"));
    assert.ok(out.includes("; nozzle_temperature_initial_layer = 220,220,215,250"));
  });

  it("is a no-op without overrides or when temps already match", () => {
    assert.equal(ft.applyNozzleTemps(GCODE, {}).changed, false);
    assert.equal(ft.applyNozzleTemps(GCODE, { 2: { nozzle: 220 } }).changed, false);
  });

  it("is idempotent once applied", () => {
    const once = ft.applyNozzleTemps(GCODE, { 2: { nozzle: 210 } }).content;
    assert.equal(ft.applyNozzleTemps(once, { 2: { nozzle: 210 } }).changed, false);
  });
});

describe("applyBedTemp", () => {
  it("sets the bed for the current plate and keeps the first-layer offset", () => {
    const r = ft.applyBedTemp(GCODE, 2, 55);
    assert.equal(r.plate, "textured");
    const diff = changedLines(GCODE, r.content).map(([, y]) => y);
    assert.deepEqual(diff, [
      "M140 S60",
      "M190 S60",
      "M140 S55 ; set bed temperature",
      "; textured_plate_temp = 60,60,55,70",
      "; textured_plate_temp_initial_layer = 65,65,60,70",
    ]);
  });
});
