/**
 * What a BambuStudio G-code file actually prints with, and per-filament
 * temperature overrides (Spoolman temperature profiles).
 *
 * filamentPlan(text)
 *   The slicer filaments the print really extrudes (by scanning E moves per
 *   Tn, not by trusting Moonraker metadata, which may not be parsed yet right
 *   after an upload), with their type, colour, preset and temperatures.
 *
 * applyNozzleTemps(text, overrides)  /  applyBedTemp(text, bed)
 *   Rewrite M104/M109 (and M140/M190) S values that the slicer derived from a
 *   filament's preset so the print uses the spool's own temperatures.
 *   Only values that came from the preset are touched: the U1 start G-code's
 *   fixed preheat (140 °C), cooldown (70 °C) and "off" (S0) commands stay as
 *   they are, while the cleaning temperatures it derives from the filament's
 *   nozzle temperature (−90 / −50 °C) move with it.
 */

const { parseConfigBlock, plateByBedType, plateById } = require("./plate");
const { parseToolUsage } = require("./spoolman");

const list = (v, sep = ",") => String(v === undefined ? "" : v).split(sep).map((x) => x.trim());
const nums = (v) => list(v).map((x) => parseFloat(x));
const unquote = (s) => String(s || "").replace(/^"|"$/g, "");

// Start G-code temperatures derived from nozzle_temperature (Snapmaker U1 profile: S{nozzle_temperature[initial_extruder] - 90} / - 50)
const START_OFFSETS = [-90, -50];
// First line that belongs to the print itself (BambuStudio / OrcaSlicer markers)
const BODY_MARKERS = [/^; CHANGE_LAYER\b/m, /^;LAYER_CHANGE\b/m, /^;LAYER:\d+/m];

function bodyStart(text) {
  let idx = text.length;
  for (const re of BODY_MARKERS) {
    const m = re.exec(text);
    if (m && m.index < idx) idx = m.index;
  }
  return idx;
}

/**
 * @returns {{ projectCount: number, used: Array<{tool, type, color, preset, nozzle, nozzleFirst, mm}>, initialTool: number, bedType: string }}
 */
function filamentPlan(text) {
  const cfg = parseConfigBlock(text);
  const usage = parseToolUsage(text).perTool;
  let tools = Object.keys(usage).map(Number).filter((t) => usage[t] > 0).sort((a, b) => a - b);
  const first = /^T(\d+)\s*(?:;.*)?$/m.exec(text.slice(text.indexOf("; EXECUTABLE_BLOCK_START") >= 0 ? text.indexOf("; EXECUTABLE_BLOCK_START") : 0));
  const initialTool = first ? parseInt(first[1], 10) : tools[0] || 0;
  if (!tools.length) tools = [initialTool];

  const types = list(cfg.filament_type, ";");
  const colors = list(cfg.filament_colour, ";");
  const presets = list(cfg.filament_settings_id, ";").map(unquote);
  const nozzle = nums(cfg.nozzle_temperature);
  const nozzleFirst = nums(cfg.nozzle_temperature_initial_layer);
  const projectCount = Math.max(types.length, colors.length, presets.length, nozzle.length, 1);

  return {
    projectCount,
    initialTool,
    bedType: cfg.curr_bed_type || "",
    used: tools.map((t) => ({
      tool: t,
      type: types[t] || "",
      color: colors[t] || "",
      preset: presets[t] || "",
      nozzle: Number.isFinite(nozzle[t]) ? nozzle[t] : null,
      nozzleFirst: Number.isFinite(nozzleFirst[t]) ? nozzleFirst[t] : Number.isFinite(nozzle[t]) ? nozzle[t] : null,
      mm: Math.round((usage[t] || 0) * 100) / 100,
    })),
  };
}

/** Replace element `index` of a comma-separated "; key = a,b,c" CONFIG_BLOCK line. */
function setConfigListValue(text, key, index, value) {
  const re = new RegExp(`^; ${key} = (.*)$`, "m");
  return text.replace(re, (whole, v) => {
    const parts = String(v).split(",");
    if (index >= parts.length) return whole;
    parts[index] = String(value);
    return `; ${key} = ${parts.join(",")}`;
  });
}

/**
 * @param {string} text
 * @param {Object<number, {nozzle: number}>} overrides  slicer tool → new nozzle temperature
 * @returns {{ content: string, changed: boolean, applied: Array<{tool, from, to, firstFrom, firstTo}> }}
 */
function applyNozzleTemps(text, overrides) {
  const cfg = parseConfigBlock(text);
  const nozzle = nums(cfg.nozzle_temperature);
  const nozzleFirst = nums(cfg.nozzle_temperature_initial_layer);

  // Per tool: old value → new value, for the steady-state and first-layer temperatures
  const plan = new Map();
  const applied = [];
  for (const [toolStr, o] of Object.entries(overrides || {})) {
    const tool = Number(toolStr);
    const to = Math.round(Number(o && o.nozzle));
    const from = nozzle[tool];
    if (!(to > 0) || !(from > 0)) continue;
    const firstFrom = nozzleFirst[tool] > 0 ? nozzleFirst[tool] : from;
    const firstTo = Math.round(to + (firstFrom - from)); // keep the slicer's first-layer offset
    if (to === from && firstTo === firstFrom) continue;
    const m = new Map();
    m.set(firstFrom, firstTo);
    m.set(from, to); // steady-state wins if the two were equal
    plan.set(tool, { map: m, from, to });
    applied.push({ tool, from, to, firstFrom, firstTo });
  }
  if (!plan.size) return { content: text, changed: false, applied };

  const startEnd = bodyStart(text);
  const cfgStart = text.indexOf("; CONFIG_BLOCK_START");
  const cfgEnd = cfgStart >= 0 ? text.indexOf("; CONFIG_BLOCK_END", cfgStart) : -1;
  const inConfig = (o) => cfgStart >= 0 && o > cfgStart && (cfgEnd < 0 || o < cfgEnd);
  let tool = 0;
  let content = text.replace(/^(?:T(\d+)\b.*|(M104|M109)\b([^\n;]*)(.*))$/gm, (whole, tSel, cmd, args, comment, offset) => {
    if (tSel !== undefined) { tool = parseInt(tSel, 10); return whole; }
    if (inConfig(offset)) return whole;
    const sm = /\bS(\d+(?:\.\d+)?)\b/.exec(args);
    if (!sm) return whole;
    const tm = /\bT(\d+)\b/.exec(args);
    const target = tm ? parseInt(tm[1], 10) : tool;
    const p = plan.get(target);
    if (!p) return whole;
    const s = parseFloat(sm[1]);
    let to = p.map.get(s);
    if (to === undefined && offset < startEnd) {
      for (const d of START_OFFSETS) if (s === p.from + d) to = p.to + d;
    }
    if (to === undefined || to === s) return whole;
    return `${cmd}${args.replace(/\bS\d+(?:\.\d+)?\b/, `S${to}`)}${comment}`;
  });

  for (const a of applied) {
    content = setConfigListValue(content, "nozzle_temperature", a.tool, a.to);
    content = setConfigListValue(content, "nozzle_temperature_initial_layer", a.tool, a.firstTo);
  }
  return { content, changed: content !== text, applied };
}

/**
 * Set the bed temperature for the plate the file is sliced for (run after any
 * plate re-targeting). `tool` is the filament the slicer took the bed
 * temperature from (bed_temperature_formula = by_first_filament).
 * @returns {{ content, changed, from, to, firstFrom, firstTo } | { content, changed: false }}
 */
function applyBedTemp(text, tool, bed) {
  const to = Math.round(Number(bed));
  if (!(to > 0)) return { content: text, changed: false };
  const cfg = parseConfigBlock(text);
  const plate = plateByBedType(cfg.curr_bed_type) || plateById("textured");
  const from = nums(cfg[plate.key])[tool];
  const firstFrom = nums(cfg[`${plate.key}_initial_layer`])[tool];
  if (!(from > 0)) return { content: text, changed: false };
  const ff = firstFrom > 0 ? firstFrom : from;
  const firstTo = Math.round(to + (ff - from));
  const map = new Map([[ff, firstTo], [from, to]]);
  const cfgStart = text.indexOf("; CONFIG_BLOCK_START");
  const cfgEnd = cfgStart >= 0 ? text.indexOf("; CONFIG_BLOCK_END", cfgStart) : -1;
  let content = text.replace(/^(M140|M190)\b([^\n;]*)(.*)$/gm, (whole, cmd, args, comment, offset) => {
    if (cfgStart >= 0 && offset > cfgStart && (cfgEnd < 0 || offset < cfgEnd)) return whole;
    const sm = /\bS(\d+(?:\.\d+)?)\b/.exec(args);
    if (!sm) return whole;
    const v = map.get(parseFloat(sm[1]));
    return v === undefined ? whole : `${cmd}${args.replace(/\bS\d+(?:\.\d+)?\b/, `S${v}`)}${comment}`;
  });
  content = setConfigListValue(content, plate.key, tool, to);
  content = setConfigListValue(content, `${plate.key}_initial_layer`, tool, firstTo);
  return { content, changed: content !== text, from, to, firstFrom: ff, firstTo, plate: plate.id };
}

module.exports = { filamentPlan, applyNozzleTemps, applyBedTemp, setConfigListValue };
