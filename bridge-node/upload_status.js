"use strict";
/**
 * Upload progress tracking for the "Sending to printer…" dialog in the WebUI.
 *
 * Flow (one slicer upload):
 *   receiving  — BambuStudio → bridge (multipart body arriving)
 *   processing — G-code layout patch / caching
 *   uploading  — bridge → Moonraker
 *   done       — upload finished (print:true → WebUI waits for pending_print)
 *   failed     — any error; message in `error`
 *
 * Every state change is pushed to WebUI clients via `notify(state)`; progress
 * updates within the same stage are throttled. `snapshot()` lets a WebUI that
 * connects mid-upload (Device tab opened late, traps.md #52) catch up.
 *
 * Also reused for the Confirm Print "Start Print" steps (`activeStages` option).
 */
const { Readable } = require("stream");

const ACTIVE_STAGES = new Set(["receiving", "processing", "uploading"]);

class UploadStatus {
  constructor({ notify = () => {}, now = Date.now, throttleMs = 250, staleMs = 10 * 60 * 1000, keepFinishedMs = 20 * 1000, activeStages = ACTIVE_STAGES } = {}) {
    this.active = new Set(activeStages);
    this.notify = notify;
    this.now = now;
    this.throttleMs = throttleMs;
    this.staleMs = staleMs;
    this.keepFinishedMs = keepFinishedMs;
    this.state = null;
    this.seq = 0;
    this.lastSent = 0;
  }

  /** Begin tracking a new upload. Returns a handle; a newer start() makes older handles inert. */
  start(info = {}) {
    const id = ++this.seq;
    this.state = { id, stage: "receiving", filename: "", received: 0, total: 0, ...info, ts: this.now() };
    this._send(true);
    const self = this;
    return {
      id,
      update(patch) { self._update(id, patch); },
      finish(stage, extra) { self._update(id, { ...extra, stage }); },
    };
  }

  _update(id, patch = {}) {
    if (!this.state || this.state.id !== id) return; // superseded by a newer upload
    const stageChanged = patch.stage && patch.stage !== this.state.stage;
    this.state = { ...this.state, ...patch, ts: this.now() };
    this._send(stageChanged || !this.active.has(this.state.stage));
  }

  _send(force) {
    const t = this.now();
    if (!force && t - this.lastSent < this.throttleMs) return;
    this.lastSent = t;
    try { this.notify({ ...this.state }); } catch (_) {}
  }

  /** Current state for late-joining clients, or null if idle/expired. */
  snapshot() {
    const s = this.state;
    if (!s) return null;
    const age = this.now() - s.ts;
    if (this.active.has(s.stage)) return age < this.staleMs ? { ...s } : null;
    return age < this.keepFinishedMs ? { ...s } : null;
  }
}

/**
 * Readable over a Buffer that reports how many bytes have been pulled by the
 * consumer. With form-data + node-fetch the socket applies backpressure, so
 * this tracks real network progress closely (within a socket buffer or two).
 */
function progressStream(buf, onProgress, chunkSize = 64 * 1024) {
  let off = 0;
  return new Readable({
    read() {
      if (off >= buf.length) { this.push(null); return; }
      const end = Math.min(off + chunkSize, buf.length);
      const chunk = buf.subarray(off, end);
      off = end;
      try { onProgress(off, buf.length); } catch (_) {}
      this.push(chunk);
    },
  });
}

module.exports = { UploadStatus, progressStream, ACTIVE_STAGES };
