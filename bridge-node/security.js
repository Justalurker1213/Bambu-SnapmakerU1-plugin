/**
 * Request guards for the Bridge HTTP + WebSocket server.
 *
 * The Bridge exposes state-changing GET/JSONP endpoints (save_config,
 * set_remote_access, restart, start_print, ...) and a transparent Moonraker
 * proxy. Without a guard, any web page open in the user's normal browser could
 * drive them with a <script src="http://127.0.0.1:13628/..."> tag (CSRF), read
 * JSONP responses cross-origin, open a WebSocket to send G-code, or reach the
 * Bridge through DNS rebinding.
 *
 * The WebUI and Fluidd are always served from the Bridge itself and only use
 * relative URLs, so every legitimate browser request is same-origin. Non-browser
 * clients (BambuStudio's uploader, a cascade Bridge using node-fetch, curl)
 * send no Origin / Sec-Fetch-Site headers and are unaffected.
 */

const os = require("os");
const net = require("net");

/** Lower-cased hostname without port or IPv6 brackets. */
function hostOnly(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return "";
  let h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(1, end) : h;
  }
  const colon = h.lastIndexOf(":");
  if (colon > -1 && h.indexOf(":") === colon) h = h.slice(0, colon); // host:port (not bare IPv6)
  return h;
}

/**
 * Is this Host header one we expect to be addressed by? Blocks DNS rebinding
 * (attacker domain resolving to 127.0.0.1). IP literals are always allowed —
 * rebinding needs a hostname.
 *
 * @param {string} hostHeader - value of the Host header
 * @param {string[]} extraAllowed - user-configured hostnames; "*" disables the check
 */
function isAllowedHost(hostHeader, extraAllowed = []) {
  if (extraAllowed.includes("*")) return true;
  const h = hostOnly(hostHeader);
  if (!h) return true; // HTTP/1.0 clients without Host — not a browser
  if (net.isIP(h)) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".ts.net")) return true; // Tailscale MagicDNS / tailscale serve
  if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true; // LAN names
  if (h === os.hostname().toLowerCase()) return true;
  return extraAllowed.some((a) => String(a).toLowerCase() === h);
}

/**
 * Is a browser request coming from another site? Uses Fetch Metadata when the
 * client sends it, and falls back to comparing Origin against Host.
 */
function isCrossSiteRequest(headers) {
  if (!headers) return false;
  const site = headers["sec-fetch-site"];
  if (site === "cross-site") return true;
  const origin = headers.origin;
  if (origin) {
    if (origin === "null") return true; // sandboxed iframe / file:// page
    try {
      const o = new URL(origin);
      if (hostOnly(o.host) !== hostOnly(headers.host)) return true;
    } catch (_) {
      return true;
    }
  }
  return false;
}

/**
 * Express middleware. `getAllowedHosts` is called per request so config edits
 * apply without a restart.
 */
function requestGuard(getAllowedHosts, log) {
  return (req, res, next) => {
    const allowed = getAllowedHosts() || [];
    if (!isAllowedHost(req.headers.host, allowed)) {
      log && log("WARN", `Blocked request with unexpected Host "${req.headers.host}" ${req.method} ${req.path} (add it to allowedHosts in bridge_config.json if legitimate)`);
      return res.status(403).type("text/plain").send("Forbidden: unexpected Host header");
    }
    if (isCrossSiteRequest(req.headers) && !allowed.includes("*")) {
      log && log("WARN", `Blocked cross-site request ${req.method} ${req.path} origin=${req.headers.origin || "-"} sec-fetch-site=${req.headers["sec-fetch-site"] || "-"}`);
      return res.status(403).type("text/plain").send("Forbidden: cross-site request");
    }
    next();
  };
}

/** WebSocketServer verifyClient hook with the same policy. */
function wsVerifyClient(getAllowedHosts, log) {
  return (info) => {
    const allowed = getAllowedHosts() || [];
    const headers = info.req.headers;
    const ok = isAllowedHost(headers.host, allowed) && (allowed.includes("*") || !isCrossSiteRequest(headers));
    if (!ok) log && log("WARN", `Blocked WebSocket from origin=${headers.origin || "-"} host=${headers.host || "-"}`);
    return ok;
  };
}

/** Values interpolated into G-code must not break out of the command. */
function isSafeGcodeFilename(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 512 && !/["\r\n\0;]/.test(name);
}

/**
 * Parse BambuStudio's extruder_map_table ([[configExt, physicalExt], ...]).
 * Returns [] for anything malformed; values are restricted to tool indexes 0-15.
 */
function parseExtruderMapTable(raw) {
  if (!raw) return [];
  if (typeof raw !== "string" || raw.length > 4096) throw new Error("extruder_map_table too large");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("extruder_map_table not an array");
  return parsed.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error("extruder_map_table entry must be a pair");
    const [a, b] = pair.map(Number);
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n < 16)) throw new Error("extruder index out of range");
    return [a, b];
  });
}

/**
 * JSONP callback names come from the query string and are written in front of
 * the JSON (`cb(...)`), so anything but a plain identifier would be script
 * injection. The WebUI only uses names like `_jscb12` / `__spool_cb3`.
 */
function isSafeJsonpCallback(cb) {
  return typeof cb === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(cb);
}

/** Printer address: hostname, IPv4 or IPv6 (optionally in brackets). No spaces, quotes or markup. */
function isValidPrinterHost(host) {
  if (typeof host !== "string" || !host || host.length > 253) return false;
  if (net.isIP(host.replace(/^\[|\]$/g, ""))) return true;
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/.test(host);
}

/**
 * Remote Bridge URL: http(s) with a host, and nothing but an optional path.
 * Returns the normalized URL (no trailing slash) or null.
 */
function normalizeUpstreamUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(s)) return null;
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (!u.hostname || u.username || u.password || u.search || u.hash) return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/** Escape text for HTML element content and quoted attributes. */
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

module.exports = {
  isSafeJsonpCallback,
  isValidPrinterHost,
  normalizeUpstreamUrl,
  escapeHtml,
  hostOnly,
  isAllowedHost,
  isCrossSiteRequest,
  requestGuard,
  wsVerifyClient,
  isSafeGcodeFilename,
  parseExtruderMapTable,
};
