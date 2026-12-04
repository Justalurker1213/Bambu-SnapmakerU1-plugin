# install.ps1 - console installer. install.bat opens the graphical installer
# (install-gui.ps1), which runs this script with -Unattended in the background.
param(
    [switch]$Unattended,              # no prompts (used by the GUI)
    [string]$BambuDir = "",           # skip detection
    [ValidateSet("ask", "yes", "no")][string]$AutoStart = "ask",
    [switch]$AllowNodeDownload        # unattended: download Node.js LTS if missing
)

Import-Module "$PSScriptRoot\install-common.psm1"
if ($Unattended) { Set-InstallerUnattended -AllowNodeDownload:$AllowNodeDownload }
Set-ConsoleUtf8

if (-not $Unattended) { $Host.UI.RawUI.WindowTitle = "Snapmaker U1 - BambuStudio Compatibility Pack v5.52.0 Installer" }

Write-Host ""
Write-Host "  ======================================================" -ForegroundColor Cyan
Write-Host "    Snapmaker U1 BambuStudio Compatibility Pack v5.52.0" -ForegroundColor Cyan
Write-Host "  ======================================================" -ForegroundColor Cyan
Write-Host ""

try {
    Assert-BambuStudioNotRunning
} catch {
    exit 1
}

$pkgDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "  [1/10] Detecting BambuStudio..." -ForegroundColor White
$bambuDir = if ($BambuDir) { $BambuDir.TrimEnd('\') } else { Find-BambuStudioDir -DetectionMode Install }

if (-not (Test-Path "$bambuDir\resources\profiles")) {
    Write-Host "  [X] Invalid path: $bambuDir" -ForegroundColor Red
    Write-Host "  The 'resources\profiles' directory was not found." -ForegroundColor Red
    Wait-ForUser
    exit 1
}

Write-Host "  Found: $bambuDir" -ForegroundColor Green
Write-Host ""

Write-Host "  This installer will:" -ForegroundColor White
Write-Host "    - add the Snapmaker U1 printer, process and filament profiles to BambuStudio" -ForegroundColor Gray
Write-Host "    - install the Bridge, a small background service that lets BambuStudio" -ForegroundColor Gray
Write-Host "      send prints to the U1 and control it from the Device tab" -ForegroundColor Gray
Write-Host "    - walk you through connecting your printer (and optionally Spoolman)" -ForegroundColor Gray
Write-Host "  Your existing presets and Bridge settings are kept." -ForegroundColor DarkGray
Write-Host ""
$confirm = if ($Unattended) { "Y" } else { Read-Host "  Continue? (Y/n)" }
if ($confirm -ne "" -and $confirm -ne "Y" -and $confirm -ne "y") {
    Write-Host "  Cancelled." -ForegroundColor Yellow
    Wait-ForUser
    exit 0
}

Write-Host ""

Write-Host "  [2/10] Clearing BambuStudio system cache..." -ForegroundColor White
$cacheExisted = Clear-BambuSystemCache
if ($cacheExisted) {
    Write-Host "  Cleared system cache directory" -ForegroundColor Green
} else {
    Write-Host "  No system cache found (OK)" -ForegroundColor DarkGray
}

Write-Host "  [3/10] Preserving user custom presets..." -ForegroundColor White
$userDirFound = $false
foreach ($cfgDir in (Get-BambuConfigDirs)) { if (Test-Path "$cfgDir\user") { $userDirFound = $true } }
if ($userDirFound) {
    Write-Host "  User presets directory found (preserved)" -ForegroundColor Green
} else {
    Write-Host "  No user presets directory (OK)" -ForegroundColor DarkGray
}

Write-Host "  [4/10] Cleaning filament cache in BambuStudio.conf..." -ForegroundColor White
$result = Clean-SnapmakerEntriesFromConf -ShowRemovedCount
if ($result -eq "Cleaned") {
    Write-Host "  Cleaned filament cache in BambuStudio.conf (backup: .bak)" -ForegroundColor Green
} elseif ($result -eq "NoChange") {
    Write-Host "  No Snapmaker/U1 cache to clean (OK)" -ForegroundColor DarkGray
} else {
    Write-Host "  BambuStudio.conf not found (OK for first install)" -ForegroundColor DarkGray
}

Write-Host "  [5/10] Patching user machine configs (print_host -> Bridge)..." -ForegroundColor White
$patchedCount = Patch-UserMachineConfigs
if ($patchedCount -eq 0) {
    Write-Host "  No user machine configs needed patching (OK)" -ForegroundColor DarkGray
} else {
    Write-Host "  Patched $patchedCount user machine config(s)" -ForegroundColor Green
}

Write-Host "  [6/10] Installing profiles..." -ForegroundColor White
try {
    Copy-ProfilesToBambuDir -PkgDir $pkgDir -BambuDir $bambuDir
} catch {
    exit 1
}

Write-Host "  [7/10] Installing Bridge Server (Node.js)..." -ForegroundColor White
$bridgeSrc = "$pkgDir\bridge-node"
$bridgeDst = "$bambuDir\bridge"
$webSrc = "$pkgDir\bridge\web"

if (-not (Test-Path $bridgeSrc)) {
    Write-Host "  Bridge source not found, skipping Bridge installation" -ForegroundColor Yellow
} else {
    try {
        # Stop the watchdog first (it would respawn the Bridge mid-copy), then the
        # running Bridge, so its files aren't locked while we replace them.
        if (Unregister-BridgeWatchdog) {
            Write-Host "  Stopped watchdog task (re-registered after install)" -ForegroundColor DarkGray
        }
        Stop-BridgeProcess | Out-Null
        if (Test-Path $bridgeDst) {
            Remove-Item $bridgeDst -Recurse -Force
        }
        Copy-Item $bridgeSrc $bridgeDst -Recurse -Force
        Write-Host "  Bridge files copied to $bridgeDst" -ForegroundColor Green

        if (Test-Path $webSrc) {
            $webDst = "$bridgeDst\web"
            if (Test-Path $webDst) {
                Remove-Item $webDst -Recurse -Force
            }
            Copy-Item $webSrc $webDst -Recurse -Force
            Write-Host "  Web UI files copied to $webDst" -ForegroundColor Green
        } else {
            Write-Host "  [!] Web UI source not found at $webSrc" -ForegroundColor Yellow
        }

        try {
            $nodePath = Resolve-NodePath
        } catch {
            exit 1
        }
        $nodeVersion = & $nodePath --version 2>&1
        Write-Host "  Node.js version: $nodeVersion" -ForegroundColor Green

        $npmOk = Install-NpmDependencies -BridgeDir $bridgeDst -NodePath $nodePath

        $vbsPath = New-BridgeVbsLauncher -NodePath $nodePath -BridgeDir $bridgeDst

        # [8/10] Guided setup: printer connection, Spoolman, remote access
        Write-Host ""
        Write-Host "  [8/10] Setting up the Bridge..." -ForegroundColor White
        if ($Unattended) {
            Write-Host "  Settings are chosen in the installer window." -ForegroundColor DarkGray
        } elseif ($npmOk) {
            & $nodePath "$bridgeDst\setup-wizard.js"
            if ($LASTEXITCODE -ne 0) {
                Write-Host "  [!] Setup did not finish - run configure.bat any time to try again." -ForegroundColor Yellow
            }
        } else {
            Write-Host "  Skipped (npm dependencies missing). Run configure.bat after fixing npm." -ForegroundColor Yellow
        }
        Write-Host ""
        if ($AutoStart -eq "ask") {
            $answer = Read-Host "  Start the Bridge automatically when you log in to Windows? (Y/n)"
            $script:bridgeAutoStart = ($answer -eq "" -or $answer -eq "Y" -or $answer -eq "y")
        } else {
            $script:bridgeAutoStart = ($AutoStart -eq "yes")
        }
        if ($script:bridgeAutoStart) {
            New-BridgeStartupShortcut -VbsPath $vbsPath -BridgeDir $bridgeDst
        } else {
            Remove-BridgeStartupShortcut | Out-Null
            Write-Host "  Auto-start off. Re-run install.bat or configure.bat to start it again." -ForegroundColor DarkGray
        }

        $legacyConfig = "$pkgDir\bridge\bridge_config.json"
        if (Test-Path $legacyConfig) {
            $bridgeConfigDir = "$env:APPDATA\BambuStudio-Bridge"
            Copy-Item $legacyConfig "$bridgeConfigDir\bridge_config.json" -Force
            Write-Host "  Migrated bridge config to $bridgeConfigDir" -ForegroundColor Green
        }
    } catch {
        Write-Host "  [!] Bridge installation failed: $_" -ForegroundColor Yellow
        Write-Host "  You can install Bridge manually later" -ForegroundColor Yellow
    }
}

Write-Host "  [9/10] Verifying..." -ForegroundColor White
$vendorOk = Test-Path "$bambuDir\resources\profiles\Snapmaker.json"
$u1Ok = Test-Path "$bambuDir\resources\profiles\Snapmaker\machine\Snapmaker U1.json"
$processOk = Test-Path "$bambuDir\resources\profiles\Snapmaker\process\0.20 Standard @Snapmaker U1.json"
$filamentOk = Test-Path "$bambuDir\resources\profiles\Snapmaker\filament\Snapmaker PLA Basic @U1.json"
$bblFilamentOk = Test-Path "$bambuDir\resources\profiles\Snapmaker\filament\Bambu PLA Basic @U1.json"
$bridgeOk = (Test-Path "$bambuDir\bridge\server.js") -and (Test-Path "$bambuDir\bridge\node_modules\express")

if ($vendorOk -and $u1Ok -and $processOk -and $filamentOk) {
    Write-Host "  Profile verification passed!" -ForegroundColor Green
    if ($bblFilamentOk) { Write-Host "  BBL filament support: enabled" -ForegroundColor DarkGray }
} else {
    Write-Host "  [X] Profile verification failed!" -ForegroundColor Red
    if (-not $vendorOk) { Write-Host "  Missing: Snapmaker.json" -ForegroundColor Red }
    if (-not $u1Ok) { Write-Host "  Missing: Snapmaker U1.json" -ForegroundColor Red }
    if (-not $processOk) { Write-Host "  Missing: process file" -ForegroundColor Red }
    if (-not $filamentOk) { Write-Host "  Missing: Snapmaker filament file" -ForegroundColor Red }
}

if ($bridgeOk) {
    Write-Host "  Bridge Server (Node.js): installed" -ForegroundColor Green
} else {
    Write-Host "  Bridge Server: NOT installed correctly (files or npm dependencies missing - see above)" -ForegroundColor Red
}

Write-Host "  [10/10] Starting Bridge Server..." -ForegroundColor White
$vbsPath = "$env:APPDATA\BambuStudio-Bridge\start-hidden.vbs"
if (Test-Path $vbsPath) {
    Start-BridgeAndWait -VbsPath $vbsPath -BambuDir $bambuDir -StopExistingFirst | Out-Null

    # Watchdog (restarts the Bridge if it crashes) only makes sense with auto-start on
    if ($script:bridgeAutoStart -ne $false) {
        try {
            Register-BridgeWatchdog -BridgeDir $bridgeDst | Out-Null
        } catch {
            Write-Host "  [!] Watchdog task registration failed: $_" -ForegroundColor Yellow
        }
    }
} else {
    Write-Host "  Bridge launcher not found, skipping auto-start" -ForegroundColor Yellow
}

Write-Host ""
if ($bridgeOk -and $vendorOk -and $u1Ok) {
    Write-Host "  ======================================================" -ForegroundColor Green
    Write-Host "    Installation Successful!" -ForegroundColor Green
    Write-Host "  ======================================================" -ForegroundColor Green
} else {
    Write-Host "  ======================================================" -ForegroundColor Yellow
    Write-Host "    Installed with problems - see the red messages above" -ForegroundColor Yellow
    Write-Host "  ======================================================" -ForegroundColor Yellow
}
Write-Host ""
Write-Host "  Installed:" -ForegroundColor White
Write-Host "    - Snapmaker U1 profiles -> BambuStudio" -ForegroundColor Green
Write-Host "    - Bridge Server (Node.js) -> $bambuDir\bridge\" -ForegroundColor Green
if ($script:bridgeAutoStart -ne $false) { Write-Host "    - Auto-start -> Windows Startup" -ForegroundColor Green }
Write-Host ""
Write-Host "  Next steps:" -ForegroundColor White
Write-Host "    1. Start BambuStudio" -ForegroundColor White
Write-Host "    2. Add Printer -> Snapmaker -> Snapmaker U1" -ForegroundColor DarkGray
Write-Host "    3. Slice and click Print -> native dialog will appear" -ForegroundColor DarkGray
Write-Host ""
Write-Host "  Change settings later: run configure.bat, or open http://127.0.0.1:13628" -ForegroundColor DarkGray
Write-Host "  (gear icon for the printer connection, Spools for Spoolman)." -ForegroundColor DarkGray
Write-Host "  Settings are stored in: %APPDATA%\BambuStudio-Bridge\" -ForegroundColor DarkGray
Write-Host ""
Wait-ForUser
# Exit code for the GUI: 0 = installed, 2 = installed with problems
if (-not ($bridgeOk -and $vendorOk -and $u1Ok)) { exit 2 }
exit 0
