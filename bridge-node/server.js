const express = require("express");
const http = require("http");
const https = require("https");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawn } = require("child_process");
const { pipeline } = require("stream");
const { WebSocketServer, WebSocket } = require("ws");
const fetch = require("node-fetch");
const compression = require("compression");
const { showPrintDialog, cancelActiveDialog } = require("./dialog");
const { isLocalRequest } = require("./netUtils");
const { requestGuard, wsVerifyClient, isSafeGcodeFilename, parseExtruderMapTable, isSafeJsonpCallback, isValidPrinterHost, normalizeUpstreamUrl, escapeHtml } = require("./security");
const spoolman = require("./spoolman");
const plate = require("./plate");
const filamentTemps = require("./filament_temps");
const filamentSync = require("./filament_sync");
const gcodeConvert = require("./gcode_convert");
const { UploadStatus, progressStream } = require("./upload_status");
const { Updater } = require("./updater");

const BRIDGE_VERSION = "5.54.0";
// BRIDGE_PORT env override (e.g. running a second local Bridge for testing)
const DEFAULT_PORT = parseInt(process.env.BRIDGE_PORT, 10) || 13628;
const MOONRAKER_TIMEOUT = 10000;

// ── Keep-alive connection pool (v5.47.0) ──
// Without this, every proxied request opens a fresh TCP+TLS connection. Over
// Tailscale (cross-WAN, 30-100ms RTT) each handshake costs 100-400ms, and the
// BambuStudio device panel fires dozens of requests per refresh — the main
// source of "laggy" cascade remote printing. Reusing connections removes the
// handshake from every request after the first.
const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8 });
const keepAliveAgentHttps = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8 });
function agentFor(url) {
  return String(url).startsWith("https") ? keepAliveAgentHttps : keepAliveAgent;
}

// Cross-platform config directory (Windows: %APPDATA%, Linux: XDG_CONFIG_HOME).
// BRIDGE_CONFIG_DIR env override allows a second instance (cascade testing,
// pairs with BRIDGE_PORT) to keep its own bridge_config.json + bridge.log.
const APPDATA_DIR = process.env.BRIDGE_CONFIG_DIR || path.join(
  process.platform === "win32"
    ? (process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")),
  "BambuStudio-Bridge"
);
fs.mkdirSync(APPDATA_DIR, { recursive: true });

const CONFIG_FILE = path.join(APPDATA_DIR, "bridge_config.json");
const LOG_FILE = path.join(APPDATA_DIR, "bridge.log");

const BRIDGE_DIR = path.resolve(__dirname);
const PROJECT_DIR = path.resolve(__dirname, "..");
const WEB_DIR = fs.existsSync(path.join(__dirname, "web", "webui.html"))
  ? path.join(__dirname, "web")
  : path.join(PROJECT_DIR, "bridge", "web");

// allowedHosts: extra Host names the Bridge may be addressed by (IPs, localhost,
// *.ts.net, *.local, *.lan and this machine's hostname are always allowed);
// ["*"] turns the Host/cross-site guard off. spoolman: see spoolman.js.
let printerConfig = { host: "", port: 80, apikey: "", mode: "webui", bind: "127.0.0.1", upstream: "", allowedHosts: [], spoolman: {} };
let pendingPrintFile = "";
let camMonitorActive = false;
let camMonitorLastCall = 0;
const CAM_MONITOR_INTERVAL = 30000;
const bridgeWsClients = new Set();

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      // Strip UTF-8 BOM: Windows PowerShell 5.1 / Notepad "UTF-8" saves add it
      // and JSON.parse chokes on the leading \uFEFF (traps.md #152)
      const raw = fs.readFileSync(CONFIG_FILE, "utf-8").replace(/^\uFEFF/, "");
      const data = JSON.parse(raw);
      delete data.aiConfig; // left over from the removed AI Lab (held an API key); dropped on next save
      printerConfig = { ...printerConfig, ...data };
    } catch (e) {
      log("ERROR", `Failed to load config: ${e.message}`);
    }
  }
}

function saveConfig() {
  // Holds the Moonraker API key: owner-only on Linux (no effect on Windows,
  // where %APPDATA% is already per-user)
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(printerConfig, null, 2), { encoding: "utf-8", mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
}

// ── Upstream target (v5.46.0 cascade mode) ──
// printerConfig.upstream, when set, is the base URL of another Bridge
// (e.g. "https://home-pc.tailxxxx.ts.net") that this Bridge treats exactly
// like a local Moonraker: all HTTP + WS traffic goes there instead. Empty
// string = direct printer connection (host/port), the default.

function getBaseUrl() {
  if (printerConfig.upstream) {
    return printerConfig.upstream.replace(/\/+$/, ""); // tolerate trailing slash
  }
  if (!hasUpstreamTarget()) return "";
  return `http://${printerConfig.host}:${printerConfig.port}`;
}

function getWsUrl() {
  const base = getBaseUrl();
  if (!base) return "";
  return `${base.replace(/^http/, "ws")}/websocket`; // http→ws, https→wss
}

function hasUpstreamTarget() {
  return !!(printerConfig.upstream || printerConfig.host);
}

// ── Tailscale detection (v5.44.0) ──
// Two layers: `tailscale status --json` (authoritative: MagicDNS name + online
// state) with a fallback to interface scanning for the 100.64.0.0/10 CGNAT
// range (covers machines where the CLI is not on PATH).

function detectTailscaleIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        const parts = iface.address.split(".").map(Number);
        if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
          return iface.address;
        }
      }
    }
  }
  return null;
}

function findTailscaleBinary() {
  if (process.platform === "win32") {
    const candidates = [
      "tailscale.exe",
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch (_) {}
    }
    return null;
  }
  return "tailscale";
}

/**
 * Run `tailscale status --json` and extract the self node info.
 * Returns { ip, dns_name, online } or null when the CLI is unavailable.
 */
function queryTailscaleSelf() {
  const bin = findTailscaleBinary();
  if (!bin) return null;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ["status", "--json"], { windowsHide: true });
    } catch (_) {
      resolve(null);
      return;
    }
    let out = "";
    let timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve(null);
    }, 3000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null); // binary not found / not executable
    });
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) { resolve(null); return; }
      try {
        const j = JSON.parse(out);
        const self = j.Self || {};
        let ip = null;
        for (const a of self.TailscaleIPs || []) {
          if (a && !a.includes(":")) { ip = a; break; }
        }
        resolve({
          ip,
          dns_name: (self.DNSName || "").replace(/\.+$/, "") || null,
          online: self.Online === true,
        });
      } catch (_) {
        resolve(null);
      }
    });
  });
}

// 10s cache — tailscale_status.js is polled by the WebUI; spawning the CLI on
// every JSONP request would be wasteful.
let tailscaleInfoCache = { data: null, ts: 0 };
const TAILSCALE_CACHE_MS = 10000;

async function getTailscaleInfo() {
  const now = Date.now();
  if (tailscaleInfoCache.data && now - tailscaleInfoCache.ts < TAILSCALE_CACHE_MS) {
    return tailscaleInfoCache.data;
  }
  let info = null;
  try {
    info = await queryTailscaleSelf();
  } catch (_) {}
  if (info) {
    if (!info.ip) info.ip = detectTailscaleIP();
  } else {
    // CLI unavailable → fall back to interface scan
    const ip = detectTailscaleIP();
    if (ip) info = { ip, dns_name: null, online: true };
  }
  if (info && !info.ip) info = null; // DNS name without an IP is not usable
  tailscaleInfoCache = { data: info, ts: now };
  return info;
}

// Every request is logged, so bridge.log grows without bound on a machine that
// stays up for weeks. Rotate at 10 MB, keeping one previous file (bridge.log.1).
const LOG_MAX_BYTES = 10 * 1024 * 1024;
let logBytes = 0;
function openLogStream() {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      try { fs.rmSync(`${LOG_FILE}.1`, { force: true }); } catch (_) {}
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
    logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
  } catch (_) {
    logBytes = 0; // rename failed (file locked on Windows) — retry after another 10 MB
  }
  return fs.createWriteStream(LOG_FILE, { flags: "a", encoding: "utf-8" });
}
let logStream = openLogStream();
let logRotating = false;
const logPending = [];
const debugLog = [];
const DEBUG_LOG_MAX = 2000;

function log(level, msg) {
  const ts = new Date().toISOString().replace("T", " ").replace("Z", "");
  const line = `${ts} [${level}] bridge: ${msg}`;
  if (logRotating) {
    logPending.push(line);
  } else {
    logStream.write(line + "\n");
    logBytes += Buffer.byteLength(line) + 1;
    if (logBytes > LOG_MAX_BYTES) {
      // Close first, then rename — Windows cannot rename a file that is open.
      logRotating = true;
      logStream.end(() => {
        logStream = openLogStream();
        logRotating = false;
        for (const l of logPending.splice(0)) logStream.write(l + "\n");
      });
    }
  }
  debugLog.push(line);
  if (debugLog.length > DEBUG_LOG_MAX) debugLog.splice(0, debugLog.length - DEBUG_LOG_MAX);
  if (level === "ERROR") console.error(line);
  else if (level === "WARN") console.warn(line);
  else console.log(line);
}

process.on("exit", () => {
  try { logStream.end(); } catch (_) {}
});

// Prevent bridge crash from unhandled errors — log and keep running
process.on("uncaughtException", (err) => {
  log("ERROR", `Uncaught exception (bridge staying alive): ${err.message}\n${err.stack}`);
});
process.on("unhandledRejection", (reason) => {
  log("ERROR", `Unhandled rejection (bridge staying alive): ${reason}`);
});

function moonrakerHeaders() {
  const h = {};
  if (printerConfig.apikey) h["X-API-Key"] = printerConfig.apikey;
  return h;
}

/**
 * fetch wrapper with AbortController-based timeout.
 * Replaces node-fetch v2's non-standard `timeout` option with the standard
 * Web API (AbortController + signal), which is compatible with node-fetch v2,
 * node-fetch v3, and Node.js built-in fetch. (traps.md #139)
 */
function fetchWithTimeout(url, options = {}, timeoutMs = MOONRAKER_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { agent: agentFor(url), ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function moonrakerFetch(urlPath, options = {}) {
  const baseUrl = getBaseUrl();
  if (!baseUrl) throw new Error("No printer configured");
  const url = `${baseUrl}${urlPath}`;
  const headers = { ...moonrakerHeaders(), ...(options.headers || {}) };
  const resp = await fetchWithTimeout(url, { ...options, headers });
  return resp;
}

// ── Spoolman filament tracking (see spoolman.js) ──
const spoolTracker = new spoolman.SpoolmanTracker({
  getConfig: () => {
    if (!printerConfig.spoolman || typeof printerConfig.spoolman !== "object") printerConfig.spoolman = {};
    return printerConfig.spoolman;
  },
  saveConfig: () => saveConfig(),
  stateFile: path.join(APPDATA_DIR, "spoolman_state.json"),
  moonrakerFetch: (urlPath, options = {}, timeoutMs) => {
    const baseUrl = getBaseUrl();
    if (!baseUrl) return Promise.reject(new Error("No printer configured"));
    const headers = { ...moonrakerHeaders(), ...(options.headers || {}) };
    return fetchWithTimeout(`${baseUrl}${urlPath}`, { ...options, headers }, timeoutMs || MOONRAKER_TIMEOUT);
  },
  hasPrinter: () => hasUpstreamTarget(),
  log: (level, msg) => log(level, msg),
});

function notifyWebui(event, data = {}) {
  const msg = JSON.stringify({
    jsonrpc: "2.0",
    method: "notify_bridge_event",
    params: [event, data],
  });
  for (const ws of bridgeWsClients) {
    try {
      if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    } catch (_) {}
  }
}

// Upload progress for the WebUI "Sending to printer…" dialog (upload_status.js)
const uploadStatus = new UploadStatus({ notify: (state) => notifyWebui("upload_progress", state) });
// Progress of the Confirm Print "Start Print" request (shown in the WebUI dialog instead of "Calibrating...")
const PRINT_START_STAGES = ["plate", "mapping", "options", "starting"]; // "plate" = any G-code rewrite (build plate and/or Spoolman temperatures)
const printStartStatus = new UploadStatus({ notify: (state) => notifyWebui("print_start_progress", state), activeStages: PRINT_START_STAGES });

async function sendGcode(script, timeoutMs = 30000) {
  return callMoonrakerJsonRpc("printer.gcode.script", { script }, timeoutMs);
}

const PRINT_OPTION_KEYS = ["auto_bed_leveling", "flow_calibrate", "time_lapse_camera"];
const truthy = (v) => v === true || ["true", "1", "yes"].includes(String(v).toLowerCase());

/**
 * SDCARD_PRINT_FILE_WITH_PARAMETERS command for the native-dialog / POST paths.
 * Only known option keys are accepted and the filename is validated, so request
 * data can never inject extra G-code.
 */
function buildSdcardPrintScript(filename, options = {}) {
  if (!isSafeGcodeFilename(filename)) throw new Error(`unsafe filename: ${JSON.stringify(filename)}`);
  let script = `SDCARD_PRINT_FILE_WITH_PARAMETERS FILENAME="${filename}"`;
  for (const k of PRINT_OPTION_KEYS) {
    if (options[k] !== undefined) script += ` ${k.toUpperCase()}=${truthy(options[k]) ? "1" : "0"}`;
  }
  return script;
}

/** Klipper errors arrive as '{"coded": "...", "msg": "..."}' strings; show the msg. */
function klipperMsg(e) {
  const raw = (e && e.message) || String(e);
  const m = /"msg"\s*:\s*"([^"]*)"/.exec(raw);
  return m ? m[1] : raw;
}

/**
 * Read the map back from print_task_config (get_status exposes
 * extruder_map_table) and check every pair took. Returns null when the
 * firmware doesn't expose it, so older firmware still prints.
 */
async function verifyExtruderMap(mapTable) {
  const r = await moonrakerFetch("/printer/objects/query?print_task_config");
  if (!r.ok) return null;
  const j = await r.json();
  const ptc = j && j.result && j.result.status && j.result.status.print_task_config;
  const table = ptc && Array.isArray(ptc.extruder_map_table) ? ptc.extruder_map_table : null;
  if (!table) return null;
  const wrong = mapTable.filter(([c, m]) => table[c] !== m);
  return { table, wrong };
}

/**
 * Temperature overrides from Spoolman for the filaments this print uses,
 * keyed by slicer tool, based on the spool assigned to the mapped toolhead.
 */
async function spoolmanTempOverrides(text, mapTable) {
  const fplan = filamentTemps.filamentPlan(text);
  const phys = new Map(mapTable.map(([c, m]) => [c, m]));
  const physOf = (t) => (phys.has(t) ? phys.get(t) : t);
  const temps = await spoolTracker.toolTemps(fplan.used.map((u) => physOf(u.tool)));
  const nozzle = {};
  for (const u of fplan.used) {
    const st = temps[physOf(u.tool)];
    if (st && st.nozzle) nozzle[u.tool] = { nozzle: st.nozzle, spoolId: st.spoolId };
  }
  const bedSpool = temps[physOf(fplan.initialTool)];
  return { fplan, nozzle, bed: bedSpool && bedSpool.bed ? { tool: fplan.initialTool, temp: bedSpool.bed, spoolId: bedSpool.spoolId } : null };
}

/**
 * Start a print the way the WebUI confirm flow does: re-target the build plate
 * and apply Spoolman temperatures (one G-code rewrite), apply BambuStudio's
 * filament→toolhead map and check it took, set print preferences, then
 * printer.print.start.
 * `query` carries auto_bed_leveling / flow_calibrate / time_lapse_camera
 * ("1" = on), extruder_map_table (JSON [[slicerTool, physicalTool], ...]),
 * plate_type and spoolman_temps ("1" = use the mapped spools' temperatures).
 */
async function startPrintWithOptions(filename, query, label) {
  // filename goes to Moonraker as a JSON-RPC param (not G-code text), so it needs no escaping.
  if (typeof filename !== "string" || !filename) throw new Error("filename required");
  const bedLevel = query.auto_bed_leveling === "1" ? 1 : 0;
  const flowCal = query.flow_calibrate === "1" ? 1 : 0;
  const timelapse = query.time_lapse_camera === "1" ? 1 : 0;
  const useSpoolTemps = query.spoolman_temps === "1" && spoolTracker.config().enabled;
  let mapTable = [];
  try {
    mapTable = parseExtruderMapTable(query.extruder_map_table);
  } catch (e) {
    log("WARN", `extruder_map_table ignored: ${e.message}`);
  }
  log("INFO", `${label}: filename=${filename} bed_level=${bedLevel} flow_cal=${flowCal} timelapse=${timelapse} map_table=${JSON.stringify(mapTable)} plate=${query.plate_type || "-"} spoolman_temps=${useSpoolTemps ? 1 : 0}`);

  // Report each step to the WebUI (print_start_progress) so the dialog can show what's happening
  const rewrite = !!query.plate_type || useSpoolTemps;
  const steps = [];
  if (rewrite) steps.push("plate");
  if (mapTable.length > 0) steps.push("mapping");
  steps.push("options", "starting");
  const prog = printStartStatus.start({ stage: steps[0], step: 1, steps: steps.length, filename, frac: 0 });
  const go = (stage, extra = {}) =>
    prog.update({ stage, step: steps.indexOf(stage) + 1, steps: steps.length, frac: 0, detail: "", received: 0, total: 0, ...extra });

  try {
    if (rewrite) {
      go("plate", { detail: "check" });
      await rewritePrintGcode(filename, { plateId: query.plate_type ? String(query.plate_type) : "", mapTable, useSpoolTemps }, (phase, done, total) => {
        // read = first 30% of the step, upload = the rest
        const f = total > 0 ? done / total : 0;
        const frac = phase === "read" ? 0.3 * f : phase === "upload" ? 0.3 + 0.7 * f : 0.3;
        prog.update({ detail: phase, frac, received: done || 0, total: total || 0 });
      });
    }
    // Each sendGcode opens its own Moonraker WebSocket, so a round-trip per command
    // adds up (worst over Tailscale). Klipper runs a multi-line script in order and
    // stops at the first failing line, so the whole mapping goes in one script.
    if (mapTable.length > 0) {
      const usedExtruders = [...new Set(mapTable.map(([, m]) => m))].sort((a, b) => a - b);
      const lines = mapTable.map(([configExt, mapExt]) => `SET_PRINT_EXTRUDER_MAP CONFIG_EXTRUDER=${configExt} MAP_EXTRUDER=${mapExt}`);
      lines.push(`SET_PRINT_USED_EXTRUDERS EXTRUDERS=${usedExtruders.join(",")}`);
      go("mapping", {
        detail: `map:${mapTable.map(([c, m]) => `${c + 1}>${m + 1}`).join(",")};used:${usedExtruders.map((e) => e + 1).join(",")}`,
      });
      try {
        await sendGcode(lines.join("\n"));
      } catch (e) {
        throw new Error(`The printer rejected the filament mapping: ${klipperMsg(e)}`);
      }
      const check = await verifyExtruderMap(mapTable).catch((e) => {
        log("WARN", `Couldn't read the extruder map back: ${e.message}`);
        return null;
      });
      if (check && check.wrong.length) {
        const bad = check.wrong.map(([c, m]) => `filament ${c + 1} → toolhead ${m + 1} (printer has toolhead ${check.table[c] + 1})`).join(", ");
        throw new Error(`Filament mapping didn't take on the printer: ${bad}`);
      }
      log("INFO", check ? `Extruder map verified: ${JSON.stringify(check.table.slice(0, Math.max(4, ...mapTable.map(([c]) => c + 1))))}` : "Extruder map not readable from printer — skipped verification");
    }
    go("options", { detail: `${bedLevel}${flowCal}${timelapse}` });
    await sendGcode(`SET_PRINT_PREFERENCES BED_LEVEL=${bedLevel} FLOW_CALIBRATE=${flowCal} TIME_LAPSE_CAMERA=${timelapse}`);
    go("starting");
    let result;
    try {
      result = await callMoonrakerJsonRpc("printer.print.start", { filename }, 60000);
    } catch (e) {
      if (e.code !== "RPC_TIMEOUT") throw new Error(klipperMsg(e));
      // Slow pre-start checks: the print may well be running; trust print_stats
      const r = await moonrakerFetch("/printer/objects/query?print_stats");
      const st = r.ok ? ((await r.json()).result || {}).status : null;
      const state = st && st.print_stats && st.print_stats.state;
      if (state !== "printing") throw e;
      result = "ok";
    }
    log("INFO", `printer.print.start result: ${JSON.stringify(result)}`);
    prog.finish("done", { step: steps.length, frac: 1 });
    spoolTracker.beginJob(filename, mapTable, "bridge"); // async; never blocks the print
    return result;
  } catch (e) {
    prog.finish("failed", { error: e.message });
    throw e;
  }
}

// ── G-code files on the printer: small cache + re-upload (plate re-targeting) ──
// The last uploads are kept in memory so changing the build plate at confirm
// time doesn't need to download the file back from the printer.
const gcodeCache = new Map(); // printer path -> Buffer
function cacheGcode(printerPath, buf) {
  if (!printerPath || !buf || buf.length > 300 * 1024 * 1024) return;
  gcodeCache.delete(printerPath);
  gcodeCache.set(printerPath, buf);
  while (gcodeCache.size > 2) gcodeCache.delete(gcodeCache.keys().next().value);
}

async function getPrinterGcode(printerPath, onProgress) {
  if (gcodeCache.has(printerPath)) return gcodeCache.get(printerPath);
  const encoded = String(printerPath).split("/").map(encodeURIComponent).join("/");
  const r = await moonrakerFetch(`/server/files/gcodes/${encoded}`);
  if (!r.ok) throw new Error(`Couldn't read ${printerPath} from the printer (HTTP ${r.status})`);
  let buf;
  if (onProgress && r.body && typeof r.body.on === "function") {
    const total = parseInt(r.headers.get("content-length"), 10) || 0;
    const chunks = [];
    let got = 0;
    for await (const c of r.body) {
      chunks.push(c);
      got += c.length;
      onProgress(got, total);
    }
    buf = Buffer.concat(chunks);
  } else {
    buf = Buffer.from(await r.arrayBuffer());
  }
  cacheGcode(printerPath, buf);
  return buf;
}

async function uploadGcodeToPrinter(printerPath, buf, onProgress) {
  const FD = require("form-data");
  const form = new FD();
  const dir = printerPath.includes("/") ? printerPath.slice(0, printerPath.lastIndexOf("/")) : "";
  if (dir) form.append("path", dir);
  const name = printerPath.slice(printerPath.lastIndexOf("/") + 1);
  if (onProgress) form.append("file", progressStream(buf, onProgress), { filename: name, knownLength: buf.length });
  else form.append("file", buf, { filename: name });
  const url = `${getBaseUrl()}/server/files/upload`;
  const r = await fetch(url, { method: "POST", headers: { ...moonrakerHeaders(), ...form.getHeaders() }, body: form, agent: agentFor(url) });
  if (r.status !== 200 && r.status !== 201) throw new Error(`Re-upload failed: HTTP ${r.status}`);
  cacheGcode(printerPath, buf);
}

/**
 * Rewrite a G-code file on the printer before it starts: build plate (plate.js)
 * and/or the Spoolman temperatures of the spools it's mapped to
 * (filament_temps.js). One download, one upload.
 */
async function rewritePrintGcode(printerPath, { plateId = "", mapTable = [], useSpoolTemps = false } = {}, onProgress) {
  const report = (phase) => (onProgress ? (done, total) => onProgress(phase, done, total) : undefined);
  const buf = await getPrinterGcode(printerPath, report("read"));
  if (onProgress) onProgress("apply", 0, 0);
  let text = buf.toString("utf-8");
  const original = text;
  if (plateId) {
    const result = plate.applyPlate(text, plateId);
    if (result.changed) {
      text = result.content;
      log("INFO", `Build plate: ${printerPath} re-targeted ${result.from} -> ${result.to}`);
    }
    if (printerConfig.plateType !== plateId) {
      printerConfig.plateType = plateId;
      saveConfig();
    }
  }
  if (useSpoolTemps) {
    let o;
    try {
      o = await spoolmanTempOverrides(text, mapTable);
    } catch (e) {
      throw new Error(`Couldn't read temperatures from Spoolman: ${e.message}`);
    }
    const nz = filamentTemps.applyNozzleTemps(text, o.nozzle);
    text = nz.content;
    for (const a of nz.applied) {
      log("INFO", `Spoolman temps: filament ${a.tool + 1} nozzle ${a.from}°C → ${a.to}°C (first layer ${a.firstFrom} → ${a.firstTo}) from spool #${o.nozzle[a.tool].spoolId}`);
    }
    if (o.bed) {
      const bd = filamentTemps.applyBedTemp(text, o.bed.tool, o.bed.temp);
      if (bd.changed) {
        text = bd.content;
        log("INFO", `Spoolman temps: bed ${bd.from}°C → ${bd.to}°C (first layer ${bd.firstFrom} → ${bd.firstTo}) from spool #${o.bed.spoolId}`);
      }
    }
  }
  if (text !== original) await uploadGcodeToPrinter(printerPath, Buffer.from(text, "utf-8"), report("upload"));
}

/**
 * Re-target a G-code file on the printer to another build plate (see plate.js),
 * then remember the choice as the default for next time.
 */
async function retargetPlate(printerPath, plateId, onProgress) {
  if (!plateId) return;
  // onProgress(phase, done, total): phase "read" (download), "apply", "upload"
  const report = (phase) => (onProgress ? (done, total) => onProgress(phase, done, total) : undefined);
  const buf = await getPrinterGcode(printerPath, report("read"));
  if (onProgress) onProgress("apply", 0, 0);
  const result = plate.applyPlate(buf.toString("utf-8"), plateId);
  if (result.changed) {
    await uploadGcodeToPrinter(printerPath, Buffer.from(result.content, "utf-8"), report("upload"));
    log("INFO", `Build plate: ${printerPath} re-targeted ${result.from} -> ${result.to}`);
  }
  if (printerConfig.plateType !== plateId) {
    printerConfig.plateType = plateId;
    saveConfig();
  }
}

let rpcSeq = 0;

/**
 * One JSON-RPC call to Moonraker over a fresh WebSocket.
 * Moonraker pushes notifications (status updates, gcode responses, proc stats)
 * on every connection, so only the message carrying our request id is the
 * reply. Resolving on the first message (pre-v5.53) meant errors from
 * SET_PRINT_EXTRUDER_MAP etc. were never seen (traps.md #168).
 */
async function callMoonrakerJsonRpc(method, params = {}, timeoutMs = 10000) {
  const baseUrl = getBaseUrl();
  if (!baseUrl) throw new Error("No printer configured");

  return new Promise((resolve, reject) => {
    const wsUrl = getWsUrl();
    const id = `bridge-${process.pid}-${Date.now()}-${++rpcSeq}`;
    let settled = false;
    const moonrakerWs = new WebSocket(wsUrl);
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { moonrakerWs.close(); } catch (_) {}
      fn(v);
    };
    const timeout = setTimeout(() => {
      const e = new Error(`Moonraker didn't answer ${method} within ${Math.round(timeoutMs / 1000)}s`);
      e.code = "RPC_TIMEOUT";
      done(reject, e);
    }, timeoutMs);

    moonrakerWs.on("open", () => {
      moonrakerWs.send(JSON.stringify({ jsonrpc: "2.0", method, params, id }));
    });

    moonrakerWs.on("message", (data) => {
      let resp;
      try { resp = JSON.parse(data.toString()); } catch (_) { return; }
      if (!resp || resp.id !== id) return; // notification or someone else's reply
      if (resp.error) {
        const e = new Error(resp.error.message || "JSON-RPC error");
        e.rpcError = resp.error;
        done(reject, e);
      } else {
        done(resolve, resp.result);
      }
    });

    moonrakerWs.on("error", (err) => done(reject, err));
    moonrakerWs.on("close", () => done(reject, new Error("WebSocket closed before response")));
  });
}

const app = express();

app.set("etag", false);
// Block cross-site browser requests and DNS-rebinding Host names (security.js).
// Runs before body parsing and every route: state-changing endpoints are plain
// GETs (JSONP), so method-based CSRF protection would not cover them.
app.use(requestGuard(() => printerConfig.allowedHosts, log));
// JSONP callback names are echoed into JavaScript; only plain identifiers.
app.use((req, res, next) => {
  if (req.query.cb !== undefined && !isSafeJsonpCallback(req.query.cb)) {
    return res.status(400).type("text/plain").send("Bad callback name");
  }
  next();
});

/**
 * Settings changes and actions on this computer (open a browser or folder,
 * restart, remote-access mode) only from this computer. With remote access on,
 * other devices on the tailnet/LAN reach every endpoint without a password;
 * printing and the Device tab keep working for them, these don't. Sends the
 * JSONP error and returns false when the request is remote.
 */
function requireLocal(req, res, what) {
  if (isLocalRequest(req)) return true;
  log("WARN", `Refused ${what} from ${req.socket.remoteAddress}${req.headers["x-forwarded-for"] ? ` (via proxy for ${req.headers["x-forwarded-for"]})` : ""}`);
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({ ok: false, error: `${what} only works on the computer the Bridge runs on` })});`);
  return false;
}
// v5.47.0: gzip responses ≥1KB for clients that send accept-encoding (the
// upstream Bridge's node-fetch always does). Cuts cross-Tailscale transfer
// of file listings / G-code text by ~70-80%. Already-compressed payloads
// (JPEG snapshots, zips) are skipped by the content-type filter. JSONP
// requests (cb= param, loaded via <script> tag) are excluded — some legacy
// WebViews don't gunzip script responses.
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (req.query && req.query.cb !== undefined) return false;
    return compression.filter(req, res);
  },
}));
app.use(express.raw({ type: ["application/octet-stream", "application/x-gcode"], limit: "500mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.text({ type: "text/plain" }));

app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  log("INFO", `>>> ${req.method} ${req.path} from ${req.ip}`);
  next();
});

// JSONP callback sanitization — prevent cb parameter injection (XSS via <script> tag)
// Only allow valid JS identifier characters; reject everything else with default "callback"
app.use((req, res, next) => {
  if (req.query && req.query.cb && !/^[A-Za-z_$][\w$]*$/.test(req.query.cb)) {
    req.query.cb = "callback";
  }
  next();
});

const fluiddDir = path.join(WEB_DIR, "dist");

app.get("/fluidd/config.json", (req, res) => {
  const configPath = path.join(fluiddDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    log("DEBUG", `Fluidd config.json served, endpoints=${JSON.stringify(config.endpoints)}`);
    res.json(config);
  } catch (e) {
    log("ERROR", `Failed to serve Fluidd config: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

if (fs.existsSync(fluiddDir)) {
  app.get("/fluidd/sw.js", (req, res) => {
    res.type("application/javascript");
    res.send("self.addEventListener('install',()=>{self.skipWaiting();});self.addEventListener('activate',()=>{self.registration.unregister();});");
    log("INFO", "Fluidd Service Worker blocked (auto-unregister)");
  });
  app.get("/fluidd/manifest.webmanifest", (req, res) => {
    res.status(404).send("Disabled");
    log("INFO", "Fluidd PWA manifest blocked");
  });
  app.use("/fluidd", express.static(fluiddDir, { dotfiles: 'allow' }));
}

app.get("/fluidd/{*path}", (req, res) => {
  const indexPath = path.join(fluiddDir, "index.html");
  if (fs.existsSync(indexPath)) {
    log("DEBUG", `Fluidd SPA fallback: /fluidd/${wcPath(req)}`);
    return res.sendFile(indexPath, { dotfiles: 'allow' });
  }
  return res.status(404).send("Fluidd not found");
});

app.get(["/", "/webui.html"], (req, res) => {
  const { host, port, apikey, upstream } = req.query;

  // Always reload the saved config first so this page reflects the current state
  loadConfig();

  // Apply query-param updates (upstream: cascade to another Bridge; host: direct
  // printer) — from this computer only, and only well-formed values (the
  // address is shown on pages and used in URLs).
  const local = isLocalRequest(req);
  if (local && upstream !== undefined && normalizeUpstreamUrl(upstream)) {
    printerConfig.upstream = normalizeUpstreamUrl(upstream);
    saveConfig();
  } else if (local && host && isValidPrinterHost(String(host))) {
    printerConfig.host = host;
    printerConfig.port = parseInt(port) || 80;
    printerConfig.apikey = apikey || "";
    printerConfig.upstream = "";
    saveConfig();
  }

  if (!hasUpstreamTarget()) {
    return res.type("html").send(renderSetupPage());
  }

  const webuiPath = path.join(WEB_DIR, "webui.html");
  if (fs.existsSync(webuiPath)) return res.sendFile(webuiPath, { dotfiles: 'allow' });
  return res.type("html").send(renderFallbackPage());
});

app.get("/snapmaker.png", (req, res) => {
  const imgPath = path.join(WEB_DIR, "snapmaker.png");
  if (fs.existsSync(imgPath)) return res.sendFile(imgPath, { dotfiles: 'allow' });
  res.status(404).send("Not found");
});

// WebUI panel assets
for (const asset of ["gcvt.js", "gcvt.css", "device_extras.js"]) {
  app.get(`/${asset}`, (req, res) => {
    const p = path.join(WEB_DIR, asset);
    if (fs.existsSync(p)) return res.sendFile(p, { dotfiles: "allow" });
    res.status(404).end();
  });
}

app.get("/api/bridge/config", (req, res) => {
  res.json({
    version: BRIDGE_VERSION,
    printer_host: printerConfig.host,
    printer_port: printerConfig.port,
    has_apikey: !!printerConfig.apikey,
    bind: printerConfig.bind || "127.0.0.1",
    upstream: printerConfig.upstream || "",
  });
});

app.get("/api/bridge/config.js", (req, res) => {
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({
    version: BRIDGE_VERSION,
    printer_host: printerConfig.host,
    printer_port: printerConfig.port,
    has_apikey: !!printerConfig.apikey,
    bind: printerConfig.bind || "127.0.0.1",
    upstream: printerConfig.upstream || "",
  })});`);
});

// Toggle remote access by changing the listen bind (v5.44.0).
// bind: "127.0.0.1" (local only) | "tailnet" (Tailscale interface only,
// recommended) | "0.0.0.0" (all interfaces). Requires a bridge restart.
// Legacy `enabled` param is still accepted: 1 → tailnet, 0 → 127.0.0.1.
app.get("/api/bridge/set_remote_access.js", (req, res) => {
  if (!requireLocal(req, res, "Changing remote access")) return;
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  try {
    let bind = req.query.bind;
    if (!bind && req.query.enabled !== undefined) {
      bind = (req.query.enabled === "1" || req.query.enabled === "true") ? "tailnet" : "127.0.0.1";
    }
    if (!["127.0.0.1", "tailnet", "0.0.0.0"].includes(bind)) {
      throw new Error("bind must be 127.0.0.1, tailnet or 0.0.0.0");
    }
    const changed = bind !== (printerConfig.bind || "127.0.0.1");
    printerConfig.bind = bind;
    saveConfig();
    log("INFO", `Remote access bind=${bind} — ${changed ? "restart bridge to apply" : "no change"}`);
    res.send(`${cb}(${JSON.stringify({ ok: true, bind, needs_restart: changed })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

// Tailscale status — reports the tailnet IP, MagicDNS name and the URL the
// remote BambuStudio should use as print_host. 10s cached.
app.get("/api/bridge/tailscale_status.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  const info = await getTailscaleInfo();
  const bind = printerConfig.bind || "127.0.0.1";
  res.send(`${cb}(${JSON.stringify({
    installed: !!info,
    online: info ? info.online : false,
    ip: info ? info.ip : null,
    dns_name: info ? info.dns_name : null,
    remote_url: info ? `http://${info.ip}:${DEFAULT_PORT}` : null,
    magicdns_url: info && info.dns_name ? `http://${info.dns_name}:${DEFAULT_PORT}` : null,
    bind,
    remote_access_ready: !!info && bind !== "127.0.0.1",
  })});`);
});

// Save connection config. Two targets (v5.46.0):
//   target=upstream&url=https://...  → cascade: this Bridge forwards to a
//                                     remote Bridge (two-bridge architecture)
//   target=printer&host=..&port=..   → direct printer (default, legacy
//                                     no-target calls behave the same)
app.get("/api/bridge/save_config.js", (req, res) => {
  // Remote: a changed printer address would receive the saved API key
  if (!requireLocal(req, res, "Changing the connection")) return;
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  try {
    const target = req.query.target || (req.query.url ? "upstream" : "printer");
    if (target === "upstream") {
      const url = normalizeUpstreamUrl(req.query.url);
      if (!url) throw new Error("Enter the remote Bridge address as http(s)://host[:port]");
      printerConfig.upstream = url;
      saveConfig();
      log("INFO", `Connection target: upstream bridge ${url}`);
      res.send(`${cb}(${JSON.stringify({ ok: true, upstream: url })});`);
      return;
    }
    const host = (req.query.host || "").trim();
    if (!host) throw new Error("host is required");
    if (!isValidPrinterHost(host)) throw new Error("Enter the printer's IP address or host name (no http:// or port)");
    printerConfig.host = host;
    printerConfig.port = parseInt(req.query.port) || 80;
    printerConfig.upstream = "";
    if (req.query.apikey !== undefined && req.query.apikey !== "") {
      printerConfig.apikey = req.query.apikey;
    }
    saveConfig();
    log("INFO", `Connection target: printer ${host}:${printerConfig.port}`);
    res.send(`${cb}(${JSON.stringify({ ok: true })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

// Probe a remote Bridge before saving it: fetches /server/info through the
// URL (the upstream Bridge proxies /server/* to its Moonraker), 5s timeout.
app.get("/api/bridge/test_upstream.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  const send = (obj) => res.send(`${cb}(${JSON.stringify(obj)});`);
  const url = (req.query.url || "").trim().replace(/\/+$/, "");
  if (!url) return send({ ok: false, error: "url is required" });
  if (!/^https?:\/\//i.test(url)) return send({ ok: false, error: "url must start with http:// or https://" });
  try {
    const r = await fetchWithTimeout(`${url}/server/info`, {}, 5000);
    if (!r.ok) return send({ ok: false, error: `HTTP ${r.status}` });
    const j = await r.json().catch(() => ({}));
    const ver = j.result && j.result.moonraker_version ? ` (Moonraker ${j.result.moonraker_version})` : "";
    log("INFO", `test_upstream OK: ${url}${ver}`);
    return send({ ok: true, detail: `reachable${ver}` });
  } catch (e) {
    log("WARN", `test_upstream failed: ${url} — ${e.message}`);
    return send({ ok: false, error: e.message });
  }
});

app.get("/api/bridge/pending_print", (req, res) => {
  res.json({ filename: pendingPrintFile, upload: uploadStatus.snapshot() });
});

app.get("/api/bridge/proxy.js", async (req, res) => {
  const targetPath = String(req.query.path || "");
  const cb = req.query.cb || "callback";
  // Must be a path on the printer: "@host/..." or "//host/..." after the base
  // URL would send the request (and the Moonraker API key) to another host.
  if (!/^\/(?!\/)[^\s\\@]*$/.test(targetPath)) {
    res.type("application/javascript");
    return res.send(`${cb}(null);`);
  }
  if (!hasUpstreamTarget()) {
    res.type("application/javascript");
    res.send(`${cb}(null);`);
    return;
  }
  try {
    const url = `${getBaseUrl()}${targetPath}`;
    const r = await fetchWithTimeout(url, { headers: moonrakerHeaders() });
    const data = await r.json();
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify(data)});`);
    log("DEBUG", `Proxy JS: ${targetPath} → ${r.status} (${JSON.stringify(data).length}b)`);
  } catch (e) {
    log("ERROR", `Proxy JS error: ${targetPath} → ${e.message}`);
    res.type("application/javascript");
    res.send(`${cb}(null);`);
  }
});

app.get("/api/bridge/init-data.js", async (req, res) => {
  if (!hasUpstreamTarget()) {
    res.type("application/javascript");
    res.send("console.error('[Bridge] No printer configured');");
    return;
  }
  try {
    const url = `${getBaseUrl()}/printer/objects/query?extruder&extruder1&extruder2&extruder3&heater_bed&filament_feed%20left&filament_feed%20right&filament_parameters&gcode_move&fan&fan_generic%20cavity_fan&led%20cavity_led&print_stats&display_status`;
    const r = await fetchWithTimeout(url, { headers: moonrakerHeaders() });
    const data = await r.json();
    res.type("application/javascript");
    res.send(`onInitData(${JSON.stringify(data)});`);
    log("DEBUG", `Init data JS served (${JSON.stringify(data).length}b)`);
  } catch (e) {
    log("ERROR", `Init data JS error: ${e.message}`);
    res.type("application/javascript");
    res.send(`console.error(${JSON.stringify(`[Bridge] Init data failed: ${e.message}`)});`);
  }
});

app.get("/api/bridge/debug/logs", (req, res) => {
  const lines = parseInt(req.query.lines) || 200;
  const level = req.query.level || "";
  let logs = debugLog;
  if (level) logs = logs.filter((l) => l.includes(`[${level}]`));
  res.json({ version: BRIDGE_VERSION, total: debugLog.length, logs: logs.slice(-lines) });
});

app.get("/api/bridge/debug/export", (req, res) => {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  res.setHeader("Content-Type", "text/plain");
  res.setHeader("Content-Disposition", `attachment; filename="bridge-debug-${ts}.log"`);
  let content = `=== BambuStudio Bridge Debug Export ===\n`;
  content += `Version: ${BRIDGE_VERSION}\n`;
  content += `Time: ${new Date().toISOString()}\n`;
  content += `Connection: ${printerConfig.upstream ? `upstream bridge ${printerConfig.upstream}` : `printer ${printerConfig.host}:${printerConfig.port}`}\n`;
  // Redact secrets — users attach this export to public GitHub issues.
  content += `Config: ${JSON.stringify({ ...printerConfig, apikey: printerConfig.apikey ? "<redacted>" : "" }, null, 2)}\n`;
  content += `Log file: ${LOG_FILE}\n`;
  content += `Web dir: ${WEB_DIR}\n`;
  content += `Bridge dir: ${BRIDGE_DIR}\n\n`;
  content += `=== Recent Logs ===\n`;
  content += debugLog.join("\n");
  res.send(content);
});

app.post("/api/bridge/confirm_print", async (req, res) => {
  if (!pendingPrintFile) return res.status(400).json({ error: "no_pending_print" });

  const options = req.body || {};
  const filename = pendingPrintFile;
  pendingPrintFile = "";
  // Consumed via WebUI — close any lingering native desktop dialog
  cancelActiveDialog();

  try {
    if (options.plate_type) await retargetPlate(filename, String(options.plate_type));
    const script = buildSdcardPrintScript(filename, options);
    log("INFO", `Confirm print: ${script}`);
    await sendGcode(script);
    log("INFO", `Print started: ${filename}`);
    spoolTracker.beginJob(filename, [], "bridge");
    res.json({ started: true, filename });
  } catch (e) {
    log("ERROR", `Confirm print error: ${e.message}`);
    res.status(502).json({ error: e.message });
  }
});

app.post("/api/bridge/cancel_pending", (req, res) => {
  pendingPrintFile = "";
  cancelActiveDialog();
  res.json({ cancelled: true });
});

app.get("/api/bridge/pending_print.js", (req, res) => {
  const cb = req.query.cb || "callback";
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({ filename: pendingPrintFile, upload: uploadStatus.snapshot() })});`);
});

app.get("/api/bridge/confirm_print.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  if (!pendingPrintFile) {
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: "no_pending_print" })});`);
    return;
  }
  const filename = pendingPrintFile;
  pendingPrintFile = "";
  // Consumed via WebUI — close any lingering native desktop dialog
  cancelActiveDialog();
  res.type("application/javascript");
  try {
    const result = await startPrintWithOptions(filename, req.query, "confirm_print");
    res.send(`${cb}(${JSON.stringify({ started: true, filename, result })});`);
  } catch (e) {
    log("ERROR", `confirm_print error: ${e.message}`);
    res.send(`${cb}(${JSON.stringify({ error: e.message })});`);
  }
});

app.get("/api/bridge/start_print.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  const filePath = req.query.path;
  res.type("application/javascript");
  if (!filePath) {
    res.send(`${cb}(${JSON.stringify({ error: "path_required" })});`);
    return;
  }
  try {
    const result = await startPrintWithOptions(filePath, req.query, "start_print");
    res.send(`${cb}(${JSON.stringify({ started: true, path: filePath, result })});`);
  } catch (e) {
    log("ERROR", `start_print error: ${e.message}`);
    res.send(`${cb}(${JSON.stringify({ error: e.message })});`);
  }
});

app.get("/api/bridge/cancel_pending.js", (req, res) => {
  const cb = req.query.cb || "callback";
  pendingPrintFile = "";
  cancelActiveDialog();
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({ cancelled: true })});`);
});

// ── Self-update (About tab; updater.js, update-helper.ps1/.sh, traps.md #169) ──

/** Start the helper that installs the unpacked release and outlives this process. */
function launchUpdateHelper(plan) {
  return new Promise((resolve, reject) => {
    if (plan.platform === "win32") {
      // Elevated (UAC) because the profiles and Bridge live under Program Files.
      // Start-Process returns once the prompt is answered and throws if declined.
      const q = (v) => `"${v}"`; // paths can't contain double quotes on Windows
      const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", q(plan.helper),
        "-PkgDir", q(plan.pkgDir), "-StatusFile", q(plan.statusFile), "-Version", plan.version];
      if (plan.bambuDir) args.push("-BambuDir", q(plan.bambuDir));
      const argList = args.join(" ").replace(/'/g, "''");
      const script = `try { Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList '${argList}' -ErrorAction Stop; exit 0 } ` +
        `catch { [Console]::Error.WriteLine($_.Exception.Message); exit 5 }`;
      const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
      let err = "";
      ps.stderr.on("data", (d) => { err += d; });
      ps.on("error", reject);
      ps.on("exit", (code) => {
        if (code === 0) return resolve();
        reject(new Error(/cancel/i.test(err)
          ? "Update cancelled: the Windows permission prompt was declined"
          : `Couldn't start the updater: ${err.trim() || `exit code ${code}`}`));
      });
      return;
    }

    const env = {
      UPD_PKG_DIR: plan.pkgDir, UPD_BRIDGE_DIR: plan.bridgeDir, UPD_STATUS_FILE: plan.statusFile,
      UPD_VERSION: plan.version, UPD_PORT: String(DEFAULT_PORT), UPD_NODE: process.execPath, UPD_OLD_PID: String(process.pid),
    };
    if (process.env.INVOCATION_ID) {
      // Under systemd, `systemctl --user stop` kills everything in our unit, so the
      // helper runs as its own transient unit.
      const setenv = Object.entries({ ...env, PATH: process.env.PATH || "/usr/bin:/bin", HOME: os.homedir() })
        .map(([k, v]) => `--setenv=${k}=${v}`);
      const sr = spawn("systemd-run", ["--user", "--collect", "--quiet", `--unit=bambustudio-bridge-update-${Date.now()}`,
        ...setenv, "/bin/bash", plan.helper], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      sr.stderr.on("data", (d) => { err += d; });
      sr.on("error", (e) => reject(new Error(`systemd-run not available (${e.message}); run reinstall.sh from the ZIP instead`)));
      sr.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-run failed: ${err.trim() || `exit code ${code}`}`))));
      return;
    }
    const child = spawn("/bin/bash", [plan.helper], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
    child.on("error", reject);
    child.unref();
    setTimeout(resolve, 100);
  });
}

const updater = new Updater({
  currentVersion: BRIDGE_VERSION,
  bridgeDir: BRIDGE_DIR,
  configDir: APPDATA_DIR,
  // 10 s for the release list, 2 min to start the ZIP download
  fetch: (url, opts) => fetchWithTimeout(url, opts, url.startsWith("https://api.github.com/") ? 10000 : 120000),
  launch: launchUpdateHelper,
  log,
});

// ?force=1 bypasses the 30-minute cache (the "Check for updates" button)
app.get("/api/bridge/check_update.js", async (req, res) => {
  const info = await updater.check({ force: req.query.force === "1" });
  sendJsonp(req, res, { ...info, local: isLocalRequest(req) });
});

app.get("/api/bridge/update_status.js", (req, res) => {
  sendJsonp(req, res, { current: BRIDGE_VERSION, update: updater.status(), lastResult: updater.result() });
});

// Installs software, so only from this computer (not over Tailscale/LAN or a
// reverse proxy); the cross-site guard (security.js) already applies.
app.get("/api/bridge/update_start.js", async (req, res) => {
  if (!isLocalRequest(req)) {
    return sendJsonp(req, res, { error: "Updates can only be started on the computer the Bridge runs on" });
  }
  try {
    log("INFO", "Update requested via WebUI");
    const update = await updater.start();
    sendJsonp(req, res, { ok: true, update });
  } catch (e) {
    sendJsonp(req, res, { error: e.message, update: updater.status() });
  }
});

// Open a path (URL or directory) using the OS default handler — spawn-based, no shell, no injection
function openPathExternally(target) {
  return new Promise((resolve) => {
    let cmd, args;
    if (process.platform === "win32") {
      // explorer.exe handles both URLs (default browser) and directories
      cmd = "explorer";
      args = [target];
    } else if (process.platform === "darwin") {
      cmd = "open";
      args = [target];
    } else {
      cmd = "xdg-open";
      args = [target];
    }
    const child = spawn(cmd, args, { windowsHide: false });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      resolve(err);
    };
    child.on("error", done);
    child.on("exit", (code) => {
      // Windows explorer returns non-zero even on success — treat as success on Windows
      if (code !== 0 && process.platform !== "win32") {
        done(new Error(`${cmd} exited with code ${code}`));
      } else {
        done(null);
      }
    });
    // Safety timeout in case neither event fires (explorer may detach)
    setTimeout(() => done(null), 2000);
  });
}

app.get("/api/bridge/open_external.js", async (req, res) => {
  // Remote viewers already opened the link in their own browser (window.open)
  if (!requireLocal(req, res, "Opening links on this computer")) return;
  const cb = req.query.cb || "callback";
  const url = req.query.url;
  if (!url || !/^https?:\/\//i.test(url)) {
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: "Invalid URL" })});`);
    return;
  }
  const err = await openPathExternally(url);
  res.type("application/javascript");
  if (err) {
    log("WARN", `open_external failed: ${err.message}`);
    res.send(`${cb}(${JSON.stringify({ error: err.message })});`);
  } else {
    log("INFO", `Opened external URL: ${url}`);
    res.send(`${cb}(${JSON.stringify({ success: true })});`);
  }
});

async function ensureCamMonitor() {
  const now = Date.now();
  if (camMonitorActive && now - camMonitorLastCall < CAM_MONITOR_INTERVAL) return;
  camMonitorLastCall = now;
  try {
    const result = await callMoonrakerJsonRpc("camera.start_monitor", { domain: "lan", interval: 0, expect_pw: true });
    camMonitorActive = true;
    log("INFO", `camera.start_monitor response: ${JSON.stringify(result)}`);
  } catch (e) {
    log("WARN", `camera.start_monitor failed: ${e.message}`);
  }
}

let camLastSize = 0;
let camStaleCount = 0;

app.get("/api/bridge/cam_snapshot", async (req, res) => {
  if (!hasUpstreamTarget()) return res.status(400).json({ error: "no_printer_configured" });
  await ensureCamMonitor();
  const baseUrl = getBaseUrl();
  const url = `${baseUrl}/server/files/camera/monitor.jpg?_t=${Date.now()}`;
  try {
    const r = await fetchWithTimeout(url, {
      method: "GET",
      headers: moonrakerHeaders(),
    });
    if (!r.ok) {
      log("DEBUG", `cam_snapshot: Moonraker returned ${r.status}`);
      return res.status(r.status).json({ error: `moonraker_${r.status}` });
    }
    const body = Buffer.from(await r.arrayBuffer());
    if (body.length === camLastSize) {
      camStaleCount++;
    } else {
      camStaleCount = 0;
    }
    camLastSize = body.length;
    res.set({
      "Content-Type": "image/jpeg",
      "Content-Length": body.length,
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Pragma": "no-cache",
      "Expires": "0",
      "X-Bridge-Cam-Size": body.length,
      "X-Bridge-Cam-Stale": camStaleCount,
    });
    if (camStaleCount > 0 && camStaleCount % 10 === 0) {
      log("WARN", `cam_snapshot: same size ${body.length}b for ${camStaleCount} consecutive requests, monitor may not be active`);
    }
    return res.send(body);
  } catch (e) {
    log("ERROR", `cam_snapshot error: ${e.message}`);
    return res.status(502).json({ error: e.message });
  }
});

app.get("/api/bridge/cam_start_monitor.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  if (!hasUpstreamTarget()) {
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: "no_printer_configured" })});`);
    return;
  }
  try {
    const result = await callMoonrakerJsonRpc("camera.start_monitor", { domain: "lan", interval: 0, expect_pw: true });
    camMonitorLastCall = Date.now();
    let camUrl = null;
    if (result && result.url) {
      camUrl = `${getBaseUrl()}/server${result.url}`;
      log("INFO", `camera.start_monitor got URL: ${camUrl}`);
    } else {
      log("INFO", `camera.start_monitor response: ${JSON.stringify(result)}`);
    }
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ ok: true, url: camUrl })});`);
  } catch (e) {
    log("ERROR", `cam_start_monitor error: ${e.message}`);
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: e.message })});`);
  }
});

app.get("/api/bridge/cam_stop_monitor.js", async (req, res) => {
  const cb = req.query.cb || "callback";
  if (!hasUpstreamTarget()) {
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: "no_printer_configured" })});`);
    return;
  }
  try {
    await callMoonrakerJsonRpc("camera.stop_monitor", { domain: "lan" });
    camMonitorActive = false;
    camMonitorLastCall = 0;
    log("INFO", "camera.stop_monitor sent via JSONP endpoint");
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ ok: true })});`);
  } catch (e) {
    log("ERROR", `cam_stop_monitor error: ${e.message}`);
    res.type("application/javascript");
    res.send(`${cb}(${JSON.stringify({ error: e.message })});`);
  }
});

app.get("/api/bridge/debug/logs.js", (req, res) => {
  const cb = req.query.cb || "callback";
  const lines = parseInt(req.query.lines) || 200;
  const level = req.query.level || "";
  let logs = debugLog;
  if (level) logs = logs.filter((l) => l.includes(`[${level}]`));
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({ version: BRIDGE_VERSION, total: debugLog.length, logs: logs.slice(-lines) })});`);
});

app.get("/api/bridge/restart.js", (req, res) => {
  if (!requireLocal(req, res, "Restarting the Bridge")) return;
  const cb = req.query.cb || "callback";
  log("INFO", "Bridge restart requested via WebUI");
  res.type("application/javascript");
  res.send(`${cb}(${JSON.stringify({ ok: true })});`);
  setTimeout(() => {
    // Under systemd (Restart=always) the service manager restarts us; spawning
    // our own child too would race it for the port (and get killed with the cgroup).
    if (!process.env.INVOCATION_ID) {
      const child = spawn(
        process.execPath,
        [process.argv[1]],
        { detached: true, stdio: "ignore", cwd: process.cwd() }
      );
      child.unref();
    }
    process.exit(0);
  }, 500);
});

app.get("/api/bridge/scan", async (req, res) => {
  try {
    const { Bonjour } = require("bonjour-service");
    const bonjour = new Bonjour();
    const timeout = Math.min(Math.max(parseInt(req.query.timeout, 10) || 5, 1), 30);
    const found = [];

    const browser = bonjour.find({ type: "snapmaker" }, (service) => {
      const ip = service.addresses?.[0] || service.referer?.address || "";
      const props = {};
      if (service.txt) {
        for (const [k, v] of Object.entries(service.txt)) {
          props[k] = typeof v === "string" ? v : String(v);
        }
      }
      found.push({ name: service.name, ip, port: 80, mdns_port: service.port || 80, properties: props });
    });

    setTimeout(() => {
      browser.stop();
      bonjour.destroy();
      res.json({ printers: found });
    }, timeout * 1000);
  } catch (e) {
    log("ERROR", `mDNS scan error: ${e.message}`);
    res.status(500).json({ error: e.message, printers: [] });
  }
});

/**
 * Reorder G-code block layout: move CONFIG_BLOCK to end of file.
 * Moonraker searches for CONFIG_BLOCK at file end; BambuStudio puts it at start.
 */
function patchGcodeLayout(content) {
  const headerStart = content.indexOf("; HEADER_BLOCK_START");
  const headerEnd = content.indexOf("; HEADER_BLOCK_END");
  const configStart = content.indexOf("; CONFIG_BLOCK_START");
  const configEnd = content.indexOf("; CONFIG_BLOCK_END");
  const thumbStart = content.indexOf("; THUMBNAIL_BLOCK_START");
  const thumbEnd = content.indexOf("; THUMBNAIL_BLOCK_END");
  const execStart = content.indexOf("; EXECUTABLE_BLOCK_START");
  const execEnd = content.indexOf("; EXECUTABLE_BLOCK_END");

  if (configStart === -1 || execStart === -1 || configStart > execStart) return null;

  const headerBlock = headerStart >= 0 && headerEnd >= 0 ? content.substring(headerStart, headerEnd + "; HEADER_BLOCK_END".length) : "";
  const configBlock = configStart >= 0 && configEnd >= 0 ? content.substring(configStart, configEnd + "; CONFIG_BLOCK_END".length) : "";
  const thumbBlock = thumbStart >= 0 && thumbEnd >= 0 ? content.substring(thumbStart, thumbEnd + "; THUMBNAIL_BLOCK_END".length) : "";
  const execBlock = execStart >= 0 && execEnd >= 0 ? content.substring(execStart, execEnd + "; EXECUTABLE_BLOCK_END".length) : "";

  if (!execBlock || !configBlock) return null;

  let beforeHeader = headerStart > 0 ? content.substring(0, headerStart) : "";
  let afterExecEnd = execEnd >= 0 ? content.substring(execEnd + "; EXECUTABLE_BLOCK_END".length) : "";

  let result = beforeHeader;
  if (headerBlock) result += headerBlock + "\n";
  if (thumbBlock) result += thumbBlock + "\n";
  result += execBlock + "\n";
  result += configBlock;
  result += afterExecEnd;

  return result;
}

async function handleUploadWithConfirm(req, res) {
  if (!hasUpstreamTarget()) return res.status(400).json({ error: "no_printer_configured" });

  const contentType = req.headers["content-type"] || "";
  log("INFO", `Upload request: content_type=${contentType}`);

  if (!contentType.includes("multipart")) {
    return proxyToMoonraker(req, res, "/api/files/local");
  }

  let uploadedFiles = null;
  const upload = uploadStatus.start({ total: parseInt(req.headers["content-length"], 10) || 0 });
  try {
    const formidable = require("formidable");
    const form = new formidable.IncomingForm({ maxFileSize: 500 * 1024 * 1024 });
    form.on("fileBegin", (_name, f) => {
      if (f && f.originalFilename) upload.update({ filename: f.originalFilename });
    });
    form.on("progress", (received, expected) => upload.update({ received, total: expected || 0 }));
    const [fields, files] = await new Promise((resolve, reject) => {
      form.parse(req, (err, fields, files) => {
        if (err) reject(err);
        else resolve([fields, files]);
      });
    });
    uploadedFiles = files;

    const file = files.gcode?.[0] || files.file?.[0];
    if (!file) {
      log("WARN", `Upload has no file field, available keys: ${Object.keys(files).join(",")}`);
      upload.finish("failed", { error: "No file in upload" });
      return res.status(400).json({ error: "no_file_field" });
    }

    const printFlag = String(fields.print?.[0] || "false").toLowerCase() === "true";
    log("INFO", `Upload file: ${file.originalFilename}, print_flag=${printFlag}`);
    upload.update({ stage: "processing", filename: file.originalFilename, print: printFlag });

    let fileContent = fs.readFileSync(file.filepath);
    const isGcode = /\.gcode$/i.test(file.originalFilename);
    if (isGcode) {
      const patched = patchGcodeLayout(fileContent.toString("utf-8"));
      if (patched) {
        fileContent = Buffer.from(patched, "utf-8");
        log("INFO", `G-code layout patched: CONFIG_BLOCK moved to end for ${file.originalFilename}`);
      }
    }
    const FD = require("form-data");
    // No timeout for uploads: file size × network speed is uncontrollable.
    // Moonraker offline → TCP fails fast; Moonraker slow → must wait for large files.
    // Fixed timeout caused regression on large G-code (traps.md #148).
    // v5.47.0: retry once on transient network errors (cross-Tailscale
    // cascade makes ECONNRESET/ETIMEDOUT plausible); a form-data stream can
    // only be consumed once, so the body is rebuilt per attempt. Moonraker
    // upload is idempotent (same filename overwrites), so a retry is safe.
    const uploadUrl = `${getBaseUrl()}/server/files/upload`;
    upload.update({ stage: "uploading", received: 0, total: fileContent.length });
    const buildUpload = () => {
      const formData = new FD();
      const body = progressStream(fileContent, (sent, total) => upload.update({ received: sent, total }));
      formData.append("file", body, { filename: file.originalFilename, knownLength: fileContent.length });
      return { formData, headers: { ...moonrakerHeaders(), ...formData.getHeaders() } };
    };
    let uploadResp;
    for (let attempt = 0; ; attempt++) {
      try {
        const { formData, headers } = buildUpload();
        uploadResp = await fetch(uploadUrl, { method: "POST", headers, body: formData, agent: agentFor(uploadUrl) });
        break;
      } catch (e) {
        const retriable = ["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"].includes(e.code) || e.type === "system";
        if (attempt >= 1 || !retriable) throw e;
        log("WARN", `Upload attempt 1 failed (${e.code || e.message}), retrying once in 2s...`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }

    const respData = await uploadResp.json();
    log("INFO", `Moonraker upload: status=${uploadResp.status}`);

    if (uploadResp.status === 200 || uploadResp.status === 201) {
      const uploadedPath = respData?.result?.item?.path || file.originalFilename || "";
      log("INFO", `Uploaded: ${uploadedPath}, print_flag=${printFlag}`);
      upload.finish("done", { path: uploadedPath, received: fileContent.length, total: fileContent.length });
      if (isGcode) cacheGcode(uploadedPath, fileContent);
      // We already hold the G-code in memory — compute per-tool usage now so
      // Spoolman tracking doesn't need to download it back from the printer.
      if (isGcode && spoolTracker.config().enabled) {
        try {
          spoolTracker.rememberUsage(uploadedPath, spoolman.parseToolUsage(fileContent.toString("utf-8")));
        } catch (e) {
          log("WARN", `Spoolman usage parse failed: ${e.message}`);
        }
      }

      if (printFlag && uploadedPath) {
        pendingPrintFile = uploadedPath;
        notifyWebui("pending_print", { filename: uploadedPath });

        if (isLocalRequest(req)) {
          // Local request: confirmation pops the native desktop dialog (existing behavior)
          log("INFO", `Showing native dialog for: ${uploadedPath}`);
          try {
            let plateInfo = null;
            if (isGcode) {
              try {
                const opts = plate.plateOptions(fileContent.toString("utf-8"));
                plateInfo = { plates: opts.plates.filter((p) => p.available), default: defaultPlateFor(opts) };
              } catch (_) {}
            }
            const dialogResult = await showPrintDialog(uploadedPath, getBaseUrl(), printerConfig.apikey, plateInfo);
            pendingPrintFile = "";

            if (dialogResult) {
              try {
                if (dialogResult.plate_type) await retargetPlate(uploadedPath, dialogResult.plate_type);
                const script = buildSdcardPrintScript(uploadedPath, dialogResult);
                log("INFO", `Dialog confirmed, sending: ${script}`);
                await sendGcode(script);
                log("INFO", `Print started after dialog: ${uploadedPath}`);
                spoolTracker.beginJob(uploadedPath, [], "bridge");
              } catch (e) {
                log("ERROR", `Failed to start print after dialog: ${e.message}`);
              }
            } else {
              log("INFO", `Dialog cancelled for: ${uploadedPath}`);
            }
          } catch (e) {
            log("ERROR", `Dialog error: ${e.message}`);
            pendingPrintFile = "";
          }
        } else {
          // Remote request: the home machine stays a pure data bridge — no
          // desktop popup. The pending print is announced to WebUI clients
          // (the remote BambuStudio Device tab / browser) via WebSocket, and
          // the requester confirms there with the same filament-mapping flow.
          // Requests proxied by `tailscale serve` arrive from loopback with
          // X-Forwarded-For set to the real client (v5.44.1, traps.md #155).
          const xffClient = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
          log("INFO", `Remote upload from ${xffClient || req.socket.remoteAddress}: pending print ${uploadedPath}, awaiting remote confirmation via WebUI`);
        }
      }

      return res.status(uploadResp.status).json({
        files: [{ name: file.originalFilename, path: uploadedPath, origin: "local" }],
        done: 1,
      });
    }

    upload.finish("failed", { error: `Printer rejected upload (HTTP ${uploadResp.status})` });
    return res.status(uploadResp.status).json(respData);
  } catch (e) {
    log("ERROR", `Upload parse error: ${e.message}`);
    upload.finish("failed", { error: e.message });
    return res.status(500).json({ error: `Upload failed: ${e.message}` });
  } finally {
    // Clean up formidable temp files — iterate all fields (file, gcode, etc.)
    try {
      if (uploadedFiles && typeof uploadedFiles === "object") {
        for (const key of Object.keys(uploadedFiles)) {
          const val = uploadedFiles[key];
          const arr = Array.isArray(val) ? val : [val];
          for (const f of arr) {
            if (f && f.filepath && fs.existsSync(f.filepath)) {
              try { fs.unlinkSync(f.filepath); } catch (_) {}
            }
          }
        }
      }
    } catch (_) {}
  }
}

async function proxyToMoonraker(req, res, targetPath) {
  if (!hasUpstreamTarget()) return res.status(400).json({ error: "no_printer_configured" });

  const baseUrl = getBaseUrl();
  let url = `${baseUrl}${targetPath}`;
  const qs = req.url.includes("?") ? req.url.split("?").slice(1).join("?") : "";
  if (qs) url += `?${qs}`;
  log("DEBUG", `proxyToMoonraker: ${req.method} ${url} (req.url=${req.url})`);

  const headers = { ...moonrakerHeaders() };
  for (const [k, v] of Object.entries(req.headers)) {
    if (!["host", "content-length", "transfer-encoding", "connection"].includes(k.toLowerCase())) {
      headers[k] = v;
    }
  }

  try {
    const opts = { method: req.method, headers };
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        opts.body = req.body;
      } else if (typeof req.body === "string" && req.body.length > 0) {
        opts.body = req.body;
      } else if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
        opts.body = JSON.stringify(req.body);
        opts.headers["content-type"] = "application/json";
      }
    }
    const r = await fetchWithTimeout(url, opts);
    const contentType = r.headers.get("content-type") || "";
    log("DEBUG", `Proxy ${req.method} ${targetPath} → ${r.status} (${contentType}, streaming)`);

    // node-fetch auto-decompresses gzip/deflate, so the body we forward is
    // already decoded — forwarding upstream content-encoding/content-length
    // makes clients try to gunzip plain text (zlib "incorrect header check",
    // breaks cascade: Bridge A fetching from Bridge B). Strip both.
    const skipHeaders = ["transfer-encoding", "connection", "content-encoding", "content-length"];
    for (const [k, v] of r.headers.entries()) {
      if (!skipHeaders.includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    }
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");

    // v5.47.0: stream the body instead of buffering (r.arrayBuffer() loaded
    // whole files into memory on both cascade hops — large G-code downloads
    // doubled RAM and delayed the first byte). fetchWithTimeout's timer only
    // guards until headers arrive, so slow bodies are never aborted midway.
    res.status(r.status);
    if (req.method === "HEAD" || !r.body) {
      return res.end();
    }
    pipeline(r.body, res, (err) => {
      if (err) {
        log("ERROR", `Proxy stream error ${req.method} ${targetPath}: ${err.message}`);
        res.destroy();
      }
    });
  } catch (e) {
    log("ERROR", `Proxy error: ${e.message}`);
    return res.status(502).json({ error: e.message });
  }
}

// ─── Build plate ───
function defaultPlateFor(opts) {
  const ok = (id) => opts.plates.some((p) => p.id === id && p.available);
  if (printerConfig.plateType && ok(printerConfig.plateType)) return printerConfig.plateType;
  return ok(opts.current) ? opts.current : (opts.plates.find((p) => p.available) || {}).id;
}

// ?filename=<path on printer> -> { current, default, plates: [{ id, name, available, bedTemp }] }
app.get("/api/bridge/plate_options.js", async (req, res) => {
  res.type("application/javascript");
  const cb = req.query.cb || "callback";
  try {
    if (!req.query.filename) throw new Error("filename required");
    const opts = plate.plateOptions((await getPrinterGcode(String(req.query.filename))).toString("utf-8"));
    res.send(`${cb}(${JSON.stringify({ ok: true, ...opts, default: defaultPlateFor(opts) })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

// What the print dialog needs: the slicer filaments the G-code really uses
// (from the file itself — Moonraker's metadata may not be parsed yet right
// after an upload, traps.md #168) and each toolhead's Spoolman temperatures.
app.get("/api/bridge/print_plan.js", async (req, res) => {
  res.type("application/javascript");
  const cb = req.query.cb || "callback";
  try {
    if (!req.query.filename) throw new Error("filename required");
    const text = (await getPrinterGcode(String(req.query.filename))).toString("utf-8");
    const fplan = filamentTemps.filamentPlan(text);
    const sm = spoolTracker.config();
    let temps = {};
    let spoolError = null;
    if (sm.enabled && sm.url) {
      try { temps = await spoolTracker.toolTemps([0, 1, 2, 3]); } catch (e) { spoolError = e.message; }
    }
    res.send(`${cb}(${JSON.stringify({ ok: true, ...fplan, spoolman: { enabled: !!(sm.enabled && sm.url), tools: temps, error: spoolError } })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

// ─── Sync loaded filaments into BambuStudio (filament_sync.js) ───
const bambuFilamentSync = new filamentSync.FilamentSync((l, m) => log(l, m));

async function loadedFilamentPlan() {
  const r = await moonrakerFetch("/server/files/config/snapmaker/print_task.json");
  if (!r.ok) throw new Error(`Couldn't read the printer's filament info (HTTP ${r.status})`);
  const task = await r.json();
  const presets = filamentSync.listU1FilamentPresets();
  if (!presets.length) throw new Error("No Snapmaker U1 filament presets found — open BambuStudio once after installing");
  return filamentSync.buildPlan(task, presets);
}

app.get("/api/bridge/filament_sync/preview.js", async (req, res) => {
  res.type("application/javascript");
  const cb = req.query.cb || "callback";
  try {
    const plan = await loadedFilamentPlan();
    res.send(`${cb}(${JSON.stringify({ ok: true, plan, bambuRunning: await filamentSync.isBambuRunning(), confFound: filamentSync.bambuConfigDirs().length > 0, ...bambuFilamentSync.status() })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

app.get("/api/bridge/filament_sync/apply.js", async (req, res) => {
  res.type("application/javascript");
  const cb = req.query.cb || "callback";
  try {
    const result = await bambuFilamentSync.request(await loadedFilamentPlan());
    res.send(`${cb}(${JSON.stringify({ ok: true, ...result })});`);
  } catch (e) {
    res.send(`${cb}(${JSON.stringify({ ok: false, error: e.message })});`);
  }
});

app.get("/api/bridge/filament_sync/cancel.js", (req, res) => {
  bambuFilamentSync.cancel();
  res.type("application/javascript");
  res.send(`${req.query.cb || "callback"}(${JSON.stringify({ ok: true })});`);
});

// ─── Spoolman Endpoints ───
// JSONP (GET .js) like the rest of the WebUI API: BambuStudio's WebView blocks
// fetch/XHR but allows <script> loads. Cross-site use is blocked by requestGuard.

function spoolmanJsonp(req, res, obj) {
  res.type("application/javascript");
  res.send(`${req.query.cb || "callback"}(${JSON.stringify(obj)});`);
}

app.get("/spoolman", (req, res) => {
  const p = path.join(WEB_DIR, "spoolman.html");
  if (fs.existsSync(p)) return res.sendFile(p, { dotfiles: "allow" });
  res.status(404).send("spoolman.html not found — re-run the installer");
});

app.get("/api/bridge/spoolman/status.js", (req, res) => {
  spoolmanJsonp(req, res, spoolTracker.status());
});

// ?url=&enabled=1&autoTrack=1&force=0 (each optional)
app.get("/api/bridge/spoolman/config.js", (req, res) => {
  const q = req.query;
  const cfg = spoolTracker.config();
  if (q.url !== undefined) {
    const url = String(q.url).trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\//i.test(url)) return spoolmanJsonp(req, res, { error: "URL must start with http:// or https://" });
    cfg.url = url;
  }
  const flag = (v) => v === "1" || v === "true";
  if (q.enabled !== undefined) cfg.enabled = flag(q.enabled);
  if (q.autoTrack !== undefined) cfg.autoTrack = flag(q.autoTrack);
  if (q.autoMatch !== undefined) cfg.autoMatch = flag(q.autoMatch);
  if (q.force !== undefined) cfg.force = flag(q.force);
  saveConfig();
  if (cfg.enabled) spoolTracker.start();
  else spoolTracker.stop();
  log("INFO", `Spoolman config saved: enabled=${cfg.enabled} url=${cfg.url}`);
  spoolmanJsonp(req, res, spoolTracker.status());
});

// ?tool=0-15&spool_id=<id or empty to clear>
app.get("/api/bridge/spoolman/assign.js", (req, res) => {
  const tool = Number(req.query.tool);
  if (!Number.isInteger(tool) || tool < 0 || tool > 15) return spoolmanJsonp(req, res, { error: "tool must be 0-15" });
  const raw = req.query.spool_id;
  const id = raw === undefined || raw === "" ? null : Number(raw);
  if (id !== null && !(Number.isInteger(id) && id > 0)) return spoolmanJsonp(req, res, { error: "spool_id must be a positive integer" });
  const cfg = spoolTracker.config();
  cfg.tools = { ...(cfg.tools || {}) };
  if (id === null) delete cfg.tools[tool];
  else cfg.tools[tool] = id;
  delete spoolTracker.state.autoAssigned[tool]; // picked by hand
  spoolTracker._save();
  saveConfig();
  log("INFO", `Spoolman: toolhead ${tool + 1} → ${id === null ? "none" : `spool #${id}`}`);
  spoolmanJsonp(req, res, spoolTracker.status());
});

app.get("/api/bridge/spoolman/spools.js", async (req, res) => {
  try {
    const spools = await spoolTracker.client().listSpools();
    spoolmanJsonp(req, res, { spools: (spools || []).map(spoolman.summarizeSpool) });
  } catch (e) {
    spoolmanJsonp(req, res, { error: e.message });
  }
});

app.get("/api/bridge/spoolman/test.js", async (req, res) => {
  try {
    const url = req.query.url ? String(req.query.url).trim() : spoolTracker.config().url;
    const info = await new spoolman.SpoolmanClient(url).info();
    spoolmanJsonp(req, res, { ok: true, version: info && info.version });
  } catch (e) {
    spoolmanJsonp(req, res, { ok: false, error: e.message });
  }
});

// Re-match every toolhead to the spool matching what the printer reports as loaded
app.get("/api/bridge/spoolman/match.js", async (req, res) => {
  try {
    const r = await spoolTracker.syncFromPrinter(true);
    spoolmanJsonp(req, res, { ...spoolTracker.status(), changed: r.changed, loaded: r.loaded });
  } catch (e) {
    spoolmanJsonp(req, res, { error: e.message });
  }
});

app.get("/api/bridge/spoolman/clear_job.js", (req, res) => {
  spoolTracker.state.job = null;
  spoolTracker._save();
  spoolmanJsonp(req, res, spoolTracker.status());
});

// ─── G-code Convert Endpoints (BambuStudio → OrcaSlicer layout, gcode_convert.js) ───
// JSONP (.js) endpoints are reached through the WebUI's bridgeGET helper.
function errMsg(e) { return e.message || (e.cause && (e.cause.message || e.cause.code || String(e.cause))) || String(e); }

function sendJsonp(req, res, obj) {
  res.type("application/javascript");
  res.send(`${req.query.cb || "callback"}(${JSON.stringify(obj)});`);
}

app.get("/api/gcode/list.js", (req, res) => {
  try {
    sendJsonp(req, res, { ok: true, files: gcodeConvert.listGcodeFiles() });
  } catch (e) {
    sendJsonp(req, res, { ok: false, error: errMsg(e) });
  }
});

app.get("/api/gcode/read.js", (req, res) => {
  try {
    const gcodeName = req.query.gcode_name;
    if (!gcodeName) throw new Error("gcode_name parameter required");
    const gcodePath = gcodeConvert.getGcodePath(gcodeName);
    if (!gcodePath) throw new Error("G-code not found: " + gcodeName);
    const maxLines = Math.min(parseInt(req.query.max_lines, 10) || 500, 5000);
    const lines = fs.readFileSync(gcodePath, "utf-8").split("\n");
    sendJsonp(req, res, { ok: true, total_lines: lines.length, shown_lines: Math.min(maxLines, lines.length), content: lines.slice(0, maxLines).join("\n") });
  } catch (e) {
    sendJsonp(req, res, { ok: false, error: errMsg(e) });
  }
});

app.post("/api/gcode/upload", async (req, res) => {
  let file;
  try {
    const formidable = require("formidable");
    const form = new formidable.IncomingForm({ maxFileSize: 500 * 1024 * 1024 });
    const [, files] = await form.parse(req);
    file = files.gcode?.[0] || files.file?.[0];
    if (!file) return res.status(400).json({ error: "no_file" });
    const gcodeName = gcodeConvert.saveGcodeFile(file.originalFilename, fs.readFileSync(file.filepath));
    log("INFO", `G-code convert: uploaded ${gcodeName}`);
    res.json({ ok: true, gcode_name: gcodeName });
  } catch (e) {
    log("ERROR", `G-code convert upload error: ${errMsg(e)}`);
    res.status(500).json({ error: errMsg(e) });
  } finally {
    if (file) try { fs.unlinkSync(file.filepath); } catch (_) {}
  }
});

app.get("/api/gcode/convert.js", (req, res) => {
  try {
    const gcodeName = req.query.gcode_name;
    if (!gcodeName) throw new Error("gcode_name parameter required");
    const result = gcodeConvert.convertGcode(gcodeName);
    log("INFO", `G-code converted: ${gcodeName} → ${result.converted_gcode_name}`);
    sendJsonp(req, res, { ok: true, ...result });
  } catch (e) {
    log("ERROR", `G-code convert error: ${errMsg(e)}`);
    sendJsonp(req, res, { ok: false, error: errMsg(e) });
  }
});

app.get("/api/gcode/download", (req, res) => {
  const gcodeName = req.query.gcode_name;
  if (!gcodeName) return res.status(400).json({ ok: false, error: "gcode_name required" });
  const gcodePath = gcodeConvert.getGcodePath(gcodeName);
  if (!gcodePath) return res.status(404).json({ ok: false, error: "File not found" });
  res.download(gcodePath, gcodeName);
});

app.get("/api/gcode/upload_to_printer.js", async (req, res) => {
  try {
    if (!hasUpstreamTarget()) throw new Error("No printer configured");
    const gcodeName = req.query.gcode_name;
    const gcodePath = gcodeConvert.getGcodePath(gcodeName);
    if (!gcodePath) throw new Error("G-code not found: " + gcodeName);
    const FD = require("form-data");
    const formData = new FD();
    formData.append("file", fs.readFileSync(gcodePath), { filename: gcodeName });
    // No timeout for uploads: file size × network speed is uncontrollable (traps.md #148).
    const uploadUrl = `${getBaseUrl()}/server/files/upload`;
    const uploadResp = await fetch(uploadUrl, {
      method: "POST",
      headers: { ...moonrakerHeaders(), ...formData.getHeaders() },
      body: formData,
      agent: agentFor(uploadUrl),
    });
    const respData = await uploadResp.json();
    if (uploadResp.status !== 200 && uploadResp.status !== 201) {
      throw new Error(`Upload failed: ${uploadResp.status} ${JSON.stringify(respData)}`);
    }
    const uploadedPath = respData?.result?.item?.path || gcodeName;
    log("INFO", `G-code convert: uploaded to printer: ${uploadedPath}`);
    sendJsonp(req, res, { ok: true, path: uploadedPath });
  } catch (e) {
    log("ERROR", `G-code upload_to_printer error: ${errMsg(e)}`);
    sendJsonp(req, res, { ok: false, error: errMsg(e) });
  }
});

app.get("/api/gcode/open_folder.js", async (req, res) => {
  if (!requireLocal(req, res, "Opening the G-code folder")) return;
  const gcodeDir = gcodeConvert.GCODE_DIR();
  fs.mkdirSync(gcodeDir, { recursive: true });
  const err = await openPathExternally(gcodeDir);
  // Windows explorer returns a non-zero exit code even on success
  if (err && process.platform !== "win32") {
    log("WARN", `open_folder failed: ${err.message}`);
    return sendJsonp(req, res, { ok: false, error: err.message });
  }
  sendJsonp(req, res, { ok: true, path: gcodeDir });
});

app.post("/api/files/local", handleUploadWithConfirm);

function wcPath(req) {
  const p = req.params.path;
  return Array.isArray(p) ? p.join("/") : (p || "");
}

app.all("/api/{*path}", async (req, res) => {
  const p = wcPath(req);
  if (p.startsWith("bridge/")) return res.status(404).json({ error: "not_found" });
  return proxyToMoonraker(req, res, `/api/${p}`);
});

app.all("/access/{*path}", (req, res) => proxyToMoonraker(req, res, `/access/${wcPath(req)}`));

app.all("/server/{*path}", (req, res) => proxyToMoonraker(req, res, `/server/${wcPath(req)}`));
app.all("/printer/{*path}", (req, res) => proxyToMoonraker(req, res, `/printer/${wcPath(req)}`));
app.all("/machine/{*path}", (req, res) => proxyToMoonraker(req, res, `/machine/${wcPath(req)}`));

app.get("/webcam/{*path}", async (req, res) => {
  if (!hasUpstreamTarget()) return res.status(400).json({ error: "no_printer_configured" });
  const p = wcPath(req);
  const qs = req.url.includes("?") ? `?${req.url.split("?")[1]}` : "";
  const url = `${getBaseUrl()}/webcam/${p}${qs}`;
  try {
    const r = await fetchWithTimeout(url, { headers: moonrakerHeaders() }, 30000);
    // node-fetch auto-decompresses gzip/deflate, so the body we forward is
    // already decoded — forwarding upstream content-encoding/content-length
    // makes clients try to gunzip plain text (zlib "incorrect header check",
    // breaks cascade: Bridge A fetching from Bridge B). Strip both.
    const skipHeaders = ["transfer-encoding", "connection", "content-encoding", "content-length"];
    for (const [k, v] of r.headers.entries()) {
      if (!skipHeaders.includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    }
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    log("DEBUG", `Webcam proxy: /webcam/${p} → ${r.status} (streaming)`);
    res.status(r.status);
    if (!r.body) return res.end();
    pipeline(r.body, res, (err) => {
      if (err) {
        log("ERROR", `Webcam stream error /webcam/${p}: ${err.message}`);
        res.destroy();
      }
    });
    return;
  } catch (e) {
    log("ERROR", `Webcam proxy error: ${e.message}`);
    return res.status(502).json({ error: e.message });
  }
});

app.all("/{*path}", async (req, res) => {
  const p = wcPath(req);
  if (!hasUpstreamTarget()) return res.status(503).json({ error: "no_printer_configured" });
  log("DEBUG", `Catch-all proxy: ${req.method} /${p}`);
  return proxyToMoonraker(req, res, `/${p}`);
});

function renderSetupPage() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>BambuStudio Bridge</title>
<style>*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;background:#1a1a2e;color:#e0e0e0;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0}.card{background:#16213e;border-radius:16px;padding:40px;max-width:520px;width:90%;box-shadow:0 8px 32px rgba(0,0,0,.3)}h1{color:#0f8bff;margin:0 0 8px;font-size:24px}.subtitle{color:#ff9800;margin:0 0 20px;font-size:14px}.scan-section{text-align:center;margin-bottom:24px}.scan-btn{padding:14px 32px;border:none;border-radius:12px;background:#0f8bff;color:#fff;font-size:16px;font-weight:600;cursor:pointer;transition:all .2s;display:inline-flex;align-items:center;gap:8px}.scan-btn:hover{background:#0a6fd6;transform:scale(1.02)}.scan-btn:disabled{opacity:.5;cursor:not-allowed;transform:none}.scan-result{margin-top:16px;font-size:13px;padding:10px 12px;border-radius:8px;display:none}.scan-result.found{display:block;background:#0a2e1a;border:1px solid #1a5c3a;color:#4caf50}.scan-result.none{display:block;background:#2e1a0a;border:1px solid #5c3a1a;color:#ff9800}.scan-result.error{display:block;background:#2e0a0a;border:1px solid #5c1a1a;color:#f44336}.printer-item{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:6px;cursor:pointer;transition:all .15s;margin-top:6px}.printer-item:hover{background:rgba(15,139,255,.1)}.printer-item .p-ip{font-weight:600;color:#0f8bff}.printer-item .p-name{color:#888;font-size:12px}.divider{display:flex;align-items:center;gap:12px;margin:20px 0;color:#555;font-size:13px}.divider::before,.divider::after{content:'';flex:1;height:1px;background:#333}label{display:block;margin-bottom:4px;font-size:13px;color:#aaa}input{width:100%;padding:10px 12px;border:1px solid #333;border-radius:8px;background:#0d1117;color:#e0e0e0;font-size:14px;box-sizing:border-box;margin-bottom:12px}input:focus{outline:none;border-color:#0f8bff}.ip-row{display:flex;gap:8px;margin-bottom:12px}.ip-row input{flex:1;margin-bottom:0}button[type=submit]{width:100%;padding:12px;border:none;border-radius:8px;background:#0f8bff;color:#fff;font-size:15px;font-weight:600;cursor:pointer;transition:all .2s}button[type=submit]:hover{background:#0a6fd6}.hint{color:#555;font-size:12px;margin-top:16px;line-height:1.5}.hint code{background:#0d1117;padding:2px 6px;border-radius:4px;color:#888}</style></head><body>
<div class="card"><h1>&#x1F50C; BambuStudio Bridge</h1><p class="subtitle">No printer on this network — connect directly, or through a Bridge at home.</p>
<div class="scan-section"><button class="scan-btn" id="scanBtn" onclick="scanPrinters()">&#x1F50D; Scan Network</button><div class="scan-result" id="scanResult"></div></div>
<div class="divider">or enter manually</div>
<form id="setup"><label>Printer IP Address</label><div class="ip-row"><input id="host" placeholder="192.168.1.12"></div><label>Moonraker Port</label><input id="port" value="80" type="number"><label>API Key (optional)</label><input id="apikey" placeholder="Leave empty if trusted_clients is configured"><button type="submit">Connect</button></form>
<div class="divider">or connect to a remote Bridge</div>
<form id="setupRemote"><label>Remote Bridge URL <span style="color:#555">(away from home, via Tailscale)</span></label><input id="upstream" placeholder="https://home-pc.tailxxxx.ts.net"><button type="submit">Connect</button></form>
<p class="hint">Tip: Make sure your printer is powered on and connected to the same network. Add <code>trusted_clients: 192.168.0.0/16</code> to your <code>moonraker.conf</code> [authorization] section to skip API Key.<br>Remote Bridge: on your <b>home</b> PC run <code>tailscale serve --bg http://127.0.0.1:13628</code>, then paste its URL here — this PC talks to your printer through it.</p></div>
<script>function escHtml(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}function scanPrinters(){var btn=document.getElementById('scanBtn');var result=document.getElementById('scanResult');btn.disabled=true;btn.innerHTML='\\u23F3 Scanning...';result.className='scan-result';result.style.display='none';fetch('/api/bridge/scan?timeout=5').then(function(r){return r.json()}).then(function(d){btn.disabled=false;btn.innerHTML='\\uD83D\\uDD0D Scan Network';if(d.error){result.className='scan-result error';result.style.display='block';result.textContent='Scan error: '+d.error;return;}var printers=d.printers||[];if(printers.length===0){result.className='scan-result none';result.style.display='block';result.textContent='No Snapmaker printers found on your network.';return;}if(printers.length===1){var p=printers[0];document.getElementById('host').value=p.ip;result.className='scan-result found';result.style.display='block';result.innerHTML='Found: <b>'+escHtml(p.name)+'</b> at <b>'+escHtml(p.ip)+'</b>. Click Connect below.';}else{var html='Found '+printers.length+' printers (click to select):<br>';printers.forEach(function(p){html+='<div class="printer-item" data-ip="'+escHtml(p.ip)+'"><span class="p-name">'+escHtml(p.name)+'</span> <span class="p-ip">'+escHtml(p.ip)+'</span></div>';});result.className='scan-result found';result.style.display='block';result.innerHTML=html;result.querySelectorAll('.printer-item').forEach(function(el){el.onclick=function(){document.getElementById('host').value=el.dataset.ip;};});}}).catch(function(e){btn.disabled=false;btn.innerHTML='\\uD83D\\uDD0D Scan Network';result.className='scan-result error';result.style.display='block';result.textContent='Scan failed: '+e.message;});}document.getElementById('setup').onsubmit=function(e){e.preventDefault();var h=document.getElementById('host').value;var p=document.getElementById('port').value||'80';var k=document.getElementById('apikey').value;window.location.href='/?host='+encodeURIComponent(h)+'&port='+p+'&apikey='+encodeURIComponent(k);};document.getElementById('setupRemote').onsubmit=function(e){e.preventDefault();var u=document.getElementById('upstream').value.trim().replace(/\\/+$/,'');if(!u){document.getElementById('upstream').style.borderColor='#f44336';return;}if(!/^https?:\\/\\//.test(u)){u='https://'+u;}window.location.href='/?upstream='+encodeURIComponent(u);};</script></body></html>`;
}

function renderFallbackPage() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>BambuStudio Bridge</title>
<style>body{font-family:system-ui,sans-serif;background:#1a1a2e;color:#e0e0e0;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0}.card{background:#16213e;border-radius:16px;padding:40px;max-width:480px;width:90%;box-shadow:0 8px 32px rgba(0,0,0,.3)}h1{color:#0f8bff;margin:0 0 8px;font-size:24px}.info{color:#888;margin:0 0 16px;font-size:14px}a{color:#0f8bff}</style></head><body>
<div class="card"><h1>&#x1F50C; BambuStudio Bridge</h1><p class="info">Connected to <b>${escapeHtml(getBaseUrl())}</b></p><p class="info">Fluidd frontend not found. Access printer directly:<br><a href="${escapeHtml(getBaseUrl())}">${escapeHtml(getBaseUrl())}</a></p></div></body></html>`;
}

const server = http.createServer(app);

// Same Host/Origin policy as HTTP: a page on another site must not be able to
// open this socket and send printer.gcode.script.
const verifyClient = wsVerifyClient(() => printerConfig.allowedHosts, log);
const wss = new WebSocketServer({ server, path: "/websocket", verifyClient });

function handleWsConnection(ws) {
  bridgeWsClients.add(ws);
  log("DEBUG", `WS client connected, total=${bridgeWsClients.size}`);

  if (!hasUpstreamTarget()) {
    ws.close(4001, "no_printer_configured");
    return;
  }

  const moonrakerUrl = getWsUrl();
  let moonrakerWs;
  const pendingMsgs = [];

  try {
    moonrakerWs = new WebSocket(moonrakerUrl);
  } catch (e) {
    log("ERROR", `WS connect to Moonraker failed: ${e.message}`);
    ws.close(4002, e.message);
    return;
  }

  // v5.47.0: keepalive ping — idle WebSocket/TCP paths through Tailscale or
  // NAT middleboxes get dropped after minutes of silence; the next device-
  // panel update then stalls until the client reconnects. A 30s protocol
  // ping keeps the hop (Bridge A→B or B→Moonraker) permanently warm.
  // BambuStudio's own WebView WebSocket cannot send pings, but its hop to
  // this Bridge is localhost, which has no NAT problem.
  const wsPingTimer = setInterval(() => {
    if (moonrakerWs.readyState === WebSocket.OPEN) {
      try { moonrakerWs.ping(); } catch (_) { /* socket dying; close handler cleans up */ }
    }
  }, 30000);
  const stopPing = () => clearInterval(wsPingTimer);
  moonrakerWs.on("close", stopPing);
  moonrakerWs.on("error", stopPing);

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      log("DEBUG", `WS client→Moonraker: ${msg.method || msg.id || "unknown"}`);
    } catch (_) {}
    if (moonrakerWs.readyState === WebSocket.OPEN) {
      moonrakerWs.send(data);
    } else if (moonrakerWs.readyState === WebSocket.CONNECTING) {
      pendingMsgs.push(data);
      log("DEBUG", `WS queued pending msg (queue=${pendingMsgs.length})`);
    } else {
      log("WARN", `WS client msg dropped: Moonraker state=${moonrakerWs.readyState}`);
    }
  });

  moonrakerWs.on("open", () => {
    log("INFO", `WS Moonraker connected, flushing ${pendingMsgs.length} pending msgs`);
    for (const msg of pendingMsgs) {
      if (moonrakerWs.readyState === WebSocket.OPEN) moonrakerWs.send(msg);
    }
    pendingMsgs.length = 0;
  });

  moonrakerWs.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.result) log("DEBUG", `WS Moonraker→client: result id=${msg.id}`);
      else if (msg.error) log("WARN", `WS Moonraker→client: error id=${msg.id} ${msg.error.message || ""}`);
      else if (msg.method) log("DEBUG", `WS Moonraker→client: notify ${msg.method}`);
    } catch (_) {}
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });

  moonrakerWs.on("close", (code, reason) => {
    log("WARN", `WS Moonraker closed: code=${code} reason=${reason || ""}`);
    if (ws.readyState === WebSocket.OPEN) ws.close(code, reason || "");
  });

  moonrakerWs.on("error", (err) => {
    log("ERROR", `WS Moonraker error: ${err.message}`);
    if (ws.readyState === WebSocket.OPEN) ws.close(4003, "moonraker_ws_error");
  });

  ws.on("close", () => {
    bridgeWsClients.delete(ws);
    log("DEBUG", `WS client disconnected, total=${bridgeWsClients.size}`);
    if (moonrakerWs.readyState === WebSocket.OPEN || moonrakerWs.readyState === WebSocket.CONNECTING) {
      moonrakerWs.close();
    }
  });

  ws.on("error", (err) => {
    log("ERROR", `WS client error: ${err.message}`);
    bridgeWsClients.delete(ws);
  });
}

wss.on("connection", handleWsConnection);

loadConfig();
// Existing installs keep their converted files in the old ai-lab/gcode folder.
gcodeConvert.setDataDir(path.join(APPDATA_DIR, "ai-lab"));
gcodeConvert.setLogFn(log);
if (spoolTracker.config().enabled) {
  spoolTracker.start();
  log("INFO", `Spoolman tracking enabled → ${spoolTracker.config().url}`);
}
log("INFO", `BambuStudio Bridge v${BRIDGE_VERSION} starting on port ${DEFAULT_PORT}`);
// Look for a new release shortly after start and every 6 hours (About shows a dot)
setTimeout(() => updater.check().catch(() => {}), 20000).unref();
setInterval(() => updater.check().catch(() => {}), 6 * 60 * 60 * 1000).unref();
if (printerConfig.upstream) log("INFO", `Cascade mode: forwarding to upstream bridge ${printerConfig.upstream}`);
log("INFO", `Web dir: ${WEB_DIR}`);
log("INFO", `Config: ${CONFIG_FILE}`);

async function autoDetectPrinter() {
  if (hasUpstreamTarget()) return;
  log("INFO", "No printer configured, starting auto-detection...");
  try {
    const { Bonjour } = require("bonjour-service");
    const bonjour = new Bonjour();
    const found = [];
    return new Promise((resolve) => {
      const browser = bonjour.find({ type: "snapmaker" }, (service) => {
        const ip = service.addresses?.[0] || service.referer?.address || "";
        if (ip) {
          found.push({ name: service.name, ip });
          log("INFO", `Found printer: ${service.name} at ${ip} (mDNS port ${service.port}, using HTTP port 80)`);
        }
      });
      setTimeout(() => {
        browser.stop();
        bonjour.destroy();
        if (found.length > 0) {
          printerConfig.host = found[0].ip;
          printerConfig.port = 80;
          printerConfig.mode = "webui";
          saveConfig();
          log("INFO", `Auto-detected printer: ${found[0].ip}:80`);
        } else {
          log("INFO", "No printer found via mDNS auto-detection");
        }
        resolve();
      }, 5000);
    });
  } catch (e) {
    log("WARN", `mDNS auto-detection unavailable: ${e.message}`);
  }
}

// Resolve the effective listen address from the bind preference (v5.44.0):
// "127.0.0.1" (default, local only) | "tailnet" (Tailscale interface + a
// loopback listener so local BambuStudio keeps working) | "0.0.0.0" (all
// interfaces). Falls back to loopback when "tailnet" is requested but no
// Tailscale interface is present.
const bindPref = printerConfig.bind || "127.0.0.1";
let listenHost = bindPref;
if (bindPref === "tailnet") {
  const tsIP = detectTailscaleIP();
  if (tsIP) {
    listenHost = tsIP;
  } else {
    listenHost = "127.0.0.1";
    log("WARN", "bind=tailnet but no Tailscale interface found — falling back to 127.0.0.1");
  }
}

server.listen(DEFAULT_PORT, listenHost, async () => {
  log("INFO", `Server listening on http://${listenHost}:${DEFAULT_PORT} (bind=${bindPref})`);
  if (listenHost !== "127.0.0.1" && listenHost !== "0.0.0.0") {
    const info = await getTailscaleInfo();
    if (info) log("INFO", `Tailscale remote URL: http://${info.ip}:${DEFAULT_PORT}` + (info.dns_name ? ` (MagicDNS: http://${info.dns_name}:${DEFAULT_PORT})` : ""));
  }
  await autoDetectPrinter();
});

// bind=tailnet: keep serving loopback too, so the local BambuStudio
// (print_host = http://127.0.0.1:13628) continues to work unchanged.
if (listenHost !== "127.0.0.1" && listenHost !== "0.0.0.0") {
  const loopbackServer = http.createServer(app);
  const wssLoopback = new WebSocketServer({ server: loopbackServer, path: "/websocket", verifyClient });
  wssLoopback.on("connection", handleWsConnection);
  loopbackServer.listen(DEFAULT_PORT, "127.0.0.1", () => {
    log("INFO", `Loopback listener on http://127.0.0.1:${DEFAULT_PORT} (local access)`);
  });
}
