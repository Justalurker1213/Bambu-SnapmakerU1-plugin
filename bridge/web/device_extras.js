// ============================================================
// Device panel extras — controls that mirror Snapmaker Orca's U1 device page:
//   per-axis homing, pick up / park toolhead, extrude / retract,
//   edit the filament assigned to a toolhead, print history, printer errors.
// The G-code and parameters are the same ones Snapmaker Orca sends.
// Loaded after webui.html's inline script (uses D, gcode, bridgeGET, t, $,
// escHtml, selToolIdx, filTypes/filColors/filSubTypes/filVendors, loadFilamentInfo).
// ============================================================

(function injectStyles() {
  var css =
    '.dx-home-row{display:flex;gap:4px;margin-top:8px}' +
    '.dx-home-row .tbtn{flex:1}' +
    '.dx-tool{margin-top:10px;padding-top:8px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:6px}' +
    '.dx-tool-title{font-size:13px;font-weight:600;color:var(--text2)}' +
    '.dx-tool-state{font-weight:400;color:var(--text3);font-size:12px}' +
    '.dx-extrude{display:flex;gap:4px}.dx-extrude .tbtn{flex:1}' +
    '.dx-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#323232;color:#fff;padding:9px 16px;border-radius:8px;font-size:13px;z-index:2000;opacity:.95}' +
    '.dx-errors{margin:0 0 10px;padding:10px 14px;border-radius:8px;background:rgba(244,67,54,.08);border:1px solid var(--danger);color:var(--danger);font-size:13px}' +
    '.dx-errors b{display:block;margin-bottom:4px}' +
    '.dx-form label{display:block;font-size:13px;color:#888;margin:10px 0 4px}' +
    '.dx-form input{width:100%;padding:8px 10px;border:1px solid #444;border-radius:8px;background:#11131a;color:#e0e0e0;font-size:14px;box-sizing:border-box}' +
    '.dx-form input[type=color]{height:38px;padding:2px}' +
    '.dx-form .dx-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px}' +
    '.dx-form .dx-note{font-size:12px;color:#888;margin-top:10px;line-height:1.4}' +
    '.fil-slot{cursor:pointer}' +
    '.dx-hist-meta{font-size:12px;color:var(--text3);margin-left:auto;white-space:nowrap}' +
    '.dx-hist-status{font-size:11px;padding:1px 7px;border-radius:9px;margin-left:6px}' +
    '.dx-hist-status.completed{background:rgba(76,175,80,.15);color:var(--success)}' +
    '.dx-hist-status.cancelled,.dx-hist-status.error,.dx-hist-status.klippy_shutdown,.dx-hist-status.klippy_disconnect,.dx-hist-status.interrupted{background:rgba(244,67,54,.12);color:var(--danger)}' +
    '.dx-hist-status.in_progress{background:rgba(33,150,243,.12);color:var(--primary)}';
  var st = document.createElement('style');
  st.textContent = css;
  document.head.appendChild(st);
})();

function dxToast(msg) {
  document.querySelectorAll('.dx-toast').forEach(function (old) { old.remove(); });
  var el = document.createElement('div');
  el.className = 'dx-toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(function () { el.remove(); }, 2600);
}

function dxIsPrinting() {
  var s = D.print_stats && D.print_stats.state;
  return s === 'printing' || s === 'paused';
}

function dxExtruderName(i) { return i === 0 ? 'extruder' : 'extruder' + i; }

// ─── Homing ───
function homeAxis(axis) {
  if (dxIsPrinting()) return dxToast('Not available while printing');
  gcode('G28 ' + axis);
}

// ─── Toolhead pick up / park + extrude ───
// Snapmaker Orca: extruderN.state === "ACTIVATE" means the toolhead is on the
// carriage. Pick up = "T<n> A0", park = "PARK_EXTRUDER" / "PARK_EXTRUDER<n>".
function updToolheadPanel() {
  if (!$('dxTool')) return;
  var i = selToolIdx || 0;
  var e = D[dxExtruderName(i)] || {};
  var active = e.state === 'ACTIVATE';
  $('dxToolName').textContent = 'Toolhead ' + (i + 1);
  $('dxToolState').textContent = e.state ? (active ? '· on carriage' : '· parked') : '';
  $('dxPickBtn').textContent = active ? 'Park toolhead' : 'Pick up toolhead';
  var busy = dxIsPrinting();
  $('dxPickBtn').disabled = busy;
  document.querySelectorAll('.dx-extrude .tbtn, .dx-home-row .tbtn').forEach(function (b) { b.disabled = busy; });
}

function togglePickPark() {
  if (dxIsPrinting()) return dxToast('Not available while printing');
  var i = selToolIdx || 0;
  var e = D[dxExtruderName(i)] || {};
  if (e.state === 'ACTIVATE') {
    gcode(i === 0 ? 'PARK_EXTRUDER' : 'PARK_EXTRUDER' + i);
    dxToast('Parking toolhead ' + (i + 1) + '…');
  } else {
    gcode('T' + i + ' A0');
    dxToast('Picking up toolhead ' + (i + 1) + '…');
  }
}

// Same as Snapmaker Orca: M83, then G1 E±10 F300 on the active toolhead.
function extrudeFilament(dir) {
  if (dxIsPrinting()) return dxToast('Not available while printing');
  var i = selToolIdx || 0;
  var e = D[dxExtruderName(i)] || {};
  var activeName = D.toolhead && D.toolhead.extruder;
  if (activeName && activeName !== dxExtruderName(i)) {
    return dxToast('Pick up toolhead ' + (i + 1) + ' first');
  }
  var minTemp = e.min_extrude_temp || 170;
  if (e.temperature != null && e.temperature < minTemp) {
    return dxToast('Heat toolhead ' + (i + 1) + ' to at least ' + minTemp + '°C first');
  }
  gcode('M83');
  gcode('G1 E' + (dir < 0 ? '-' : '') + '10 F300');
}

// ─── Filament editor ───
// SET_PRINT_FILAMENT_CONFIG CONFIG_EXTRUDER='0' FILAMENT_TYPE='PLA'
//   FILAMENT_SUBTYPE='Matte' FILAMENT_COLOR_RGBA='FF5722FF' SAVE='1' VENDOR='Generic'
// RFID-tagged Snapmaker spools are detected by the printer; this is for
// third-party filament, as in Snapmaker Orca.
var DX_TYPES = ['PLA', 'PLA-CF', 'PETG', 'PETG-CF', 'ABS', 'ASA', 'TPU', 'PA', 'PA-CF', 'PC', 'PET-CF', 'PVA', 'BVOH', 'HIPS', 'PP'];

function dxClean(v) {
  // Values are single-quoted in the G-code command: drop anything that could break out.
  return String(v == null ? '' : v).replace(/['"\\\r\n;]/g, '').trim().slice(0, 40);
}

function openFilamentEditor(i) {
  closeFilamentEditor();
  var color = (filColors && filColors[i]) ? '#' + String(filColors[i]).replace('#', '').slice(0, 6) : '#ffffff';
  var opts = DX_TYPES.map(function (x) { return '<option value="' + x + '">'; }).join('');
  var html =
    '<div class="modal-overlay" id="dxFilModal" onclick="if(event.target===this)closeFilamentEditor()">' +
    '<div class="modal modal-dark"><h2>Toolhead ' + (i + 1) + ' filament</h2>' +
    '<div class="modal-body dx-form">' +
    '<label>Type</label><input id="dxFilType" list="dxFilTypes" value="' + escHtml(filTypes[i] || 'PLA') + '"><datalist id="dxFilTypes">' + opts + '</datalist>' +
    '<label>Subtype <span style="color:#666">(optional, e.g. Basic, Matte, Silk)</span></label><input id="dxFilSub" value="' + escHtml(filSubTypes[i] || '') + '">' +
    '<label>Brand</label><input id="dxFilVendor" value="' + escHtml((window.filVendors && filVendors[i]) || 'Generic') + '">' +
    '<label>Color</label><input id="dxFilColor" type="color" value="' + escHtml(color) + '">' +
    '<div class="dx-note">Spools with a Snapmaker RFID tag are read by the printer automatically. Use this for third-party filament; the printer uses it for print-time filament checks and mapping.</div>' +
    '<div class="dx-actions"><button class="tbtn" onclick="closeFilamentEditor()">Cancel</button>' +
    '<button class="tbtn active" onclick="saveFilament(' + i + ')">Save</button></div>' +
    '</div></div></div>';
  document.body.insertAdjacentHTML('beforeend', html);
}

function closeFilamentEditor() {
  var m = $('dxFilModal');
  if (m) m.remove();
}

function saveFilament(i) {
  var type = dxClean($('dxFilType').value).toUpperCase();
  if (!type) return dxToast('Pick a filament type');
  var parts = ["CONFIG_EXTRUDER='" + i + "'", "FILAMENT_TYPE='" + type + "'"];
  var sub = dxClean($('dxFilSub').value);
  if (sub) parts.push("FILAMENT_SUBTYPE='" + sub + "'");
  var rgba = $('dxFilColor').value.replace('#', '').toUpperCase() + 'FF';
  if (/^[0-9A-F]{8}$/.test(rgba)) parts.push("FILAMENT_COLOR_RGBA='" + rgba + "'");
  parts.push("SAVE='1'");
  parts.push("VENDOR='" + (dxClean($('dxFilVendor').value) || 'Generic') + "'");
  if (gcode('SET_PRINT_FILAMENT_CONFIG ' + parts.join(' '))) {
    closeFilamentEditor();
    dxToast('Filament saved for toolhead ' + (i + 1));
    setTimeout(loadFilamentInfo, 1500);
  }
}

// ─── Print history (Moonraker server.history.list) ───
function dxDuration(sec) {
  if (!sec) return '';
  var h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? h + 'h ' + m + 'm' : m + 'm';
}

function loadHistory() {
  var list = $('historyList');
  list.innerHTML = '<div style="color:var(--text3);font-size:15px;padding:28px;text-align:center">' + t('loading') + '</div>';
  bridgeGET('/server/history/list?limit=50&order=desc', function (d) {
    var jobs = d && d.result && d.result.jobs;
    if (!jobs) {
      list.innerHTML = '<div style="color:var(--danger);font-size:15px;padding:28px;text-align:center">Could not load print history</div>';
      return;
    }
    if (!jobs.length) {
      list.innerHTML = '<div style="color:var(--text3);font-size:15px;padding:28px;text-align:center">No prints yet</div>';
      return;
    }
    list.innerHTML = jobs.map(function (j) {
      var when = j.start_time ? new Date(j.start_time * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      var used = j.filament_used ? (j.filament_used / 1000).toFixed(1) + ' m' : '';
      var meta = [when, dxDuration(j.print_duration || j.total_duration), used].filter(Boolean).join(' · ');
      var canReprint = j.exists !== false && !dxIsPrinting();
      return '<div class="file-item" ' + (canReprint ? 'data-path="' + escHtml(j.filename) + '" onclick="printFile(this.dataset.path)" title="Print again"' : 'style="opacity:.6" title="File no longer on the printer"') + '>' +
        '<span class="fname">' + escHtml(j.filename) + '</span>' +
        '<span class="dx-hist-status ' + escHtml(j.status) + '">' + escHtml(String(j.status || '').replace(/_/g, ' ')) + '</span>' +
        '<span class="dx-hist-meta">' + escHtml(meta) + '</span></div>';
    }).join('');
  });
}

// ─── Printer errors (Snapmaker server.exception.query) ───
// The response format isn't documented; show whatever readable fields exist.
function dxRenderErrors(items) {
  var host = $('dxErrors');
  if (!items || !items.length) { if (host) host.remove(); return; }
  if (!host) {
    host = document.createElement('div');
    host.id = 'dxErrors';
    host.className = 'dx-errors';
    var dc = $('device-content');
    if (!dc) return;
    dc.parentNode.insertBefore(host, dc);
  }
  host.innerHTML = '<b>Printer reports ' + items.length + ' issue' + (items.length > 1 ? 's' : '') + '</b>' +
    items.slice(0, 5).map(function (x) {
      if (typeof x !== 'object' || x === null) return '<div>' + escHtml(x) + '</div>';
      var msg = x.message || x.msg || x.desc || x.description || x.reason || '';
      var code = x.code != null ? x.code : (x.id != null ? x.id : '');
      return '<div>' + (code !== '' ? '[' + escHtml(code) + '] ' : '') + escHtml(msg || JSON.stringify(x)) + '</div>';
    }).join('');
}

function pollPrinterErrors() {
  bridgeGET('/server/exception/query', function (d) {
    var r = d && d.result;
    if (!r) return dxRenderErrors([]);
    var items = Array.isArray(r) ? r : (r.exceptions || r.exception || r.list || r.items || []);
    if (!Array.isArray(items)) items = [];
    dxRenderErrors(items);
  });
}

document.querySelectorAll('.fil-slot').forEach(function (el) { el.title = 'Click to edit this filament'; });
setTimeout(pollPrinterErrors, 4000);
setInterval(pollPrinterErrors, 30000);

// ─── Sync loaded filaments to BambuStudio ───
// BambuStudio has no "sync filaments" button for non-Bambu printers, and this
// page can't talk to the slicer directly. The Bridge writes the loaded
// filaments into BambuStudio's settings, which it reads when it starts.
function openFilamentSync() {
  closeFilamentSync();
  document.body.insertAdjacentHTML('beforeend',
    '<div class="modal-overlay" id="dxSyncModal" onclick="if(event.target===this)closeFilamentSync()">' +
    '<div class="modal modal-dark"><h2>Sync filaments to BambuStudio</h2>' +
    '<div class="modal-body dx-form" id="dxSyncBody"><div class="dx-note">Reading what\'s loaded on the printer…</div></div></div></div>');
  bridgeGET('/api/bridge/filament_sync/preview', function (d) {
    var body = $('dxSyncBody');
    if (!body) return;
    if (!d || !d.ok) {
      body.innerHTML = '<div class="dx-note" style="color:#f44336">' + escHtml((d && d.error) || 'Bridge did not respond') + '</div>' +
        '<div class="dx-actions"><button class="tbtn" onclick="closeFilamentSync()">Close</button></div>';
      return;
    }
    var rows = d.plan.map(function (r) {
      var sw = r.color ? '<span style="display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid #555;vertical-align:middle;margin-right:6px;background:' + escHtml(r.color) + '"></span>' : '';
      var what = r.loaded ? (sw + escHtml([r.vendor, r.type, r.subtype].filter(Boolean).join(' '))) : '<span style="color:#888">empty</span>';
      var preset = r.loaded ? (r.preset ? escHtml(r.preset) : '<span style="color:#ff9800">no matching U1 preset</span>') : '<span style="color:#888">kept as is</span>';
      return '<tr><td style="padding:6px 8px 6px 0;white-space:nowrap">Filament ' + r.toolhead + '</td><td style="padding:6px 8px">' + what + '</td><td style="padding:6px 0;color:#bbb">' + preset + '</td></tr>';
    }).join('');
    var note = d.bambuRunning
      ? 'BambuStudio is open, so the filaments are saved when you close it. Then reopen BambuStudio: filaments 1–4 will match toolheads 1–4.'
      : 'BambuStudio is closed: the filaments are saved now and appear next time you open it.';
    if (d.pending) note = 'A sync is already waiting for BambuStudio to close. Syncing again replaces it.';
    body.innerHTML =
      '<table style="width:100%;border-collapse:collapse;font-size:13px">' + rows + '</table>' +
      '<div class="dx-note">' + note + ' Projects you open from a file keep their own filaments.</div>' +
      '<div class="dx-actions"><button class="tbtn" onclick="closeFilamentSync()">Cancel</button>' +
      '<button class="tbtn active" id="dxSyncGo" onclick="applyFilamentSync()">Sync</button></div>';
  });
}

function closeFilamentSync() {
  var m = $('dxSyncModal');
  if (m) m.remove();
}

function applyFilamentSync() {
  var btn = $('dxSyncGo');
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing…'; }
  bridgeGET('/api/bridge/filament_sync/apply', function (d) {
    if (!d || !d.ok) {
      if (btn) { btn.disabled = false; btn.textContent = 'Sync'; }
      return dxToast((d && d.error) || 'Sync failed');
    }
    closeFilamentSync();
    dxToast(d.pending ? 'Saved for when BambuStudio closes — close and reopen it to load the filaments' : 'Done — open BambuStudio to see the filaments');
  });
}
