/**
 * Unit tests for security.js request guards and G-code input validation.
 * Run with: node --test test/security.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const {
  hostOnly,
  isAllowedHost,
  isCrossSiteRequest,
  isSafeGcodeFilename,
  parseExtruderMapTable,
} = require("../security");

describe("hostOnly", () => {
  it("strips port", () => assert.equal(hostOnly("127.0.0.1:13628"), "127.0.0.1"));
  it("handles IPv6 brackets", () => assert.equal(hostOnly("[::1]:13628"), "::1"));
  it("lower-cases", () => assert.equal(hostOnly("Home-PC.Tail1234.TS.NET"), "home-pc.tail1234.ts.net"));
});

describe("isAllowedHost — DNS rebinding guard", () => {
  it("allows loopback and IP literals", () => {
    for (const h of ["127.0.0.1:13628", "localhost:13628", "[::1]:13628", "192.168.1.20:13628", "100.101.102.103"]) {
      assert.equal(isAllowedHost(h), true, h);
    }
  });
  it("allows Tailscale and LAN names", () => {
    assert.equal(isAllowedHost("home-pc.tail1234.ts.net"), true);
    assert.equal(isAllowedHost("desktop.local:13628"), true);
    assert.equal(isAllowedHost(`${os.hostname()}:13628`), true);
  });
  it("rejects an arbitrary public domain", () => {
    assert.equal(isAllowedHost("evil.example.com:13628"), false);
  });
  it("honours allowedHosts and the * escape hatch", () => {
    assert.equal(isAllowedHost("bridge.mydomain.com", ["bridge.mydomain.com"]), true);
    assert.equal(isAllowedHost("evil.example.com", ["*"]), true);
  });
});

describe("isCrossSiteRequest — CSRF guard", () => {
  it("allows non-browser clients (no Origin, no Sec-Fetch-Site)", () => {
    assert.equal(isCrossSiteRequest({ host: "127.0.0.1:13628" }), false);
  });
  it("allows same-origin WebUI requests", () => {
    assert.equal(isCrossSiteRequest({ host: "127.0.0.1:13628", origin: "http://127.0.0.1:13628", "sec-fetch-site": "same-origin" }), false);
  });
  it("blocks Sec-Fetch-Site: cross-site (e.g. <script> from another site)", () => {
    assert.equal(isCrossSiteRequest({ host: "127.0.0.1:13628", "sec-fetch-site": "cross-site" }), true);
  });
  it("blocks a mismatched Origin when Fetch Metadata is missing", () => {
    assert.equal(isCrossSiteRequest({ host: "127.0.0.1:13628", origin: "https://evil.example.com" }), true);
  });
  it("blocks the null origin", () => {
    assert.equal(isCrossSiteRequest({ host: "127.0.0.1:13628", origin: "null" }), true);
  });
});

describe("isSafeGcodeFilename", () => {
  it("accepts normal and non-ASCII names with spaces", () => {
    assert.equal(isSafeGcodeFilename("Benchy 0.20mm PLA.gcode"), true);
    assert.equal(isSafeGcodeFilename("subdir/modèle Ü.gcode"), true);
  });
  it("rejects quote, newline and comment characters", () => {
    assert.equal(isSafeGcodeFilename('a" BED_LEVEL=0.gcode'), false);
    assert.equal(isSafeGcodeFilename("a.gcode\nM112"), false);
    assert.equal(isSafeGcodeFilename("a;b.gcode"), false);
    assert.equal(isSafeGcodeFilename(""), false);
  });
});

describe("parseExtruderMapTable", () => {
  it("returns [] for empty input", () => assert.deepEqual(parseExtruderMapTable(""), []));
  it("parses valid pairs to integers", () => {
    assert.deepEqual(parseExtruderMapTable("[[0,2],[1,\"3\"]]"), [[0, 2], [1, 3]]);
  });
  it("rejects G-code injection through map values", () => {
    assert.throws(() => parseExtruderMapTable('[["0 MAP_EXTRUDER=1\\nM112",1]]'));
  });
  it("rejects out-of-range and malformed entries", () => {
    assert.throws(() => parseExtruderMapTable("[[0,99]]"));
    assert.throws(() => parseExtruderMapTable("[[0]]"));
    assert.throws(() => parseExtruderMapTable("{}"));
  });
});
