/**
 * Build plate selection for BambuStudio G-code.
 *
 * BambuStudio only offers the plate-type dropdown for Bambu Lab printers; for
 * every third-party printer it forces "Textured PEI Plate" and disables the
 * control (Plater.cpp: combo_printer_bed->SelectAndNotify(btPEI - 1); Disable()).
 * So the slicer always writes textured-plate bed temperatures.
 *
 * The G-code's CONFIG_BLOCK carries each filament's bed temperature for every
 * plate type (cool_plate_temp, eng_plate_temp, hot_plate_temp,
 * textured_plate_temp, plus *_initial_layer), so the Bridge can re-target a
 * file to another plate at print time: rewrite the M140/M190 temperatures,
 * apply the Z offset the U1 start G-code uses for smooth (High Temp) plates,
 * and update curr_bed_type.
 */

const PLATES = [
  { id: "textured", name: "Textured PEI Plate", bedType: "Textured PEI Plate", key: "textured_plate_temp" },
  { id: "smooth", name: "Smooth PEI Plate (High Temp)", bedType: "High Temp Plate", key: "hot_plate_temp", zOffset: -0.07 },
  { id: "cool", name: "Cool Plate", bedType: "Cool Plate", key: "cool_plate_temp" },
  { id: "engineering", name: "Engineering Plate", bedType: "Engineering Plate", key: "eng_plate_temp" },
];

function plateById(id) { return PLATES.find((p) => p.id === id) || null; }
function plateByBedType(bedType) { return PLATES.find((p) => p.bedType === bedType) || null; }

/** Read "; key = value" lines from the CONFIG_BLOCK (or anywhere if no block markers). */
function parseConfigBlock(text) {
  const start = text.indexOf("; CONFIG_BLOCK_START");
  const end = text.indexOf("; CONFIG_BLOCK_END");
  const block = start >= 0 && end > start ? text.slice(start, end) : text;
  const cfg = {};
  const re = /^; ([a-z0-9_]+) = (.*)$/gm;
  let m;
  while ((m = re.exec(block)) !== null) cfg[m[1]] = m[2].trim();
  return cfg;
}

const numList = (v) => String(v || "").split(",").map((x) => parseFloat(x));

/** Tool indexes used by the G-code (T0..Tn commands). */
function usedTools(text) {
  const used = new Set();
  const re = /^T(\d+)\b/gm;
  let m;
  while ((m = re.exec(text)) !== null) used.add(parseInt(m[1], 10));
  if (!used.size) used.add(0);
  return [...used].sort((a, b) => a - b);
}

/**
 * Plates the file can be printed on. A plate is available when every used
 * filament has a non-zero bed temperature for it (0 means "not supported").
 */
function plateOptions(text) {
  const cfg = parseConfigBlock(text);
  const tools = usedTools(text);
  const current = plateByBedType(cfg.curr_bed_type) || plateById("textured");
  const plates = PLATES.map((p) => {
    const first = numList(cfg[`${p.key}_initial_layer`]);
    const other = numList(cfg[p.key]);
    const temps = tools.map((t) => ({ first: first[t], other: other[t] }));
    const available = temps.length > 0 && temps.every((x) => x.first > 0 && x.other > 0);
    const maxFirst = Math.max(...temps.map((x) => x.first || 0));
    return { id: p.id, name: p.name, available, bedTemp: available ? maxFirst : null };
  });
  return { current: current.id, tools, plates };
}

/**
 * Re-target G-code text to another plate. Returns { content, changed, from, to }.
 * Throws if the plate is unknown or unsupported by a used filament.
 */
function applyPlate(text, plateId) {
  const target = plateById(plateId);
  if (!target) throw new Error(`unknown plate type: ${plateId}`);
  const cfg = parseConfigBlock(text);
  const from = plateByBedType(cfg.curr_bed_type) || plateById("textured");
  if (from.id === target.id) return { content: text, changed: false, from: from.id, to: target.id };

  const opts = plateOptions(text);
  if (!opts.plates.find((p) => p.id === target.id).available) {
    throw new Error(`${target.name} isn't supported by one of the filaments in this print (its bed temperature is 0)`);
  }

  // Map each used filament's old bed temperatures to the new plate's.
  const map = new Map();
  const add = (fromTemp, toTemp) => {
    if (!(fromTemp > 0) || !(toTemp > 0)) return;
    const k = String(fromTemp);
    // Several filaments can share a source temperature; take the hottest target.
    map.set(k, Math.max(map.get(k) || 0, toTemp));
  };
  const oldFirst = numList(cfg[`${from.key}_initial_layer`]), oldOther = numList(cfg[from.key]);
  const newFirst = numList(cfg[`${target.key}_initial_layer`]), newOther = numList(cfg[target.key]);
  for (const t of opts.tools) {
    add(oldFirst[t], newFirst[t]);
    add(oldOther[t], newOther[t]);
  }

  let content = text.replace(/^(M140|M190)( [^\n;]*?)?S(\d+(?:\.\d+)?)/gm, (whole, cmd, mid, s) => {
    const to = map.get(String(parseFloat(s)));
    return to ? `${cmd}${mid || ""}S${to}` : whole;
  });

  content = content.replace(/^; curr_bed_type = .*$/m, `; curr_bed_type = ${target.bedType}`);

  // Z offset used by the U1 start G-code for smooth plates. Only the start
  // sequence's homing / mesh lines are touched (first occurrence of each).
  const dz = (target.zOffset || 0) - (from.zOffset || 0);
  if (dz !== 0) {
    const z = target.zOffset || 0;
    content = content.replace(/^G28 Z(?: Z_OFFSET -?[\d.]+)?[ \t]*$/m, z ? `G28 Z Z_OFFSET ${z}` : "G28 Z");
    content = content.replace(/^(BED_MESH_CALIBRATE PROBE_COUNT=\d+,\d+)(?: Z_OFFSET=-?[\d.]+)?[ \t]*$/m, (w, base) => (z ? `${base} Z_OFFSET=${z}` : base));
  }

  return { content, changed: true, from: from.id, to: target.id };
}

module.exports = { PLATES, plateById, plateByBedType, parseConfigBlock, usedTools, plateOptions, applyPlate };
