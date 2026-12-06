#!/usr/bin/env node
/**
 * Interactive setup for the BambuStudio Bridge.
 *
 * Run by install.bat / install.sh / reinstall after the Bridge files are in
 * place, and on its own any time via configure.bat / configure.sh:
 *
 *   node setup-wizard.js                 # full wizard
 *   node setup-wizard.js --section spoolman   # one section: printer | spoolman | remote
 *   node setup-wizard.js --config-dir DIR     # non-default config folder
 *
 * Every question shows the current value; pressing Enter keeps it, so
 * re-running the wizard (or reinstalling) never loses settings. When stdin is
 * not an interactive terminal it exits without changing anything.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

let fetch;
try { fetch = require("node-fetch"); } catch (_) { fetch = globalThis.fetch; }

// ─── Config location (same rules as server.js) ───
function defaultConfigDir() {
  if (process.env.BRIDGE_CONFIG_DIR) return process.env.BRIDGE_CONFIG_DIR;
  const base = process.platform === "win32"
    ? (process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"));
  return path.join(base, "BambuStudio-Bridge");
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const CONFIG_DIR = argValue("--config-dir") || defaultConfigDir();
const CONFIG_FILE = path.join(CONFIG_DIR, "bridge_config.json");
const SECTION = argValue("--section");

// ─── Console helpers ───
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const cyan = paint("36"), green = paint("32"), yellow = paint("33"), red = paint("31"), dim = paint("90"), bold = paint("1");

let rl;
function ask(question, def) {
  const suffix = def !== undefined && def !== "" ? dim(` [${def}]`) : "";
  return new Promise((resolve) => {
    rl.question(`  ${question}${suffix}: `, (answer) => {
      const a = answer.trim();
      resolve(a === "" && def !== undefined ? String(def) : a);
    });
  });
}

async function askYesNo(question, defYes) {
  for (;;) {
    const a = (await ask(`${question} (${defYes ? "Y/n" : "y/N"})`)).toLowerCase();
    if (a === "") return defYes;
    if (["y", "yes"].includes(a)) return true;
    if (["n", "no"].includes(a)) return false;
  }
}

async function askChoice(question, options, defIndex) {
  options.forEach((o, i) => console.log(`    ${bold(i + 1)}) ${o}`));
  for (;;) {
    const a = await ask(question, defIndex + 1);
    const n = parseInt(a, 10);
    if (n >= 1 && n <= options.length) return n - 1;
    console.log(yellow(`    Please enter a number from 1 to ${options.length}.`));
  }
}

function heading(step, total, title) {
  console.log("");
  console.log(cyan(`  ── Step ${step}/${total}: ${title} ──`));
}

async function getJson(url, headers = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers, signal: controller.signal });
    let body = null;
    try { body = await r.json(); } catch (_) {}
    return { status: r.status, ok: r.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Config I/O ───
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8").replace(/^﻿/, ""));
  } catch (e) {
    console.log(yellow(`  [!] Could not read ${CONFIG_FILE}: ${e.message} — starting fresh.`));
  }
  return {};
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
}

// ─── Step: printer connection ───
function scanPrinters(seconds = 5) {
  return new Promise((resolve) => {
    let Bonjour;
    try { ({ Bonjour } = require("bonjour-service")); } catch (_) { return resolve(null); }
    const bonjour = new Bonjour();
    const found = new Map();
    const browser = bonjour.find({ type: "snapmaker" }, (svc) => {
      const ip = (svc.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || (svc.referer && svc.referer.address);
      if (ip) found.set(ip, svc.name || "Snapmaker printer");
    });
    setTimeout(() => {
      try { browser.stop(); bonjour.destroy(); } catch (_) {}
      resolve([...found].map(([ip, name]) => ({ ip, name })));
    }, seconds * 1000);
  });
}

async function testPrinter(host, port, apikey) {
  const headers = apikey ? { "X-API-Key": apikey } : {};
  try {
    const r = await getJson(`http://${host}:${port}/server/info`, headers);
    if (r.ok) return { ok: true, detail: r.body && r.body.result && r.body.result.moonraker_version };
    if (r.status === 401 || r.status === 403) return { ok: false, auth: true };
    return { ok: false, error: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, error: e.name === "AbortError" ? "no response (timed out)" : e.message };
  }
}

async function stepPrinter(cfg, n, total) {
  heading(n, total, "Printer connection");
  const current = cfg.upstream ? `remote Bridge ${cfg.upstream}` : cfg.host ? `printer at ${cfg.host}:${cfg.port || 80}` : "not set (the Bridge will auto-detect on start)";
  console.log(`  Current: ${bold(current)}`);
  const choice = await askChoice("How should the Bridge reach your Snapmaker U1?", [
    "Search my network for the printer (recommended)",
    "Enter the printer's IP address",
    "Use another Bridge over Tailscale (when this PC is away from home)",
    cfg.host || cfg.upstream ? "Keep the current setting" : "Skip — auto-detect when the Bridge starts",
  ], cfg.host || cfg.upstream ? 3 : 0);

  if (choice === 3) return;

  if (choice === 2) {
    for (;;) {
      let url = (await ask("Home Bridge URL, e.g. https://home-pc.tailxxxx.ts.net", cfg.upstream || "")).replace(/\/+$/, "");
      if (!url) return;
      if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
      process.stdout.write(dim("    Testing… "));
      let ok = false;
      try { ok = (await getJson(`${url}/server/info`, {}, 8000)).ok; } catch (_) {}
      console.log(ok ? green("reachable") : yellow("not reachable right now"));
      if (ok || !(await askYesNo("Try a different URL?", true))) {
        cfg.upstream = url;
        console.log(green(`  ✓ Will connect through ${url}`));
        return;
      }
    }
  }

  let host = cfg.host || "";
  if (choice === 0) {
    process.stdout.write(dim("    Searching for 5 seconds… "));
    const printers = await scanPrinters(5);
    if (printers === null) {
      console.log(yellow("search unavailable (npm dependencies missing)"));
    } else if (!printers.length) {
      console.log(yellow("none found"));
      console.log(dim("    Make sure the printer is on and on the same network as this computer."));
    } else {
      console.log(green(`found ${printers.length}`));
      if (printers.length === 1) {
        host = printers[0].ip;
        console.log(`    Using ${bold(printers[0].name)} at ${host}`);
      } else {
        const i = await askChoice("Which printer?", printers.map((p) => `${p.name} — ${p.ip}`), 0);
        host = printers[i].ip;
      }
    }
  }
  if (choice === 1 || !host) {
    host = await ask("Printer IP address (shown on the U1 screen under Settings → Network)", host);
    if (!host) { console.log(dim("  Skipped — the Bridge will try to auto-detect the printer.")); return; }
  }

  const port = parseInt(await ask("Port", cfg.host === host && cfg.port ? cfg.port : 80), 10) || 80;
  let apikey = cfg.host === host ? cfg.apikey || "" : "";
  for (let attempt = 0; attempt < 3; attempt++) {
    process.stdout.write(dim(`    Testing ${host}:${port}… `));
    const t = await testPrinter(host, port, apikey);
    if (t.ok) {
      console.log(green(`connected${t.detail ? ` (Moonraker ${t.detail})` : ""}`));
      break;
    }
    if (t.auth) {
      console.log(yellow("the printer wants an API key"));
      apikey = await ask("Moonraker API key", apikey);
      continue;
    }
    console.log(yellow(t.error));
    if (!(await askYesNo("Save this address anyway?", true))) return stepPrinter(cfg, n, total);
    break;
  }
  Object.assign(cfg, { host, port, apikey, upstream: "" });
  console.log(green(`  ✓ Printer set to ${host}:${port}`));
}

// ─── Step: Spoolman ───
async function stepSpoolman(cfg, n, total) {
  heading(n, total, "Spoolman filament tracking (optional)");
  console.log(dim("  Records the filament each toolhead uses in your Spoolman server when a print ends."));
  const sp = cfg.spoolman = { enabled: false, url: "", tools: {}, autoTrack: true, ...(cfg.spoolman || {}) };
  if (!(await askYesNo("Use Spoolman?", !!sp.enabled))) {
    sp.enabled = false;
    console.log(dim("  Spoolman off. You can turn it on later from the Spools page in the WebUI."));
    return;
  }

  let spools = null;
  for (;;) {
    let url = (await ask("Spoolman URL, e.g. http://192.168.1.50:7912", sp.url)).replace(/\/+$/, "");
    if (url && !/^https?:\/\//i.test(url)) url = `http://${url}`;
    if (!url) { sp.enabled = false; return; }
    process.stdout.write(dim("    Testing… "));
    try {
      const info = await getJson(`${url}/api/v1/info`);
      if (!info.ok) throw new Error(`HTTP ${info.status}`);
      const list = await getJson(`${url}/api/v1/spool?allow_archived=false`);
      spools = Array.isArray(list.body) ? list.body : [];
      console.log(green(`connected (Spoolman ${(info.body && info.body.version) || "?"}, ${spools.length} spools)`));
      sp.url = url;
      break;
    } catch (e) {
      console.log(yellow(e.name === "AbortError" ? "no response" : e.message));
      if (!(await askYesNo("Try a different URL?", true))) { sp.url = url; break; }
    }
  }
  sp.enabled = true;

  if (spools && spools.length) {
    console.log("");
    console.log("  Which spool is on each toolhead? Enter the spool number, or press Enter to leave it.");
    for (const s of spools.slice(0, 40)) {
      const f = s.filament || {};
      const label = [f.vendor && f.vendor.name, f.material, f.name].filter(Boolean).join(" ");
      const left = typeof s.remaining_weight === "number" ? `, ${Math.round(s.remaining_weight)} g left` : "";
      console.log(dim(`    #${s.id}  ${label}${left}`));
    }
    if (spools.length > 40) console.log(dim(`    … and ${spools.length - 40} more (use the Spools page to see all)`));
    const ids = new Set(spools.map((s) => String(s.id)));
    for (let t = 0; t < 4; t++) {
      for (;;) {
        const a = (await ask(`Toolhead ${t + 1} spool #`, sp.tools[t] || "")).replace(/^#/, "");
        if (a === "" || a === "-") { if (a === "-") delete sp.tools[t]; break; }
        if (ids.has(a)) { sp.tools[t] = Number(a); break; }
        console.log(yellow("    No spool with that number (type - to clear)."));
      }
    }
  }
  sp.autoTrack = await askYesNo("Also track prints started from the printer screen or the Snapmaker app?", sp.autoTrack !== false);
  console.log(green("  ✓ Spoolman tracking on"));
}

// ─── Step: remote access ───
async function stepRemote(cfg, n, total) {
  heading(n, total, "Access from other devices");
  const binds = ["127.0.0.1", "tailnet", "0.0.0.0"];
  const cur = Math.max(0, binds.indexOf(cfg.bind || "127.0.0.1"));
  const i = await askChoice("Who can open this Bridge?", [
    "Only this computer (recommended)",
    "This computer + my Tailscale devices (for printing from away)",
    "Any device on my network (not recommended — no password)",
  ], cur);
  cfg.bind = binds[i];
  if (i === 1) {
    console.log(dim("  Tip: on this PC you can instead run  tailscale serve --bg http://127.0.0.1:13628"));
    console.log(dim("  which gives HTTPS and needs no firewall change (see README → Remote Printing)."));
  }
}

// ─── Helper commands for the graphical installer (JSON on stdout) ───
//   --scan                         → [{ ip, name }]
//   --test-printer HOST PORT [KEY] → { ok, auth?, detail?, error? }
//   --test-bridge URL              → { ok }
//   --test-spoolman URL            → { ok, version, spools: [{ id, label }] } | { ok: false, error }
//   --show-config                  → current bridge_config.json
//   --merge-config FILE            → merge a JSON patch into bridge_config.json
//   add --out FILE to write the JSON to a file instead of stdout
async function helperCommand() {
  const a = process.argv;
  // --out FILE writes the JSON to a file (the GUI runs node without a console).
  const outFile = argValue("--out");
  const out = (o) => {
    const text = JSON.stringify(o) + "\n";
    if (outFile) fs.writeFileSync(outFile, text, "utf-8");
    else process.stdout.write(text);
  };
  if (a.includes("--show-config")) {
    out(loadConfig());
    return true;
  }
  if (a.includes("--merge-config")) {
    // Apply settings chosen in the GUI: top-level keys replace, spoolman is merged.
    const patch = JSON.parse(fs.readFileSync(argValue("--merge-config"), "utf-8").replace(/^\uFEFF/, ""));
    const cfg = loadConfig();
    for (const [k, v] of Object.entries(patch)) {
      if (k === "spoolman" && v && typeof v === "object") cfg.spoolman = { ...(cfg.spoolman || {}), ...v };
      else cfg[k] = v;
    }
    saveConfig(cfg);
    out({ ok: true, file: CONFIG_FILE });
    return true;
  }
  if (a.includes("--scan")) {
    out((await scanPrinters(5)) || []);
    return true;
  }
  if (a.includes("--test-printer")) {
    const i = a.indexOf("--test-printer");
    out(await testPrinter(a[i + 1], parseInt(a[i + 2], 10) || 80, a[i + 3] || ""));
    return true;
  }
  if (a.includes("--test-bridge")) {
    try { out({ ok: (await getJson(`${argValue("--test-bridge").replace(/\/+$/, "")}/server/info`, {}, 8000)).ok }); }
    catch (e) { out({ ok: false, error: e.message }); }
    return true;
  }
  if (a.includes("--test-spoolman")) {
    const url = String(argValue("--test-spoolman") || "").replace(/\/+$/, "");
    try {
      const info = await getJson(`${url}/api/v1/info`);
      if (!info.ok) throw new Error(`HTTP ${info.status}`);
      const list = await getJson(`${url}/api/v1/spool?allow_archived=false`);
      const spools = (Array.isArray(list.body) ? list.body : []).map((s) => {
        const f = s.filament || {};
        const label = [f.vendor && f.vendor.name, f.material, f.name].filter(Boolean).join(" ") || `Spool ${s.id}`;
        const left = typeof s.remaining_weight === "number" ? ` (${Math.round(s.remaining_weight)} g left)` : "";
        return { id: s.id, label: `#${s.id}  ${label}${left}` };
      });
      out({ ok: true, version: info.body && info.body.version, spools });
    } catch (e) {
      out({ ok: false, error: e.name === "AbortError" ? "no response" : e.message });
    }
    return true;
  }
  return false;
}

// ─── Main ───
async function main() {
  if (await helperCommand()) return;
  if (!process.stdin.isTTY) {
    console.log("  Setup skipped (not an interactive terminal). Run configure.bat / configure.sh later.");
    return;
  }
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => { console.log(yellow("\n  Setup cancelled — nothing was changed.")); process.exit(130); });

  const cfg = loadConfig();
  console.log("");
  console.log(bold("  BambuStudio Bridge setup"));
  console.log(dim(`  Settings file: ${CONFIG_FILE}`));
  console.log(dim("  Press Enter to accept the value in [brackets]. Ctrl+C cancels without saving."));

  const steps = [
    ["printer", stepPrinter],
    ["spoolman", stepSpoolman],
    ["remote", stepRemote],
  ].filter(([name]) => !SECTION || SECTION === name);
  if (!steps.length) {
    console.log(red(`  Unknown --section "${SECTION}". Use printer, spoolman or remote.`));
    process.exitCode = 2;
    rl.close();
    return;
  }

  for (let i = 0; i < steps.length; i++) await steps[i][1](cfg, i + 1, steps.length);

  console.log("");
  console.log(cyan("  ── Summary ──"));
  console.log(`  Printer:   ${cfg.upstream ? `via ${cfg.upstream}` : cfg.host ? `${cfg.host}:${cfg.port || 80}${cfg.apikey ? " (API key set)" : ""}` : "auto-detect"}`);
  const sp = cfg.spoolman || {};
  const tools = Object.entries(sp.tools || {}).map(([t, id]) => `T${Number(t) + 1}→#${id}`).join(" ");
  console.log(`  Spoolman:  ${sp.enabled ? `${sp.url}${tools ? `  (${tools})` : ""}` : "off"}`);
  console.log(`  Access:    ${{ "127.0.0.1": "this computer only", tailnet: "this computer + Tailscale", "0.0.0.0": "whole network" }[cfg.bind || "127.0.0.1"]}`);
  console.log("");

  if (await askYesNo("Save these settings?", true)) {
    saveConfig(cfg);
    console.log(green("  ✓ Saved. The Bridge picks up the changes when it (re)starts."));
  } else {
    console.log(yellow("  Not saved."));
  }
  rl.close();
}

main().catch((e) => {
  console.error(red(`  Setup failed: ${e.message}`));
  process.exitCode = 1;
  if (rl) rl.close();
});
