/**
 * Sync the filaments loaded on the U1 into BambuStudio's filament list.
 *
 * BambuStudio's own "sync filaments" button only exists for Bambu Lab
 * printers, and the Device tab page can't talk to the slicer. What BambuStudio
 * does do is restore the filament list (presets + colours) from BambuStudio.conf
 * when it starts. So the Bridge:
 *
 *   1. reads what's loaded on each toolhead (print_task.json on the printer),
 *   2. picks the closest "… @U1" filament preset for each,
 *   3. writes them into BambuStudio.conf — immediately if BambuStudio is closed,
 *      otherwise as soon as it exits (BambuStudio rewrites the file on exit, so
 *      writing while it runs would be lost).
 *
 * The next time BambuStudio opens, filament 1-4 match toolheads 1-4.
 * A backup of the previous file is kept as BambuStudio.conf.bridge-backup.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const TOOLHEADS = 4;

// ─── Where BambuStudio keeps things ───
function bambuConfigDirs() {
  const dirs = [];
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    dirs.push(path.join(appdata, "BambuStudio"), path.join(appdata, "BambuStudioBeta"));
  } else if (process.platform === "darwin") {
    const lib = path.join(os.homedir(), "Library", "Application Support");
    dirs.push(path.join(lib, "BambuStudio"), path.join(lib, "BambuStudioBeta"));
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    dirs.push(path.join(cfg, "BambuStudio"), path.join(cfg, "BambuStudioBeta"),
      path.join(os.homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio"));
  }
  return dirs.filter((d) => fs.existsSync(path.join(d, "BambuStudio.conf")));
}

/** Names of all "… @U1" filament presets BambuStudio knows about. */
function listU1FilamentPresets(extraDirs = []) {
  const candidates = [
    path.join(__dirname, "..", "resources", "profiles", "Snapmaker.json"), // Windows: <BambuStudio>\bridge
    "/opt/BambuStudio/resources/profiles/Snapmaker.json",
    ...bambuConfigDirs().map((d) => path.join(d, "system", "Snapmaker.json")),
    ...extraDirs.map((d) => path.join(d, "Snapmaker.json")),
  ];
  const names = new Set();
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf-8").replace(/^﻿/, ""));
      for (const e of j.filament_list || []) {
        if (e.name && /@U1$/.test(e.name) && !/^fdm_/.test(e.name)) names.add(e.name);
      }
    } catch (_) { /* not there */ }
  }
  return [...names];
}

// ─── Matching loaded filament → preset ───
const norm = (s) => String(s || "").toLowerCase().replace(/[\s_-]+/g, " ").trim();

/**
 * Pick the best "@U1" preset for a loaded filament.
 * @param {{vendor?: string, type?: string, subtype?: string}} fil
 * @param {string[]} presets
 */
function matchPreset(fil, presets) {
  const type = String(fil.type || "").trim();
  if (!type) return null;
  const sub = String(fil.subtype || "").trim();
  const vendor = String(fil.vendor || "").trim();
  const byNorm = new Map(presets.map((p) => [norm(p), p]));
  const tries = [];
  for (const v of [vendor, "Snapmaker", "Generic", "Bambu"].filter(Boolean)) {
    if (sub) tries.push(`${v} ${type} ${sub} @U1`);
    tries.push(`${v} ${type} @U1`);
    if (!sub) tries.push(`${v} ${type} Basic @U1`);
  }
  for (const t of tries) {
    const hit = byNorm.get(norm(t));
    if (hit) return hit;
  }
  // Last resort: any preset of that material
  const re = new RegExp(`(^| )${norm(type).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);
  return presets.find((p) => re.test(norm(p.replace(/@U1$/, "")))) || null;
}

/** Colour from print_task.json ("RRGGBBAA") to BambuStudio's "#RRGGBB". */
function toHexColor(rgba) {
  const m = /^#?([0-9a-f]{6})/i.exec(String(rgba || ""));
  return m ? `#${m[1].toUpperCase()}` : null;
}

/**
 * What to put in each filament slot, from the printer's print_task.json.
 * Returns [{ toolhead, loaded, type, subtype, vendor, color, preset }] (4 rows).
 */
function buildPlan(task, presets) {
  const rows = [];
  for (let i = 0; i < TOOLHEADS; i++) {
    const exist = task.filament_exist ? task.filament_exist[i] !== false : !!(task.filament_type || [])[i];
    const fil = {
      type: (task.filament_type || [])[i] || "",
      subtype: (task.filament_sub_type || [])[i] || "",
      vendor: (task.filament_vendor || [])[i] || "",
    };
    const loaded = !!(exist && fil.type);
    rows.push({
      toolhead: i + 1,
      loaded,
      ...fil,
      color: loaded ? toHexColor((task.filament_color_rgba || [])[i]) : null,
      preset: loaded ? matchPreset(fil, presets) : null,
    });
  }
  return rows;
}

// ─── Reading / writing BambuStudio.conf ───
function splitConf(raw) {
  // BambuStudio (Windows) appends "# MD5 checksum …" after the JSON.
  const last = raw.lastIndexOf("}");
  if (last < 0) throw new Error("BambuStudio.conf isn't JSON");
  return { json: raw.slice(0, last + 1), hadChecksum: /# MD5 checksum/.test(raw.slice(last + 1)) };
}

function md5Line(text) {
  return `# MD5 checksum ${crypto.createHash("md5").update(text, "utf8").digest("hex").toUpperCase()}\n`;
}

/** Apply a plan to one BambuStudio.conf. Loaded toolheads overwrite slots 1-4; empty ones keep their slot. */
function applyPlanToConf(confPath, plan) {
  const raw = fs.readFileSync(confPath, "utf-8").replace(/^﻿/, "");
  const { json, hadChecksum } = splitConf(raw);
  const j = JSON.parse(json);

  // BambuStudio stores the slot list as presets.filaments (array) and the
  // per-slot colours as comma-joined strings in presets (PresetBundle.cpp).
  j.presets = j.presets || {};
  const split = (v) => (typeof v === "string" && v ? v.split(",") : []);
  const filaments = Array.isArray(j.presets.filaments) ? j.presets.filaments.slice() : [];
  const colors = split(j.presets.filament_colors);
  const multi = split(j.presets.filament_multi_colors);
  const types = split(j.presets.filament_color_types);
  const fallback = (plan.find((r) => r.preset) || {}).preset;
  for (let i = 0; i < plan.length; i++) {
    const r = plan[i];
    if (r.loaded && r.preset) {
      filaments[i] = r.preset;
      colors[i] = r.color || colors[i] || "#FFFFFF";
      multi[i] = colors[i];
      types[i] = "1"; // single solid colour
    } else {
      if (!filaments[i]) filaments[i] = fallback;
      if (!colors[i]) colors[i] = "#FFFFFF";
      if (!multi[i]) multi[i] = colors[i];
      if (!types[i]) types[i] = "1";
    }
  }
  const n = plan.length; // the U1 has 4 toolheads -> 4 slots
  j.presets.filaments = filaments.slice(0, n);
  j.presets.filament_colors = colors.slice(0, n).join(",");
  j.presets.filament_multi_colors = multi.slice(0, n).join(",");
  j.presets.filament_color_types = types.slice(0, n).join(",");
  // Remove stale per-slot keys some versions keep alongside the array
  for (const k of Object.keys(j.presets)) if (/^filament_\d\d$/.test(k)) delete j.presets[k];

  fs.copyFileSync(confPath, `${confPath}.bridge-backup`);
  const out = JSON.stringify(j, null, 4);
  fs.writeFileSync(confPath, out + "\n" + (hadChecksum ? md5Line(out) : ""), "utf-8");
}

// ─── Is BambuStudio running? ───
function isBambuRunning() {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile("tasklist", ["/FI", "IMAGENAME eq bambu-studio.exe", "/NH"], { windowsHide: true, timeout: 5000 }, (err, out) => {
        resolve(!err && /bambu-studio\.exe/i.test(out || ""));
      });
    } else {
      execFile("pgrep", ["-i", "-f", "bambu-studio|BambuStudio.*AppImage|/BambuStudio$"], { timeout: 5000 }, (err, out) => {
        resolve(!err && String(out || "").trim().length > 0);
      });
    }
  });
}

// ─── Pending-sync manager ───
class FilamentSync {
  constructor(log) {
    this.log = log;
    this.pending = null;      // plan waiting for BambuStudio to close
    this.lastApplied = null;  // { at, plan, files }
    this.timer = null;
  }

  async request(plan) {
    const dirs = bambuConfigDirs();
    if (!dirs.length) throw new Error("BambuStudio settings file not found — open and close BambuStudio once, then try again");
    if (!plan.some((r) => r.loaded && r.preset)) throw new Error("No loaded filament matched a U1 filament preset");
    if (await isBambuRunning()) {
      this.pending = plan;
      this._watch();
      this.log("INFO", "Filament sync queued until BambuStudio closes");
      return { applied: false, pending: true };
    }
    return { applied: true, ...this._apply(plan, dirs) };
  }

  cancel() {
    this.pending = null;
    clearInterval(this.timer);
    this.timer = null;
  }

  _apply(plan, dirs = bambuConfigDirs()) {
    const files = [];
    for (const d of dirs) {
      const f = path.join(d, "BambuStudio.conf");
      applyPlanToConf(f, plan);
      files.push(f);
    }
    this.lastApplied = { at: new Date().toISOString(), plan, files };
    this.log("INFO", `Filament sync written to ${files.join(", ")}: ${plan.map((r) => r.preset || "-").join(" | ")}`);
    return { files };
  }

  _watch() {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      if (!this.pending) return this.cancel();
      if (await isBambuRunning()) return;
      // Give BambuStudio a moment to finish writing its own config on exit.
      await new Promise((r) => setTimeout(r, 3000));
      try {
        this._apply(this.pending);
      } catch (e) {
        this.log("ERROR", `Filament sync failed: ${e.message}`);
      }
      this.cancel();
    }, 4000);
    if (this.timer.unref) this.timer.unref();
  }

  status() {
    return { pending: this.pending, lastApplied: this.lastApplied };
  }
}

module.exports = {
  bambuConfigDirs,
  listU1FilamentPresets,
  matchPreset,
  toHexColor,
  buildPlan,
  applyPlanToConf,
  splitConf,
  md5Line,
  isBambuRunning,
  FilamentSync,
};
