/**
 * Spoolman integration (bridge-side filament usage tracking).
 *
 * The stock Snapmaker U1 firmware does not let users edit moonraker.conf, so
 * Moonraker's own [spoolman] component is usually unavailable. Instead the
 * Bridge does the bookkeeping:
 *
 *   1. When a print is uploaded/started, the G-code is scanned and the
 *      filament length extruded by each tool (T0..T3) is summed.
 *   2. BambuStudio's extruder map (slicer filament slot → physical toolhead)
 *      is applied, so usage lands on the toolhead that actually printed it.
 *   3. print_stats is polled; when the job finishes the per-toolhead length is
 *      sent to Spoolman (PUT /api/v1/spool/{id}/use) for the spool assigned to
 *      that toolhead. Cancelled/failed prints are prorated by the share of the
 *      job's filament that was actually extruded.
 *
 * Prints started elsewhere (printer screen, Snapmaker app) are picked up too
 * when autoTrack is on; they use an identity toolhead mapping.
 *
 * If the printer's Moonraker reports its own spoolman component (custom
 * firmware), reporting is skipped to avoid double-counting unless
 * `force` is set.
 */

const fs = require("fs");
const fetch = require("node-fetch");

const TERMINAL_STATES = new Set(["complete", "cancelled", "error"]);
const ACTIVE_STATES = new Set(["printing", "paused"]);
const POLL_MS = 15000;
const MAX_HISTORY = 25;

// ─── G-code usage parser ───

/**
 * Streaming G-code scanner that sums extrusion per tool.
 * Handles relative (M83) and absolute (M82) E, G92 E resets and Tn tool
 * changes. Net E (extrusion minus retraction) equals filament consumed.
 */
class ToolUsageParser {
  constructor() {
    this.tool = 0;
    this.relative = false; // Klipper default is absolute until M83
    this.lastE = 0;
    this.perTool = {};
    this.carry = "";
  }

  feed(chunk) {
    const text = this.carry + chunk;
    const lines = text.split("\n");
    this.carry = lines.pop();
    for (const line of lines) this._line(line);
  }

  end() {
    if (this.carry) this._line(this.carry);
    this.carry = "";
    const perTool = {};
    let total = 0;
    for (const [t, mm] of Object.entries(this.perTool)) {
      if (mm > 0.001) {
        perTool[t] = Math.round(mm * 100) / 100;
        total += perTool[t];
      }
    }
    return { perTool, total: Math.round(total * 100) / 100 };
  }

  _line(raw) {
    const semi = raw.indexOf(";");
    const line = (semi === -1 ? raw : raw.slice(0, semi)).trim();
    if (!line) return;
    const cmd = line.split(/\s+/, 1)[0].toUpperCase();

    if (/^T\d+$/.test(cmd)) {
      // Klipper keeps one logical E position across tool changes, so lastE carries over.
      this.tool = parseInt(cmd.slice(1), 10);
      return;
    }
    if (cmd === "M83") { this.relative = true; return; }
    if (cmd === "M82") { this.relative = false; return; }
    if (cmd === "G92") {
      const m = /\bE(-?\d*\.?\d+)/i.exec(line);
      if (m) this.lastE = parseFloat(m[1]);
      return;
    }
    if (cmd === "G0" || cmd === "G1" || cmd === "G2" || cmd === "G3") {
      const m = /\bE(-?\d*\.?\d+)/i.exec(line);
      if (!m) return;
      const e = parseFloat(m[1]);
      if (!Number.isFinite(e)) return;
      const delta = this.relative ? e : e - this.lastE;
      if (!this.relative) this.lastE = e;
      this.perTool[this.tool] = (this.perTool[this.tool] || 0) + delta;
    }
  }
}

/** Parse a whole G-code string. Returns { perTool: {tool: mm}, total }. */
function parseToolUsage(text) {
  const p = new ToolUsageParser();
  p.feed(text);
  return p.end();
}

/** Parse a readable stream (e.g. node-fetch response body). */
function parseToolUsageStream(stream) {
  return new Promise((resolve, reject) => {
    const p = new ToolUsageParser();
    stream.setEncoding && stream.setEncoding("utf-8");
    stream.on("data", (d) => p.feed(typeof d === "string" ? d : d.toString("utf-8")));
    stream.on("end", () => resolve(p.end()));
    stream.on("error", reject);
  });
}

/**
 * Apply BambuStudio's extruder_map_table ([[slicerTool, physicalTool], ...])
 * to per-tool usage. Unmapped tools keep their index.
 */
function mapToPhysical(perTool, mapTable = []) {
  const map = new Map(mapTable.map(([from, to]) => [Number(from), Number(to)]));
  const out = {};
  for (const [tool, mm] of Object.entries(perTool || {})) {
    const phys = map.has(Number(tool)) ? map.get(Number(tool)) : Number(tool);
    out[phys] = Math.round(((out[phys] || 0) + mm) * 100) / 100;
  }
  return out;
}

/**
 * How much of each tool's planned usage to report for a finished job.
 * Complete prints report everything; cancelled/failed prints are prorated by
 * the fraction of planned filament the printer actually extruded.
 */
function usageToReport(perTool, plannedTotal, state, filamentUsedMm) {
  let ratio = 1;
  if (state !== "complete") {
    if (!(plannedTotal > 0) || !(filamentUsedMm >= 0)) return {};
    ratio = Math.min(1, filamentUsedMm / plannedTotal);
  }
  const out = {};
  for (const [tool, mm] of Object.entries(perTool || {})) {
    const v = Math.round(mm * ratio * 100) / 100;
    if (v > 0.01) out[tool] = v;
  }
  return out;
}

function sameFile(a, b) {
  if (!a || !b) return false;
  const base = (s) => String(s).replace(/^.*[\\/]/, "").toLowerCase();
  return a === b || base(a) === base(b);
}

// ─── Matching what's loaded on the printer to a Spoolman spool ───

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(String(hex || ""));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Perceptual-ish RGB distance (0 = identical, ~765 = black vs white). */
function colorDistance(a, b) {
  const x = hexToRgb(a), y = hexToRgb(b);
  if (!x || !y) return Infinity;
  const rm = (x[0] + y[0]) / 2;
  const dr = x[0] - y[0], dg = x[1] - y[1], db = x[2] - y[2];
  return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
}

const MATCH_MAX_DISTANCE = 150; // beyond this the colours are clearly different
const normMat = (s) => String(s || "").toUpperCase().replace(/[\s_]+/g, "-").trim();

/**
 * Best spool for a loaded filament: same material, closest colour.
 * @param {{type: string, subtype?: string, color?: string}} fil  color as "#RRGGBB"
 * @param {object[]} spools  raw Spoolman spool objects
 * @returns {{ spool: object, distance: number } | null}
 */
function matchSpool(fil, spools) {
  const type = normMat(fil.type);
  if (!type) return null;
  let best = null;
  for (const s of spools || []) {
    const f = s.filament || {};
    if (normMat(f.material) !== type) continue;
    const hex = f.color_hex || (f.multi_color_hexes ? String(f.multi_color_hexes).split(",")[0] : null);
    let d = fil.color && hex ? colorDistance(fil.color, hex) : MATCH_MAX_DISTANCE - 1;
    // Small nudges: subtype named in the filament ("Matte", "Silk"…), spool with filament left
    if (fil.subtype && String(f.name || "").toLowerCase().includes(String(fil.subtype).toLowerCase())) d -= 10;
    if (typeof s.remaining_weight === "number" && s.remaining_weight <= 0) d += 40;
    if (!best || d < best.distance) best = { spool: s, distance: d };
  }
  return best && best.distance <= MATCH_MAX_DISTANCE ? best : null;
}

/** Loaded filament per toolhead from the printer's print_task.json. */
function loadedFromTask(task, count = 4) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const exist = task.filament_exist ? task.filament_exist[i] !== false : !!(task.filament_type || [])[i];
    const type = (task.filament_type || [])[i] || "";
    const m = /^#?([0-9a-f]{6})/i.exec(String((task.filament_color_rgba || [])[i] || ""));
    out.push({
      loaded: !!(exist && type),
      type,
      subtype: (task.filament_sub_type || [])[i] || "",
      color: m ? `#${m[1].toUpperCase()}` : null,
    });
  }
  return out;
}

const loadedSignature = (f) => (f.loaded ? `${normMat(f.type)}|${f.subtype}|${f.color || ""}` : "empty");

// ─── Spoolman REST client ───

class SpoolmanClient {
  constructor(baseUrl, timeoutMs = 8000) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  async _req(method, path, body) {
    if (!/^https?:\/\//i.test(this.baseUrl)) throw new Error("Spoolman URL must start with http:// or https://");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const r = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
      if (!r.ok) {
        const msg = data && data.message ? data.message : `HTTP ${r.status}`;
        throw new Error(`Spoolman ${method} ${path}: ${msg}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  info() { return this._req("GET", "/api/v1/info"); }
  listSpools() { return this._req("GET", "/api/v1/spool?allow_archived=false"); }
  getSpool(id) { return this._req("GET", `/api/v1/spool/${encodeURIComponent(id)}`); }
  useLength(id, mm) { return this._req("PUT", `/api/v1/spool/${encodeURIComponent(id)}/use`, { use_length: mm }); }
}

/** Compact spool summary for the UI. */
function summarizeSpool(s) {
  const f = s.filament || {};
  return {
    id: s.id,
    name: [f.vendor && f.vendor.name, f.material, f.name].filter(Boolean).join(" ") || `Spool ${s.id}`,
    material: f.material || "",
    color: f.color_hex ? `#${String(f.color_hex).replace(/^#/, "").slice(0, 6)}` : null,
    remaining_weight: typeof s.remaining_weight === "number" ? Math.round(s.remaining_weight) : null,
    location: s.location || "",
  };
}

// ─── Tracker ───

const DEFAULT_CONFIG = { enabled: false, url: "", tools: {}, autoTrack: true, autoMatch: true, force: false };
const MATCH_EVERY_MS = 30000;

class SpoolmanTracker {
  /**
   * @param {object} opts
   * @param {() => object} opts.getConfig      returns the spoolman config object (mutable)
   * @param {() => void}   opts.saveConfig     persists bridge config
   * @param {string}       opts.stateFile      path for job/history persistence
   * @param {(p: string, o?: object) => Promise<Response>} opts.moonrakerFetch
   * @param {() => boolean} opts.hasPrinter
   * @param {(lvl: string, msg: string) => void} opts.log
   */
  constructor(opts) {
    this.opts = opts;
    this.state = { job: null, history: [], pendingReports: [], loaded: {}, autoAssigned: {} };
    this.lastMatchAt = 0;
    this.usageCache = new Map(); // printer file path → { perTool, total }
    this.timer = null;
    this.busy = false;
    this.lastError = null;
    this.moonrakerHasSpoolman = null;
    this._load();
  }

  config() {
    const c = this.opts.getConfig();
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) if (c[k] === undefined) c[k] = typeof v === "object" ? { ...v } : v;
    return c;
  }

  client() { return new SpoolmanClient(this.config().url); }

  _load() {
    try {
      if (fs.existsSync(this.opts.stateFile)) {
        const s = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf-8"));
        this.state = { job: s.job || null, history: s.history || [], pendingReports: s.pendingReports || [], loaded: s.loaded || {}, autoAssigned: s.autoAssigned || {} };
      }
    } catch (e) {
      this.opts.log("WARN", `Spoolman: could not read state file: ${e.message}`);
    }
  }

  _save() {
    try {
      fs.writeFileSync(this.opts.stateFile, JSON.stringify(this.state, null, 2), "utf-8");
    } catch (e) {
      this.opts.log("WARN", `Spoolman: could not write state file: ${e.message}`);
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll().catch((e) => this.opts.log("WARN", `Spoolman poll: ${e.message}`)), POLL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Remember usage computed from an uploaded file, keyed by its printer path. */
  rememberUsage(printerPath, usage) {
    if (!printerPath || !usage) return;
    this.usageCache.set(printerPath, usage);
    if (this.usageCache.size > 20) this.usageCache.delete(this.usageCache.keys().next().value);
  }

  async _usageFor(filename) {
    for (const [k, v] of this.usageCache) if (sameFile(k, filename)) return v;
    const encoded = String(filename).split("/").map(encodeURIComponent).join("/");
    const r = await this.opts.moonrakerFetch(`/server/files/gcodes/${encoded}`, {}, 120000);
    if (!r.ok) throw new Error(`download ${filename}: HTTP ${r.status}`);
    const usage = await parseToolUsageStream(r.body);
    this.rememberUsage(filename, usage);
    return usage;
  }

  /** Called when the Bridge starts a print. mapTable = [[slicerTool, physicalTool], ...]. */
  async beginJob(filename, mapTable = [], source = "bridge") {
    const cfg = this.config();
    if (!cfg.enabled || !cfg.url) return;
    try {
      const usage = await this._usageFor(filename);
      this.state.job = {
        filename,
        source,
        perTool: mapToPhysical(usage.perTool, mapTable),
        total: usage.total,
        mapTable,
        tools: { ...(cfg.tools || {}) }, // spools on the toolheads when the print started
        startedAt: new Date().toISOString(),
        seenPrinting: false,
      };
      this._save();
      this.opts.log("INFO", `Spoolman: tracking ${filename} — planned per toolhead (mm): ${JSON.stringify(this.state.job.perTool)}`);
      this.start();
    } catch (e) {
      this.lastError = e.message;
      this.opts.log("WARN", `Spoolman: could not compute usage for ${filename}: ${e.message}`);
    }
  }

  async poll() {
    const cfg = this.config();
    if (!cfg.enabled || !cfg.url || !this.opts.hasPrinter() || this.busy) return;
    this.busy = true;
    try {
      await this._flushPending();
      if (cfg.autoMatch !== false && Date.now() - this.lastMatchAt > MATCH_EVERY_MS) {
        await this.syncFromPrinter().catch((e) => this.opts.log("WARN", `Spoolman: matching loaded filament failed: ${e.message}`));
      }
      const r = await this.opts.moonrakerFetch("/printer/objects/query?print_stats");
      const data = await r.json();
      const ps = (data && data.result && data.result.status && data.result.status.print_stats) || {};
      const state = ps.state;
      const fname = ps.filename;
      const job = this.state.job;

      if (job && fname && !sameFile(job.filename, fname) && ACTIVE_STATES.has(state)) {
        this.opts.log("WARN", `Spoolman: printer switched to ${fname}; dropping untracked job ${job.filename}`);
        this.state.job = null;
        this._save();
      }

      if (!this.state.job && cfg.autoTrack && fname && ACTIVE_STATES.has(state)) {
        await this.beginJob(fname, [], "printer");
      }

      const cur = this.state.job;
      if (!cur || !sameFile(cur.filename, fname)) return;
      if (ACTIVE_STATES.has(state)) {
        if (!cur.seenPrinting) { cur.seenPrinting = true; this._save(); }
        return;
      }
      if (TERMINAL_STATES.has(state) && cur.seenPrinting) {
        await this._finish(cur, state, Number(ps.filament_used) || 0);
      }
    } finally {
      this.busy = false;
    }
  }

  async _hasMoonrakerSpoolman() {
    try {
      const r = await this.opts.moonrakerFetch("/server/info");
      const j = await r.json();
      const comps = (j && j.result && j.result.components) || [];
      this.moonrakerHasSpoolman = comps.includes("spoolman");
    } catch (_) {
      this.moonrakerHasSpoolman = null;
    }
    return this.moonrakerHasSpoolman === true;
  }

  async _finish(job, state, filamentUsed) {
    const cfg = this.config();
    const usage = usageToReport(job.perTool, job.total, state, filamentUsed);
    const entry = {
      filename: job.filename,
      state,
      finishedAt: new Date().toISOString(),
      usage,
      reported: {},
      skipped: [],
    };
    this.state.job = null;

    if (!cfg.force && (await this._hasMoonrakerSpoolman())) {
      entry.note = "Printer's Moonraker has its own Spoolman integration — skipped to avoid double counting";
      this.opts.log("INFO", `Spoolman: ${entry.note}`);
    } else {
      for (const [tool, mm] of Object.entries(usage)) {
        const tools = job.tools || cfg.tools || {};
        const spoolId = tools[tool];
        if (!spoolId) { entry.skipped.push(Number(tool)); continue; }
        this.state.pendingReports.push({ spoolId, mm, tool: Number(tool), filename: job.filename, tries: 0 });
        entry.reported[tool] = { spoolId, mm };
      }
      if (entry.skipped.length) this.opts.log("INFO", `Spoolman: no spool assigned to toolhead(s) ${entry.skipped.join(", ")} — usage not recorded`);
    }

    this.state.history.unshift(entry);
    this.state.history = this.state.history.slice(0, MAX_HISTORY);
    this._save();
    await this._flushPending();
  }

  async _flushPending() {
    if (!this.state.pendingReports.length) return;
    const client = this.client();
    const remaining = [];
    for (const p of this.state.pendingReports) {
      try {
        await client.useLength(p.spoolId, p.mm);
        this.opts.log("INFO", `Spoolman: recorded ${p.mm} mm on spool #${p.spoolId} (toolhead ${p.tool + 1}, ${p.filename})`);
      } catch (e) {
        p.tries++;
        this.lastError = e.message;
        if (p.tries < 20) remaining.push(p);
        else this.opts.log("ERROR", `Spoolman: giving up on ${p.mm} mm for spool #${p.spoolId}: ${e.message}`);
      }
    }
    this.state.pendingReports = remaining;
    this._save();
  }

  /**
   * Point each toolhead at the Spoolman spool matching what the printer says is
   * loaded. A toolhead is only re-matched when its loaded filament changes (or
   * when forced), so a spool picked by hand stays until the filament is swapped.
   */
  async syncFromPrinter(force = false) {
    const cfg = this.config();
    if (!cfg.url || !this.opts.hasPrinter()) return { changed: [] };
    this.lastMatchAt = Date.now();
    const r = await this.opts.moonrakerFetch("/server/files/config/snapmaker/print_task.json");
    if (!r.ok) throw new Error(`print_task.json: HTTP ${r.status}`);
    const loaded = loadedFromTask(await r.json());
    let spools = null;
    const changed = [];
    cfg.tools = { ...(cfg.tools || {}) };
    for (let i = 0; i < loaded.length; i++) {
      const sig = loadedSignature(loaded[i]);
      const prev = this.state.loaded[i];
      this.state.loaded[i] = sig;
      const firstLook = prev === undefined;
      const swapped = !firstLook && prev !== sig;
      // Decide whether this toolhead needs (re)matching
      let rematch;
      if (force) rematch = true;
      else if (firstLook) rematch = loaded[i].loaded && !cfg.tools[i]; // keep existing picks the first time
      else rematch = swapped;
      if (!rematch) continue;

      if (!loaded[i].loaded) {
        // Toolhead emptied: drop the spool only if we put it there
        if (cfg.tools[i] && this.state.autoAssigned[i]) { delete cfg.tools[i]; changed.push({ tool: i, spool: null }); }
        delete this.state.autoAssigned[i];
        continue;
      }
      if (!spools) spools = await this.client().listSpools();
      const m = matchSpool(loaded[i], spools);
      if (m) {
        if (cfg.tools[i] !== m.spool.id) changed.push({ tool: i, spool: m.spool.id });
        cfg.tools[i] = m.spool.id;
        this.state.autoAssigned[i] = { spool: m.spool.id, at: new Date().toISOString() };
      } else {
        // Different filament and nothing in Spoolman matches: stop charging the old spool
        if (cfg.tools[i] && (swapped || force)) { delete cfg.tools[i]; changed.push({ tool: i, spool: null }); }
        this.state.autoAssigned[i] = { spool: null, at: new Date().toISOString(), unmatched: true };
      }
    }
    if (changed.length) {
      this.opts.saveConfig();
      this.opts.log("INFO", `Spoolman: toolhead spools updated from printer: ${changed.map((c) => `T${c.tool + 1}→${c.spool ? `#${c.spool}` : "none"}`).join(", ")}`);
    }
    this._save();
    return { changed, loaded };
  }

  /**
   * Spoolman temperature profile of the spool on each toolhead.
   * Uses the filament's settings_extruder_temp / settings_bed_temp.
   * @param {number[]} [tools] physical toolhead indexes (default: all assigned)
   * @returns {Promise<Object<number, {spoolId, name, material, color, nozzle, bed}>>}
   */
  async toolTemps(tools) {
    const cfg = this.config();
    if (!cfg.enabled || !cfg.url) return {};
    const assigned = cfg.tools || {};
    const wanted = (tools && tools.length ? tools : Object.keys(assigned).map(Number)).filter((t) => assigned[t]);
    if (!wanted.length) return {};
    const now = Date.now();
    if (!this._spoolCache || now - this._spoolCache.at > 30000) {
      this._spoolCache = { at: now, spools: (await this.client().listSpools()) || [] };
    }
    const byId = new Map(this._spoolCache.spools.map((s) => [s.id, s]));
    const out = {};
    for (const t of wanted) {
      let s = byId.get(assigned[t]);
      if (!s) {
        try { s = await this.client().getSpool(assigned[t]); } catch (_) { s = null; }
      }
      if (!s) continue;
      const f = s.filament || {};
      const sum = summarizeSpool(s);
      out[t] = {
        spoolId: s.id,
        name: sum.name,
        material: f.material || "",
        color: sum.color,
        nozzle: Number(f.settings_extruder_temp) > 0 ? Number(f.settings_extruder_temp) : null,
        bed: Number(f.settings_bed_temp) > 0 ? Number(f.settings_bed_temp) : null,
      };
    }
    return out;
  }

  status() {
    const cfg = this.config();
    return {
      config: { enabled: !!cfg.enabled, url: cfg.url || "", tools: cfg.tools || {}, autoTrack: cfg.autoTrack !== false, autoMatch: cfg.autoMatch !== false, force: !!cfg.force },
      autoAssigned: this.state.autoAssigned,
      job: this.state.job,
      history: this.state.history,
      pending: this.state.pendingReports.length,
      lastError: this.lastError,
      moonrakerHasSpoolman: this.moonrakerHasSpoolman,
    };
  }
}

module.exports = {
  ToolUsageParser,
  parseToolUsage,
  parseToolUsageStream,
  mapToPhysical,
  usageToReport,
  sameFile,
  SpoolmanClient,
  SpoolmanTracker,
  summarizeSpool,
  matchSpool,
  colorDistance,
  loadedFromTask,
};
