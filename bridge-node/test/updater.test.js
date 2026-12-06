"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { Updater, pickLatestRelease, compareVersions, extractZip, safeEntryPath } = require("../updater");

// Minimal ZIP writer (deflate, Unix attributes) so tests need no zip tool.
function makeZip(files) {
  const locals = [], cens = [];
  let offset = 0;
  for (const [name, content, mode = 0o644] of files) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const comp = name.endsWith("/") ? Buffer.alloc(0) : zlib.deflateRawSync(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(8, 8);
    loc.writeUInt32LE(comp.length, 18); loc.writeUInt32LE(data.length, 22); loc.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE((3 << 8) | 20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); cen.writeUInt32LE(offset, 42);
    locals.push(loc, nameBuf, comp);
    cens.push(cen, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cenBuf = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cenBuf, eocd]);
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "upd-test-"));

function release(tag, assetVersion, extra = {}) {
  return {
    tag_name: tag, draft: false, prerelease: false, body: `notes ${tag}`, html_url: `https://example/${tag}`,
    assets: assetVersion ? [{ name: `Snapmaker-U1-BambuStudio-v${assetVersion}.zip`, size: 10, state: "uploaded",
      browser_download_url: `https://example/${assetVersion}.zip`, digest: "sha256:" + "a".repeat(64) }] : [],
    ...extra,
  };
}

test("compareVersions orders semver and tolerates a v prefix", () => {
  assert.strictEqual(compareVersions("5.54.0", "5.53.9"), 1);
  assert.strictEqual(compareVersions("v5.53.0", "5.53.0"), 0);
  assert.strictEqual(compareVersions("5.9.0", "5.10.0"), -1);
  assert.strictEqual(compareVersions("junk", "5.0.0"), -1);
});

test("pickLatestRelease uses the ZIP name, skips drafts, pre-releases and releases without the ZIP", () => {
  const picked = pickLatestRelease([
    release("latest", null),                                   // the old "latest" release with no assets
    release("v5.60.0", "5.60.0", { draft: true }),
    release("v5.59.0", "5.59.0", { prerelease: true }),
    release("5.51.1", "5.52.1"),                               // tag and ZIP disagree: trust the ZIP
    release("v5.53.0", "5.53.0"),
  ]);
  assert.strictEqual(picked.version, "5.53.0");
  assert.strictEqual(picked.tag, "v5.53.0");
  assert.strictEqual(picked.asset.sha256, "a".repeat(64));
  assert.strictEqual(pickLatestRelease([release("x", null)]), null);
  assert.strictEqual(pickLatestRelease(null), null);
});

test("extractZip writes files, keeps the executable bit and refuses paths outside the folder", () => {
  const dir = tmp();
  const files = extractZip(makeZip([["pkg/", ""], ["pkg/a.txt", "hello"], ["pkg/run.sh", "#!/bin/sh\n", 0o755]]), dir);
  assert.deepStrictEqual(files.sort(), ["pkg/a.txt", "pkg/run.sh"]);
  assert.strictEqual(fs.readFileSync(path.join(dir, "pkg/a.txt"), "utf8"), "hello");
  if (process.platform !== "win32") assert.ok(fs.statSync(path.join(dir, "pkg/run.sh")).mode & 0o100);

  for (const bad of ["../evil.txt", "/etc/evil", "pkg/../../evil", "C:/evil", "..\\evil"]) {
    assert.strictEqual(safeEntryPath(bad), null, bad);
    assert.throws(() => extractZip(makeZip([[bad, "x"]]), tmp()), /unsafe path/, bad);
  }
  assert.throws(() => extractZip(Buffer.from("not a zip at all, definitely not"), tmp()), /not a ZIP/);
});

// ── Updater flow with a fake GitHub ──

function fakeGitHub(zip, { version = "5.54.0", digest } = {}) {
  const sha = crypto.createHash("sha256").update(zip).digest("hex");
  const rel = release(`v${version}`, version);
  rel.assets[0].size = zip.length;
  rel.assets[0].digest = `sha256:${digest || sha}`;
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url.includes("api.github.com")) return { ok: true, status: 200, json: async () => [rel] };
    return {
      ok: true, status: 200,
      headers: { get: (h) => (h === "content-length" ? String(zip.length) : null) },
      body: (async function* () { yield zip.subarray(0, 5); yield zip.subarray(5); })(),
    };
  };
  return { fetch, calls };
}

function installedBridge() {
  const root = tmp();
  const bridgeDir = path.join(root, "bridge");
  fs.mkdirSync(path.join(bridgeDir, "web"), { recursive: true });
  fs.writeFileSync(path.join(bridgeDir, "web", "webui.html"), "");
  fs.writeFileSync(path.join(bridgeDir, "update-helper.sh"), "");
  return { bridgeDir, configDir: path.join(root, "config") };
}

function pkgZip(version, pkgVersion = version) {
  const top = `Snapmaker-U1-BambuStudio-v${version}`;
  return makeZip([
    [`${top}/bridge-node/package.json`, JSON.stringify({ version: pkgVersion })],
    [`${top}/bridge-node/update-helper.sh`, "#!/bin/bash\n", 0o755],
    [`${top}/install.sh`, "#!/bin/bash\n", 0o755],
  ]);
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error("timed out");
}

test("check reports a newer version and caches the answer", async () => {
  const gh = fakeGitHub(pkgZip("5.54.0"));
  const u = new Updater({ currentVersion: "5.53.0", platform: "linux", fetch: gh.fetch, launch: async () => {}, ...installedBridge() });
  const info = await u.check();
  assert.strictEqual(info.latest, "5.54.0");
  assert.strictEqual(info.newer, true);
  assert.strictEqual(info.canInstall, true);
  await u.check();
  assert.strictEqual(gh.calls.length, 1, "second check is served from cache");
});

test("start downloads, verifies, unpacks and hands the new package's helper to launch", async () => {
  const zip = pkgZip("5.54.0");
  const gh = fakeGitHub(zip);
  const paths = installedBridge();
  let plan = null;
  const u = new Updater({ currentVersion: "5.53.0", platform: "linux", fetch: gh.fetch, launch: async (p) => { plan = p; }, ...paths });
  await u.check();
  await u.start();
  await waitFor(() => plan);
  assert.strictEqual(plan.version, "5.54.0");
  assert.ok(plan.helper.endsWith(path.join("Snapmaker-U1-BambuStudio-v5.54.0", "bridge-node", "update-helper.sh")), plan.helper);
  assert.ok(fs.existsSync(path.join(plan.pkgDir, "install.sh")));
  await waitFor(() => u.status().state === "installing");

  // The helper's progress shows through status.json
  fs.writeFileSync(plan.statusFile, JSON.stringify({ state: "restarting", version: "5.54.0", at: Date.now() + 1 }));
  assert.strictEqual(u.status().state, "restarting");
  fs.writeFileSync(plan.statusFile, JSON.stringify({ state: "failed", version: "5.54.0", error: "npm failed", at: Date.now() + 2 }));
  assert.strictEqual(u.status().error, "npm failed");
  assert.strictEqual(u.busy(), false, "a failed helper allows another attempt");
});

test("a checksum mismatch or wrong package version fails without launching", async () => {
  for (const [zip, opts, expect] of [
    [pkgZip("5.54.0"), { digest: "b".repeat(64) }, /checksum/],
    [pkgZip("5.54.0", "5.53.0"), {}, /expected v5\.54\.0/],
  ]) {
    const gh = fakeGitHub(zip, opts);
    let launched = false;
    const u = new Updater({ currentVersion: "5.53.0", platform: "linux", fetch: gh.fetch, launch: async () => { launched = true; }, ...installedBridge() });
    await u.start();
    await waitFor(() => u.status().state === "failed");
    assert.match(u.status().error, expect);
    assert.strictEqual(launched, false);
  }
});

test("start refuses when already current or running from a source checkout", async () => {
  const gh = fakeGitHub(pkgZip("5.53.0"), { version: "5.53.0" });
  const u = new Updater({ currentVersion: "5.53.0", platform: "linux", fetch: gh.fetch, launch: async () => {}, ...installedBridge() });
  await assert.rejects(u.start(), /latest version/);

  const src = tmp();
  const u2 = new Updater({ currentVersion: "5.53.0", platform: "linux", fetch: gh.fetch, launch: async () => {}, bridgeDir: src, configDir: tmp() });
  assert.strictEqual(u2.installability().canInstall, false);
  const u3 = new Updater({ currentVersion: "5.53.0", platform: "darwin", fetch: gh.fetch, launch: async () => {}, ...installedBridge() });
  assert.strictEqual(u3.installability().canInstall, false);
});

test("startup reads the last result: finished, still finishing (we are the new version), or stale", () => {
  const paths = installedBridge();
  const upd = path.join(paths.configDir, "update");
  const status = path.join(upd, "status.json");
  const mk = (o) => { fs.mkdirSync(upd, { recursive: true }); fs.writeFileSync(status, JSON.stringify(o)); };
  const opts = { platform: "linux", fetch: async () => {}, launch: async () => {}, ...paths };

  mk({ state: "done", version: "5.54.0", at: 1 });
  let u = new Updater({ currentVersion: "5.54.0", ...opts });
  assert.deepStrictEqual([u.result().ok, u.result().version], [true, "5.54.0"]);
  assert.ok(!fs.existsSync(status), "reported once");

  // Linux helper restarted us before writing done
  mk({ state: "restarting", version: "5.55.0", at: Date.now() });
  fs.mkdirSync(path.join(upd, "5.55.0"), { recursive: true });
  u = new Updater({ currentVersion: "5.55.0", ...opts });
  assert.strictEqual(u.result().message, "Finishing the update");
  mk({ state: "done", version: "5.55.0", message: "Updated", at: Date.now() });
  assert.strictEqual(u.result().message, "Updated");
  assert.ok(!fs.existsSync(path.join(upd, "5.55.0")), "staging cleaned once finished");

  // Windows helper still waiting for BambuStudio to close; we got restarted
  mk({ state: "waiting", version: "5.56.0", at: Date.now() });
  u = new Updater({ currentVersion: "5.55.0", ...opts });
  assert.strictEqual(u.status().state, "waiting");
  assert.strictEqual(u.busy(), true);

  // Old unfinished status from a closed window
  mk({ state: "waiting", version: "5.56.0", at: Date.now() - 5 * 60 * 60 * 1000 });
  u = new Updater({ currentVersion: "5.55.0", ...opts });
  assert.strictEqual(u.status().state, "idle");
  assert.strictEqual(u.result(), null);
});
