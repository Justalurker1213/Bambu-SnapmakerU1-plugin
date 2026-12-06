"use strict";
/**
 * Self-update (About → Check for updates / Update now).
 *
 * 1. check(): list the GitHub releases of this fork and pick the newest one
 *    that has the release ZIP attached. The version comes from the ZIP's file
 *    name (Snapmaker-U1-BambuStudio-v<version>.zip), not the tag: tags have been
 *    inconsistent (5.51.1 shipped the 5.52.1 ZIP) and a release without its ZIP
 *    (workflow still running) is skipped.
 * 2. start(): download the ZIP, check its size and SHA-256 against what GitHub
 *    reports, unpack it into <config dir>/update/<version>/ and check the
 *    package's own version.
 * 3. Hand off to a helper that outlives this process (the Bridge is replaced):
 *    - Windows: update-helper.ps1, started elevated (UAC prompt). It waits for
 *      BambuStudio to close, then runs the new install.ps1 -Unattended, which
 *      updates profiles and the Bridge, keeps settings, and restarts the Bridge.
 *    - Linux: update-helper.sh, outside the Bridge's systemd unit (systemd-run),
 *      swaps the Bridge folder in place, restarts it and rolls back if the new
 *      one doesn't come up. Printer profiles are left alone (they may need sudo).
 *    The helper reports through <config dir>/update/status.json.
 *
 * See traps.md #169.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const REPO = "Justalurker1213/Bambu-SnapmakerU1-plugin";
const ASSET_RE = /^Snapmaker-U1-BambuStudio-v(\d+\.\d+\.\d+)\.zip$/;
const CHECK_CACHE_MS = 30 * 60 * 1000;
const FORCE_MIN_MS = 10 * 1000;
const HELPER_STATES = new Set(["launching", "waiting", "installing", "restarting", "done", "failed"]);

// ── Versions ─────────────────────────────────────────────────────────────────

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 1 if a > b, -1 if a < b, 0 if equal. Unparseable versions sort lowest. */
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/**
 * Newest published (not draft, not pre-release) release that has the ZIP.
 * @param {object[]} releases - GitHub "list releases" response
 */
function pickLatestRelease(releases) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft || r.prerelease) continue;
    for (const a of r.assets || []) {
      const m = ASSET_RE.exec(a && a.name);
      if (!m) continue;
      if (a.state && a.state !== "uploaded") continue;
      if (best && compareVersions(m[1], best.version) <= 0) continue;
      const digest = /^sha256:([0-9a-f]{64})$/i.exec(a.digest || "");
      best = {
        version: m[1],
        tag: r.tag_name || "",
        name: r.name || "",
        notes: String(r.body || "").slice(0, 8000),
        url: r.html_url || `https://github.com/${REPO}/releases`,
        publishedAt: r.published_at || "",
        asset: {
          name: a.name,
          url: a.browser_download_url,
          size: Number(a.size) || 0,
          sha256: digest ? digest[1].toLowerCase() : "",
        },
      };
    }
  }
  return best;
}

// ── ZIP ──────────────────────────────────────────────────────────────────────

/** Relative path inside the archive, or null if it would escape destDir. */
function safeEntryPath(name) {
  const n = String(name).replace(/\\/g, "/");
  if (!n || n.startsWith("/") || /^[a-zA-Z]:/.test(n) || n.includes("\0")) return null;
  const parts = n.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) return null;
  return parts.join("/");
}

/**
 * Unpack a ZIP buffer (stored or deflated entries, as made by `zip`) into
 * destDir. Keeps the Unix executable bit. Rejects entries that would land
 * outside destDir. Returns the list of written files.
 */
function extractZip(buf, destDir) {
  const EOCD = 0x06054b50, CEN = 0x02014b50, LOC = 0x04034b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a ZIP file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  const written = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) throw new Error("corrupt ZIP directory");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const attrs = buf.readUInt32LE(p + 38);
    const loc = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;

    const rel = safeEntryPath(name);
    if (rel === null) throw new Error(`unsafe path in ZIP: ${name}`);
    if (!rel) continue;
    const out = path.join(root, rel);
    if (out !== root && !out.startsWith(root + path.sep)) throw new Error(`unsafe path in ZIP: ${name}`);
    if (name.endsWith("/")) { fs.mkdirSync(out, { recursive: true }); continue; }

    if (buf.readUInt32LE(loc) !== LOC) throw new Error(`corrupt ZIP entry: ${name}`);
    const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`unsupported ZIP compression ${method} for ${name}`);
    if (data.length !== usize) throw new Error(`size mismatch in ZIP for ${name}`);

    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    const mode = (attrs >>> 16) & 0o777;
    if (madeBy === 3 && mode & 0o100) { try { fs.chmodSync(out, 0o755); } catch (_) { /* Windows */ } }
    written.push(rel);
  }
  return written;
}

// ── Updater ──────────────────────────────────────────────────────────────────

class Updater {
  /**
   * @param {object} o
   * @param {string} o.currentVersion
   * @param {string} o.bridgeDir   - folder server.js runs from
   * @param {string} o.configDir   - %APPDATA%/BambuStudio-Bridge or ~/.config/BambuStudio-Bridge
   * @param {Function} o.fetch     - node-fetch compatible
   * @param {Function} o.launch    - (plan) => Promise<void>, starts the helper (see server.js)
   * @param {Function} [o.log]
   * @param {string} [o.platform]
   * @param {Function} [o.now]
   */
  constructor(o) {
    this.currentVersion = o.currentVersion;
    this.bridgeDir = path.resolve(o.bridgeDir);
    this.configDir = o.configDir;
    this.fetch = o.fetch;
    this.launch = o.launch;
    this.log = o.log || (() => {});
    this.platform = o.platform || process.platform;
    this.now = o.now || Date.now;
    this.updateDir = path.join(this.configDir, "update");
    this.statusFile = path.join(this.updateDir, "status.json");
    this.latest = null;
    this.checkedAt = 0;
    this.checkError = "";
    this.checking = null;
    this.state = { state: "idle" };
    this.lastResult = this._readLastResult();
  }

  /** Can this install update itself, and if not, why. */
  installability() {
    if (this.platform !== "win32" && this.platform !== "linux") {
      return { canInstall: false, reason: "Updating from here isn't supported on this system yet. Download the ZIP and run the installer." };
    }
    // An installed Bridge carries its own web/ folder; a source checkout uses ../bridge/web.
    if (!fs.existsSync(path.join(this.bridgeDir, "web", "webui.html"))) {
      return { canInstall: false, reason: "This Bridge runs from a source folder, not an installed copy. Update it with git." };
    }
    return { canInstall: true, reason: "" };
  }

  /** BambuStudio folder on Windows: the installer puts the Bridge in <BambuStudio>\bridge. */
  bambuDir() {
    const parent = path.dirname(this.bridgeDir);
    return fs.existsSync(path.join(parent, "resources", "profiles")) ? parent : "";
  }

  async check({ force = false } = {}) {
    const age = this.now() - this.checkedAt;
    if (this.checking) return this.checking;
    if (this.checkedAt && age < (force ? FORCE_MIN_MS : CHECK_CACHE_MS)) return this.info();
    this.checking = (async () => {
      try {
        const r = await this.fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, {
          headers: { "User-Agent": "BambuStudio-Bridge", Accept: "application/vnd.github+json" },
        });
        if (!r.ok) {
          const limited = r.status === 429 || (r.status === 403 && r.headers && r.headers.get("x-ratelimit-remaining") === "0");
          throw new Error(limited ? "GitHub's hourly limit for update checks was reached, try again later" : `GitHub answered ${r.status}`);
        }
        this.latest = pickLatestRelease(await r.json());
        this.checkError = "";
      } catch (e) {
        this.checkError = e.message || String(e);
        this.log("WARN", `Update check failed: ${this.checkError}`);
      } finally {
        this.checkedAt = this.now();
        this.checking = null;
      }
      return this.info();
    })();
    return this.checking;
  }

  info() {
    const l = this.latest;
    return {
      current: this.currentVersion,
      platform: this.platform,
      latest: l ? l.version : "",
      newer: !!(l && compareVersions(l.version, this.currentVersion) > 0),
      notes: l ? l.notes : "",
      url: l ? l.url : `https://github.com/${REPO}/releases`,
      publishedAt: l ? l.publishedAt : "",
      size: l ? l.asset.size : 0,
      checkedAt: this.checkedAt,
      error: this.checkError,
      ...this.installability(),
      update: this.status(),
      lastResult: this.result(),
    };
  }

  /** Current update progress, merged with what the helper reported. */
  status() {
    const s = { ...this.state };
    if (["launching", "waiting", "installing", "restarting"].includes(s.state)) {
      const h = this._readStatusFile();
      if (h && h.version === s.version && h.at >= (s.startedAt || 0) && HELPER_STATES.has(h.state)) {
        Object.assign(s, { state: h.state, message: h.message || "", error: h.error || "" });
        // A helper that gave up (or a Windows install that finished before the
        // installer restarted us) ends this attempt; allow another one.
        if (h.state === "failed" || h.state === "done") this.state = { ...s };
      }
    }
    return s;
  }

  busy() {
    return ["downloading", "extracting", "launching", "waiting", "installing", "restarting"].includes(this.state.state);
  }

  /** Start downloading and installing the latest release. Resolves once started. */
  async start() {
    if (this.busy()) return this.status();
    const inst = this.installability();
    if (!inst.canInstall) throw new Error(inst.reason);
    if (!this.latest || this.now() - this.checkedAt > CHECK_CACHE_MS) await this.check({ force: true });
    if (!this.latest) throw new Error(this.checkError || "No release found");
    if (compareVersions(this.latest.version, this.currentVersion) <= 0) throw new Error("Already on the latest version");
    const rel = this.latest;
    this.state = { state: "downloading", version: rel.version, received: 0, total: rel.asset.size, startedAt: this.now() };
    this._run(rel).catch((e) => {
      this.log("ERROR", `Update to v${rel.version} failed: ${e.message}`);
      this.state = { ...this.state, state: "failed", error: e.message };
    });
    return this.status();
  }

  async _run(rel) {
    this.log("INFO", `Updating v${this.currentVersion} -> v${rel.version}: downloading ${rel.asset.url}`);
    const buf = await this._download(rel.asset);

    this.state = { ...this.state, state: "extracting" };
    const stage = path.join(this.updateDir, rel.version);
    fs.rmSync(stage, { recursive: true, force: true });
    extractZip(buf, stage);
    const pkgDir = path.join(stage, rel.asset.name.replace(/\.zip$/, ""));
    const pkgJson = path.join(pkgDir, "bridge-node", "package.json");
    if (!fs.existsSync(pkgJson)) throw new Error("The downloaded package has no bridge-node/package.json");
    const pkgVersion = JSON.parse(fs.readFileSync(pkgJson, "utf8")).version;
    if (pkgVersion !== rel.version) throw new Error(`Package says v${pkgVersion}, expected v${rel.version}`);

    // Prefer the new package's helper so a fixed helper ships with the release.
    const helperName = this.platform === "win32" ? "update-helper.ps1" : "update-helper.sh";
    const helper = [path.join(pkgDir, "bridge-node", helperName), path.join(this.bridgeDir, helperName)].find((f) => fs.existsSync(f));
    if (!helper) throw new Error(`${helperName} not found`);

    try { fs.rmSync(this.statusFile, { force: true }); } catch (_) {}
    this.state = { ...this.state, state: "launching" };
    this.log("INFO", `Update v${rel.version} unpacked to ${pkgDir}; starting ${helperName}`);
    await this.launch({
      platform: this.platform,
      helper,
      pkgDir,
      version: rel.version,
      statusFile: this.statusFile,
      bridgeDir: this.bridgeDir,
      bambuDir: this.platform === "win32" ? this.bambuDir() : "",
    });
    // From here the helper owns progress; status() merges status.json.
    if (this.state.state === "launching") {
      this.state = { ...this.state, state: this.platform === "win32" ? "waiting" : "installing" };
    }
  }

  async _download(asset) {
    const r = await this.fetch(asset.url, { headers: { "User-Agent": "BambuStudio-Bridge", Accept: "application/octet-stream" } });
    if (!r.ok) throw new Error(`Download failed: HTTP ${r.status}`);
    const total = Number(r.headers.get("content-length")) || asset.size || 0;
    const hash = crypto.createHash("sha256");
    const chunks = [];
    let received = 0;
    for await (const chunk of r.body) {
      chunks.push(chunk);
      hash.update(chunk);
      received += chunk.length;
      if (received > 200 * 1024 * 1024) throw new Error("Download is unexpectedly large");
      this.state = { ...this.state, received, total };
    }
    const buf = Buffer.concat(chunks);
    if (asset.size && buf.length !== asset.size) throw new Error(`Download incomplete (${buf.length} of ${asset.size} bytes)`);
    const sha = hash.digest("hex");
    if (asset.sha256 && sha !== asset.sha256) throw new Error("Download checksum doesn't match the release");
    this.log("INFO", `Downloaded ${asset.name} (${buf.length} bytes, sha256 ${sha}${asset.sha256 ? ", verified" : ", no digest to compare"})`);
    return buf;
  }

  _readStatusFile() {
    try {
      return JSON.parse(fs.readFileSync(this.statusFile, "utf8").replace(/^﻿/, ""));
    } catch (_) {
      return null;
    }
  }

  _finalize(h) {
    const result = {
      ok: h.state === "done" && compareVersions(this.currentVersion, h.version) >= 0,
      version: h.version || "",
      message: h.message || "",
      error: h.error || (h.state === "done" ? "" : "Update failed"),
      at: h.at || 0,
    };
    if (h.state === "done" && !result.ok) result.error = `The installer finished but this Bridge is still v${this.currentVersion}`;
    this.log(result.ok ? "INFO" : "WARN", `Last update to v${result.version}: ${result.ok ? "installed" : result.error}`);
    try { fs.renameSync(this.statusFile, path.join(this.updateDir, "status.last.json")); } catch (_) {}
    this._cleanStaging();
    return result;
  }

  _cleanStaging() {
    try {
      for (const d of fs.readdirSync(this.updateDir)) {
        if (parseVersion(d) && !(this.busy() && d === this.state.version)) {
          fs.rmSync(path.join(this.updateDir, d), { recursive: true, force: true });
        }
      }
    } catch (_) {}
  }

  /**
   * At startup: what the last update did.
   * - finished (done/failed): report it once, then rename status.json.
   * - unfinished, for the version we now are: the helper restarted us and is
   *   still confirming (Linux) or the installer is still finishing (Windows);
   *   lastResult() keeps reading the file until it finishes.
   * - unfinished, for another version, recent: a helper is still running for
   *   this Bridge (e.g. Windows waiting for BambuStudio to close and the
   *   watchdog restarted us) — show its progress.
   * - otherwise stale (window closed, reboot): cleared.
   */
  _readLastResult() {
    const h = this._readStatusFile();
    this.pendingVersion = "";
    if (!h) { this._cleanStaging(); return null; }
    if (h.state === "done" || h.state === "failed") return this._finalize(h);
    if (h.version === this.currentVersion) {
      this.pendingVersion = h.version;
      return { ok: true, version: h.version, message: "Finishing the update", error: "", at: h.at || 0 };
    }
    if (h.version && this.now() - (h.at || 0) < 2 * 60 * 60 * 1000 && HELPER_STATES.has(h.state)) {
      this.state = { state: h.state, version: h.version, startedAt: 0, message: h.message || "" };
      return null;
    }
    try { fs.renameSync(this.statusFile, path.join(this.updateDir, "status.last.json")); } catch (_) {}
    this._cleanStaging();
    return null;
  }

  /** lastResult, following a helper that is still finishing (see above). */
  result() {
    if (this.pendingVersion) {
      const h = this._readStatusFile();
      if (h && h.version === this.pendingVersion && (h.state === "done" || h.state === "failed")) {
        this.pendingVersion = "";
        this.lastResult = this._finalize(h);
      }
    }
    return this.lastResult;
  }
}

module.exports = { Updater, pickLatestRelease, compareVersions, parseVersion, extractZip, safeEntryPath, REPO };
