/**
 * G-code Convert — BambuStudio → OrcaSlicer-compatible layout for the
 * Snapmaker U1 device panel, plus the local G-code file store it works on.
 * (Split out of the former AI Lab slice_agent.js.)
 */

const path = require("path");
const fs = require("fs");
const os = require("os");

let _logFn = null;
function setLogFn(fn) { _logFn = fn; }
function log(level, msg) {
  if (_logFn) return _logFn(level, msg);
  console.log(`[${level}] gcode_convert: ${msg}`);
}

let GCODE_DIR;

/** Where uploaded/converted G-code files are stored. */
function setDataDir(dir) {
  GCODE_DIR = path.join(dir, "gcode");
  fs.mkdirSync(GCODE_DIR, { recursive: true });
}

// ─── G-code file store ───

function getGcodePath(gcodeName) {
  // Plain file names only: these names come from HTTP query params, and a
  // "../" or absolute path would let a request read arbitrary files.
  if (typeof gcodeName !== "string" || !gcodeName || gcodeName !== path.basename(gcodeName) ||
      gcodeName === ".." || /[\\/\0]/.test(gcodeName)) {
    return null;
  }
  // First check the converter's own G-code dir
  const filePath = path.join(GCODE_DIR, gcodeName);
  if (fs.existsSync(filePath)) return filePath;
  // Then search BambuStudio output dirs — G-code only: those folders also hold
  // presets, logs and account files the Convert tab has no business serving.
  if (!/\.gcode$/i.test(gcodeName)) return null;
  const bambuDirs = process.platform === "win32"
    ? [path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "BambuStudio")]
    : [
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "BambuStudio"),
        path.join(os.homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio"), // Flatpak
      ];
  for (const bambuDir of bambuDirs) {
    if (fs.existsSync(bambuDir)) {
      for (const sub of fs.readdirSync(bambuDir)) {
        const subPath = path.join(bambuDir, sub, gcodeName);
        try { if (fs.statSync(subPath).isFile()) return subPath; } catch (_) {}
      }
    }
  }
  return null;
}

function listGcodeFiles() {
  const results = [];
  const seenNames = new Set();
  // Scan the converter's own G-code dir
  const dirs = [GCODE_DIR];
  // Also scan BambuStudio default output dirs
  const bambuDirs = process.platform === "win32"
    ? [path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "BambuStudio")]
    : [
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "BambuStudio"),
        path.join(os.homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio"), // Flatpak
      ];
  for (const bambuDir of bambuDirs) {
    if (!fs.existsSync(bambuDir)) continue;
    // BambuStudio stores gcode in subdirs like "default/"
    for (const sub of fs.readdirSync(bambuDir).filter(s => {
      try { return fs.statSync(path.join(bambuDir, s)).isDirectory(); } catch (_) { return false; }
    })) {
      const subDir = path.join(bambuDir, sub);
      // Look for gcode files directly in subdirectories
      try {
        for (const f of fs.readdirSync(subDir)) {
          if (f.toLowerCase().endsWith(".gcode")) dirs.push(subDir);
        }
      } catch (_) {}
    }
  }
  for (const dir of dirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.toLowerCase().endsWith(".gcode")) continue;
        if (seenNames.has(f)) continue;
        seenNames.add(f);
        const filePath = path.join(dir, f);
        try {
          const stat = fs.statSync(filePath);
          // Detect format by layer marker style: BambuStudio uses "; FEATURE:", OrcaSlicer uses ";TYPE:"
          // This is the most reliable differentiator — both may contain PRINT_START and U1 proprietary commands
          let format = "unknown";
          try {
            // fs.readFileSync ignores {start,end} options — use openSync+readSync to read only first 32KB
            const fd = fs.openSync(filePath, "r");
            try {
              const buf = Buffer.alloc(32768);
              const bytesRead = fs.readSync(fd, buf, 0, 32768, 0);
              const head = buf.slice(0, bytesRead).toString("utf-8");
              if (head.includes("; FEATURE:")) format = "bambu";
              else if (head.includes(";TYPE:")) format = "orca";
            } finally {
              fs.closeSync(fd);
            }
          } catch (_) {}
          results.push({ filename: f, size: stat.size, modified: stat.mtime, dir, format });
        } catch (_) {}
      }
    } catch (_) {}
  }
  return results;
}

function saveGcodeFile(filename, buffer) {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const uniqueName = `uploaded_${Date.now()}_${safeName}`;
  const filePath = path.join(GCODE_DIR, uniqueName);
  fs.writeFileSync(filePath, buffer);
  return uniqueName;
}

// ─── BambuStudio → OrcaSlicer conversion ───


/**
 * Convert BambuStudio G-code content to OrcaSlicer-compatible format (pure function, no file I/O).
 * Extracted from convertGcode for testability. (v5.37.0)
 * @param {string} content - Original BambuStudio G-code content
 * @returns {{ content: string, info: object }}
 * @throws {Error} if content is not valid BambuStudio format or already OrcaSlicer format
 */
function convertGcodeContent(content) {
  // Parse block structure
  const headerStart = content.indexOf("; HEADER_BLOCK_START");
  const headerEnd = content.indexOf("; HEADER_BLOCK_END");
  const configStart = content.indexOf("; CONFIG_BLOCK_START");
  const configEnd = content.indexOf("; CONFIG_BLOCK_END");
  const thumbStart = content.indexOf("; THUMBNAIL_BLOCK_START");
  const thumbEnd = content.indexOf("; THUMBNAIL_BLOCK_END");
  const execStart = content.indexOf("; EXECUTABLE_BLOCK_START");
  const execEnd = content.indexOf("; EXECUTABLE_BLOCK_END");

  // Check if this looks like a BambuStudio gcode (has blocks)
  if (headerStart === -1 || execStart === -1) {
    throw new Error("Not a valid BambuStudio gcode file (missing HEADER/EXEC blocks)");
  }

  // Check if already OrcaSlicer format by layer marker style
  // BambuStudio uses "; FEATURE:", OrcaSlicer uses ";TYPE:" — this is the most reliable differentiator
  if (content.includes(";TYPE:")) {
    throw new Error("This file is already in OrcaSlicer format (it has ;TYPE: layer markers), so it does not need converting. Pick a G-code file generated by BambuStudio.");
  }
  if (!content.includes("; FEATURE:")) {
    throw new Error("This file has neither BambuStudio (; FEATURE:) nor OrcaSlicer (;TYPE:) layer markers, so its format could not be recognized.");
  }

  const headerBlock = headerStart >= 0 && headerEnd >= 0
    ? content.substring(headerStart, headerEnd + "; HEADER_BLOCK_END".length) : "";
  const configBlock = configStart >= 0 && configEnd >= 0
    ? content.substring(configStart, configEnd + "; CONFIG_BLOCK_END".length) : "";
  const thumbBlock = thumbStart >= 0 && thumbEnd >= 0
    ? content.substring(thumbStart, thumbEnd + "; THUMBNAIL_BLOCK_END".length) : "";
  const execBlock = execStart >= 0 && execEnd >= 0
    ? content.substring(execStart, execEnd + "; EXECUTABLE_BLOCK_END".length) : "";

  // Extract print body from EXECUTABLE_BLOCK
  // BambuStudio puts everything inside EXECUTABLE_BLOCK, so we need to find the print body start
  // The print body starts after ;MACHINE_START_GCODE_END or after the first ;BEFORE_LAYER_CHANGE
  let printBody = "";
  const machineStartEndIdx = content.indexOf("; MACHINE_START_GCODE_END");
  if (machineStartEndIdx >= 0) {
    // Print body starts after MACHINE_START_GCODE_END
    printBody = content.substring(machineStartEndIdx + "; MACHINE_START_GCODE_END".length);
  } else {
    // Fallback: use everything after EXECUTABLE_BLOCK_END
    const bodyStart = execEnd >= 0 ? execEnd + "; EXECUTABLE_BLOCK_END".length : 0;
    printBody = content.substring(bodyStart);
  }

  // Extract info from EXECUTABLE_BLOCK for conversion
  const execContent = execBlock;

  // Find temperatures from entire file (EXEC block only has preheat temps like S140,
  // actual print temps like S220 are in the print body)
  const hotendTemps = [];
  const bedTemps = [];
  const m104Matches = content.matchAll(/M104\s+(?:T(\d+)\s+)?S(\d+)/g);
  for (const m of m104Matches) {
    hotendTemps.push({ tool: m[1] ? parseInt(m[1]) : 0, temp: parseInt(m[2]) });
  }
  const m109Matches = content.matchAll(/M109\s+(?:T(\d+)\s+)?S(\d+)/g);
  for (const m of m109Matches) {
    hotendTemps.push({ tool: m[1] ? parseInt(m[1]) : 0, temp: parseInt(m[2]) });
  }
  const m140Matches = content.matchAll(/M140\s+S(\d+)/g);
  for (const m of m140Matches) {
    bedTemps.push(parseInt(m[1]));
  }
  const m190Matches = content.matchAll(/M190\s+S(\d+)/g);
  for (const m of m190Matches) {
    bedTemps.push(parseInt(m[1]));
  }

  // Find first tool used
  const firstToolMatch = execContent.match(/^T(\d+)/m);
  const firstTool = firstToolMatch ? parseInt(firstToolMatch[1]) : 0;

  // Get primary temperatures: use the highest hotend temp (actual print temp, not preheat)
  // BambuStudio EXEC block has M104 S140 (preheat), actual M109 S220 is in the print body
  const primaryHotendTemp = hotendTemps.length > 0
    ? Math.max(...hotendTemps.map(t => t.temp))
    : 200;
  const primaryBedTemp = bedTemps.length > 0
    ? Math.max(...bedTemps)
    : 60;

  // Find total layers from body
  const layerMatches = content.match(/;BEFORE_LAYER_CHANGE/g) || content.match(/;LAYER:\d+/g);
  const totalLayers = layerMatches ? layerMatches.length : 0;

  // Detect multi-extruder from body
  const toolChanges = new Set();
  const tMatches = printBody.matchAll(/^T(\d+)/gm);
  for (const m of tMatches) toolChanges.add(parseInt(m[1]));
  toolChanges.add(firstTool);
  const usedTools = [...toolChanges].sort();

  log("INFO", `G-code convert: hotend=${primaryHotendTemp}°C bed=${primaryBedTemp}°C firstTool=T${firstTool} layers=${totalLayers} tools=[${usedTools.join(',')}]`);

  // Build OrcaSlicer-compatible EXECUTABLE_BLOCK
  // Strategy: keep existing EXCLUDE_OBJECT_DEFINE, M73, M106, PRINT_START sequence
  // Replace BambuStudio-specific commands (MOVE_TO_*, ROUGHLY_CLEAN, etc.) with OrcaSlicer flow
  let newExecBlock = "; EXECUTABLE_BLOCK_START\n";

  // Extract pre-PRINT_START content (EXCLUDE_OBJECT_DEFINE, M73, M106, etc.)
  const execLines = execContent.split('\n');
  const printStartIdx = execLines.findIndex(l => l.trim() === 'PRINT_START');
  if (printStartIdx > 0) {
    // Keep lines before PRINT_START (EXCLUDE_OBJECT_DEFINE, M73, M106, etc.)
    newExecBlock += execLines.slice(1, printStartIdx).join('\n') + '\n'; // skip EXECUTABLE_BLOCK_START line
  }

  // Keep PRINT_START + DEFECT_DETECTION_START + SET_PRINT_STATS_INFO + TIMELAPSE_START
  newExecBlock += "PRINT_START\n";
  newExecBlock += "DEFECT_DETECTION_START\n";
  if (totalLayers > 0) {
    newExecBlock += `SET_PRINT_STATS_INFO TOTAL_LAYER=${totalLayers} CURRENT_LAYER=0\n`;
  }
  newExecBlock += "TIMELAPSE_START\n";
  newExecBlock += `M140 S${primaryBedTemp}\n`;
  // Preheat all used tools to standby temp
  for (const tool of usedTools) {
    newExecBlock += `M104 T${tool} S140\n`;
  }
  newExecBlock += "M204 S10000\n";

  // OrcaSlicer-style flow: bed mesh → wait temps → auto feed → flow calibrate
  newExecBlock += "G28 X Y\n";
  newExecBlock += "DEFECT_DETECT_NOODLE_FIRST\n";
  newExecBlock += `T${firstTool}\n`;
  newExecBlock += "G90\n";
  newExecBlock += "DEFECT_DETECTION_DETECT_BED\n";
  newExecBlock += "SM_PRINT_CHECK_SWITCH_EXTRUDER\n";
  for (const tool of usedTools) {
    if (tool !== firstTool) {
      newExecBlock += `SM_PRINT_EXTRUDER_PREHEAT EXTRUDER=${tool} TEMP=140\n`;
    }
  }
  newExecBlock += `SM_PRINT_AUTO_FEED EXTRUDER=${firstTool}\n`;
  newExecBlock += `SM_PRINT_FLOW_CALIBRATE EXTRUDER=${firstTool}\n`;
  for (const tool of usedTools) {
    if (tool !== firstTool) {
      newExecBlock += `SM_PRINT_AUTO_FEED EXTRUDER=${tool}\n`;
      newExecBlock += `SM_PRINT_FLOW_CALIBRATE EXTRUDER=${tool}\n`;
    }
  }
  // Turn off all extruders before cleaning (OrcaSlicer standard flow)
  for (const tool of usedTools) {
    newExecBlock += `M104 S0 T${tool} A0\n`;
  }
  newExecBlock += `M104 T${firstTool} S130\n`;

  // Rough clean + detect bed plate + deep clean + fine home (OrcaSlicer standard flow)
  newExecBlock += `T${firstTool}\n`;
  newExecBlock += "M106 S255\n";
  newExecBlock += "M106 P2 S0\n";
  newExecBlock += "MOVE_TO_DISCARD_FILAMENT_POSITION\n";
  newExecBlock += `M109 T${firstTool} S130\n`;
  newExecBlock += "ROUGHLY_CLEAN_NOZZLE_WITH_DISCARD\n";
  newExecBlock += "MOVE_TO_XY_IDLE_POSITION_EXTRUDER\n";
  newExecBlock += "G28 Z I140 J140\n";
  newExecBlock += "DETECT_BED_PLATE\n";
  newExecBlock += "G90\n";
  newExecBlock += "G0 Z5 F10000\n";
  newExecBlock += "MOVE_TO_DISCARD_FILAMENT_POSITION\n";
  newExecBlock += "M109 S170\n";
  newExecBlock += "ROUGHLY_CLEAN_NOZZLE\n";
  newExecBlock += "MOVE_TO_XY_IDLE_POSITION_EXTRUDER\n";
  newExecBlock += "FINELY_CLEAN_NOZZLE_STAGE_1\n";
  newExecBlock += `M104 S130\n`;
  newExecBlock += "G0 Z5 F10000\n";
  newExecBlock += "MOVE_TO_DISCARD_FILAMENT_POSITION\n";
  newExecBlock += "ROUGHLY_CLEAN_NOZZLE\n";
  newExecBlock += "MOVE_TO_XY_IDLE_POSITION_EXTRUDER\n";
  newExecBlock += "FINELY_CLEAN_NOZZLE_STAGE_2\n";

  // Fine home
  newExecBlock += "M106 S255\n";
  newExecBlock += `M109 S130\n`;
  newExecBlock += `M190 S${primaryBedTemp}\n`;
  newExecBlock += "M107 P2\n";
  newExecBlock += "G90\n";
  newExecBlock += "G0 Z5 F10000\n";
  newExecBlock += "G28 Z\n";

  // Bed mesh calibration
  newExecBlock += "BED_MESH_CALIBRATE PROBE_COUNT=11,11\n";

  // Draw prime line (OrcaSlicer standard flow)
  newExecBlock += "G90\n";
  newExecBlock += "G1 Z1.5\n";
  newExecBlock += "G0 X85 Y1 Z2 F18000\n";
  newExecBlock += `M109 S${primaryHotendTemp}\n`;
  newExecBlock += "G1 Z0.2\n";
  newExecBlock += "M83\n";
  newExecBlock += "G1 X185 E15 F360\n";
  newExecBlock += "G1 Z1.5\n";

  // Post prime line setup (OrcaSlicer standard)
  newExecBlock += "G90\n";
  newExecBlock += "M106 S0\n";
  newExecBlock += "G90\n";
  newExecBlock += "G21\n";
  newExecBlock += "M83 ; use relative distances for extrusion\n";
  // Note: EXECUTABLE_BLOCK_END is NOT added here — it goes after the print body
  // (PRINT_END), wrapping the entire print process inside EXECUTABLE_BLOCK to
  // match OrcaSlicer native format. (traps.md #141)

  // Convert print body: replace BambuStudio Start G-code with OrcaSlicer format
  // Find where actual printing starts (first ;LAYER:0 or first G1 with E value after EXEC)
  let convertedBody = printBody;

  // Remove BambuStudio-specific pre-print commands from body start
  // Find where actual printing starts (first ;BEFORE_LAYER_CHANGE or ;LAYER:0)
  const layerStartMarker = convertedBody.includes(";BEFORE_LAYER_CHANGE")
    ? ";BEFORE_LAYER_CHANGE"
    : ";LAYER:0";
  const layer0Idx = convertedBody.indexOf(layerStartMarker);
  if (layer0Idx > 0) {
    const beforeLayer0 = convertedBody.substring(0, layer0Idx);
    const afterLayer0 = convertedBody.substring(layer0Idx);

    // Filter out BambuStudio-specific pre-print commands that are now handled by PRINT_START
    // Keep standard G-code commands (G90, G21, M83, etc.) that are needed for printing
    const lines = beforeLayer0.split("\n");
    const filteredLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      // Skip empty lines at the very start
      if (trimmed === "" && filteredLines.length === 0) continue;
      // Skip BambuStudio-specific commands now handled by PRINT_START
      if (/^M10[49]\s/.test(trimmed) && !trimmed.includes("S0")) continue; // M104/M109 temp set (keep S0/off)
      if (/^M1[49]0\s/.test(trimmed)) continue; // M140/M190 bed temp
      if (/^T\d\s*$/.test(trimmed)) continue;    // Tool changes
      if (/^G28\b/.test(trimmed)) continue;       // Home
      if (/^M106\s/.test(trimmed) && !trimmed.includes("P2") && !trimmed.includes("P3")) continue; // Main fan
      if (/^M106 P[23]\s/.test(trimmed)) continue; // Aux fans
      if (/^M400\b/.test(trimmed)) continue;       // Wait
      if (/^M220\s/.test(trimmed)) continue;       // Speed override
      if (/^M221\s/.test(trimmed)) continue;       // Flow override
      if (/^G92 E0\b/.test(trimmed)) continue;     // E reset
      if (trimmed.startsWith(";_FORCE_RESUME")) continue;
      if (trimmed.startsWith("; Change Tool")) continue;
      if (/^MOVE_TO_/.test(trimmed)) continue;     // BambuStudio-specific moves
      if (/^ROUGHLY_CLEAN/.test(trimmed)) continue;
      if (/^CLEAN_NOZZLE/.test(trimmed)) continue;
      if (/^FINELY_CLEAN/.test(trimmed)) continue;
      if (/^BED_MESH/.test(trimmed)) continue;
      if (/^SET_LED/.test(trimmed)) continue;
      if (/^DETECT_BED/.test(trimmed)) continue;
      if (/^SM_PRINT_/.test(trimmed)) continue;    // U1 specific (handled by new EXEC)
      if (/^DEFECT_DETECTION_DETECT_BED/.test(trimmed)) continue;
      if (/^EXCLUDE_OBJECT_DEFINE/.test(trimmed)) continue; // Moved to EXEC block
      if (/^M73\s/.test(trimmed) && trimmed.includes("P0")) continue; // Initial progress
      if (/^DEFECT_DETECT_NOODLE_FIRST/.test(trimmed)) continue; // OrcaSlicer-specific noodle detect (handled by EXEC)
      if (/^M107\b/.test(trimmed)) continue;       // Fan off (redundant with M106 S0)
      if (trimmed === "; MACHINE_END_GCODE_START") continue;
      if (trimmed === "; MACHINE_START_GCODE_END") continue;
      // Keep everything else (G90, G21, M83, comments, G1 moves, etc.)
      filteredLines.push(line);
    }

    convertedBody = filteredLines.join("\n") + "\n" + afterLayer0;
  }

  // Remove residual EXECUTABLE_BLOCK_END from print body (BambuStudio puts it at the end of body)
  // The new EXEC block already has its own EXECUTABLE_BLOCK_END
  convertedBody = convertedBody.replace(/^; EXECUTABLE_BLOCK_END\s*$/gm, "");

  // Convert End G-code: check if it needs conversion
  // BambuStudio with U1 profile already uses PRINT_END/TIMELAPSE_STOP (OrcaSlicer-compatible)
  // Only replace if it uses BambuStudio-specific end commands
  const endPatterns = [
    "; --- end ---",
    "; End G-code",
    "; end gcode",
  ];
  let endIdx = -1;
  for (const pattern of endPatterns) {
    endIdx = convertedBody.indexOf(pattern);
    if (endIdx >= 0) break;
  }

  // Only replace end gcode if it's NOT already OrcaSlicer format (PRINT_END)
  if (endIdx >= 0 && !convertedBody.includes("PRINT_END")) {
    const beforeEnd = convertedBody.substring(0, endIdx);
    // Build OrcaSlicer-compatible End G-code
    let orcaEnd = "; End G-code\n";
    orcaEnd += "M400\n";
    orcaEnd += "TIMELAPSE_STOP\n";
    orcaEnd += "DEFECT_DETECTION_STOP\n";
    orcaEnd += "SET_PRINT_STATS_INFO TOTAL_LAYER=" + totalLayers + " CURRENT_LAYER=" + totalLayers + "\n";
    orcaEnd += "M106 S0 ; Fan off\n";
    orcaEnd += "M106 P2 S0 ; Cavity fan off\n";
    orcaEnd += "M106 P3 S0 ; Exhaust fan off\n";
    for (const tool of usedTools) {
      orcaEnd += `M104 T${tool} S0 ; T${tool} off\n`;
    }
    orcaEnd += "M140 S0 ; Bed off\n";
    orcaEnd += "M84 ; Motors off\n";
    convertedBody = beforeEnd + orcaEnd;
  }

  // Add EXECUTABLE_BLOCK_END at the end of body, wrapping the entire print process
  // (start code + body + PRINT_END) inside EXECUTABLE_BLOCK. This matches OrcaSlicer
  // native format where EXECUTABLE_BLOCK encompasses the whole print. (traps.md #141)
  convertedBody = convertedBody.trimEnd() + "\n; EXECUTABLE_BLOCK_END\n";

  // Assemble final file in OrcaSlicer order: HEADER → THUMB → EXEC → body → CONFIG
  let result = "";
  if (headerBlock) result += headerBlock + "\n";
  if (thumbBlock) result += thumbBlock + "\n";
  result += newExecBlock + "\n";
  result += convertedBody;
  if (configBlock) result += configBlock + "\n";

  // Key conversion: replace BambuStudio "; FEATURE:" with OrcaSlicer ";TYPE:"
  // This is the critical difference that makes the U1 device panel reject BambuStudio gcode
  result = result.replace(/; FEATURE: /g, ";TYPE:");

  return {
    content: result,
    info: {
      hotend_temp: primaryHotendTemp,
      bed_temp: primaryBedTemp,
      first_tool: firstTool,
      used_tools: usedTools,
      total_layers: totalLayers,
    },
  };
}

/**
 * Convert BambuStudio G-code file to OrcaSlicer-compatible format.
 * Reads file, converts via convertGcodeContent, writes result with _orca suffix.
 */
function convertGcode(gcodeName) {
  const gcodePath = getGcodePath(gcodeName);
  if (!gcodePath) throw new Error(`G-code not found: ${gcodeName}`);

  const originalContent = fs.readFileSync(gcodePath, "utf-8");
  const { content, info } = convertGcodeContent(originalContent);

  // Write converted file to AI Lab gcode dir (not BambuStudio dir)
  const parsed = path.parse(gcodePath);
  const convertedName = `${parsed.name}_orca${parsed.ext}`;
  const convertedPath = path.join(GCODE_DIR, convertedName);
  fs.writeFileSync(convertedPath, content, "utf-8");

  log("INFO", `G-code convert: saved to ${convertedName}`);

  return {
    converted: true,
    converted_gcode_name: convertedName,
    conversions: {
      exec_block: "Replaced with OrcaSlicer PRINT_START format",
      start_gcode: "Replaced BambuStudio-specific commands with OrcaSlicer flow",
      end_gcode: "Kept existing PRINT_END format",
      layout: "Reorganized to HEADER→THUMB→EXEC→body→CONFIG",
      feature_type: 'Replaced "; FEATURE:" with ";TYPE:" (critical for U1 device panel)',
    },
    info,
  };
}

module.exports = {
  setDataDir,
  setLogFn,
  getGcodePath,
  listGcodeFiles,
  saveGcodeFile,
  convertGcode,
  convertGcodeContent,
  GCODE_DIR: () => GCODE_DIR,
};
