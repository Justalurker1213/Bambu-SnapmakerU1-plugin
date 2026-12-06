# update-helper.ps1 - finishes a self-update started from the Device tab
# (About -> Update now) on Windows. See updater.js and traps.md #169.
#
# The Bridge has already downloaded, checked and unpacked the release, then
# started this script elevated (UAC prompt), because the profiles and the
# Bridge live in the BambuStudio folder under Program Files. This script:
#   1. waits for BambuStudio to close (the installer refuses to run while it
#      is open: BambuStudio rewrites BambuStudio.conf on exit)
#   2. runs the new package's install.ps1 -Unattended, which keeps settings,
#      replaces profiles and the Bridge, and restarts the Bridge
#   3. writes the result to the status file the Bridge reads, and offers to
#      reopen BambuStudio
# Must stay ASCII and run on Windows PowerShell 5.1.
param(
    [Parameter(Mandatory)][string]$PkgDir,
    [Parameter(Mandatory)][string]$StatusFile,
    [Parameter(Mandatory)][string]$Version,
    [string]$BambuDir = ""
)

$ErrorActionPreference = "Continue"
try { $Host.UI.RawUI.WindowTitle = "Snapmaker U1 Bridge - updating to v$Version" } catch { }
$updateDir = Split-Path -Parent $StatusFile
$installLog = Join-Path $updateDir "update-install.log"

function Write-Status([string]$State, [string]$Message = "", [string]$ErrorText = "") {
    $obj = [ordered]@{
        state   = $State
        version = $Version
        message = $Message
        error   = $ErrorText
        at      = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    $json = $obj | ConvertTo-Json -Compress
    try {
        $tmp = "$StatusFile.tmp"
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -Path $tmp -Destination $StatusFile -Force
    } catch { }
}

function Stop-WithError([string]$Text) {
    Write-Status "failed" "" $Text
    Write-Host ""
    Write-Host "  [X] $Text" -ForegroundColor Red
    Write-Host ""
    Read-Host "  Press Enter to close"
    exit 1
}

Write-Host ""
Write-Host "  ======================================================" -ForegroundColor Cyan
Write-Host "    Snapmaker U1 Bridge - update to v$Version" -ForegroundColor Cyan
Write-Host "  ======================================================" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path (Join-Path $PkgDir "install.ps1"))) {
    Stop-WithError "The downloaded package is incomplete (install.ps1 missing): $PkgDir"
}

# Settings, the launcher and the startup shortcut are per-user. If the UAC
# prompt was approved with a different (admin) account, the installer would
# write them into that account's profile instead, so stop here.
if ($env:APPDATA -and -not $StatusFile.StartsWith($env:APPDATA, [System.StringComparison]::OrdinalIgnoreCase)) {
    Stop-WithError "The update was approved with a different Windows account. Run it again and approve it with your own account (or run install.bat from the ZIP)."
}

# 1. Wait for BambuStudio to close
$bambuExe = ""
$running = Get-Process -Name "bambustudio" -ErrorAction SilentlyContinue
if ($running) {
    try { $bambuExe = ($running | Select-Object -First 1).Path } catch { }
    Write-Status "waiting" "Close BambuStudio to finish the update"
    Write-Host "  The update is downloaded and ready." -ForegroundColor Green
    Write-Host ""
    Write-Host "  Close BambuStudio to install it. This window carries on by itself." -ForegroundColor Yellow
    Write-Host "  (To cancel, close this window. Nothing has been changed yet.)" -ForegroundColor DarkGray
    Write-Host ""
    while (Get-Process -Name "bambustudio" -ErrorAction SilentlyContinue) {
        Start-Sleep -Seconds 2
    }
    Write-Host "  BambuStudio closed." -ForegroundColor Green
    Start-Sleep -Seconds 3   # let it finish writing BambuStudio.conf
}

# 2. Run the new installer, keeping the current auto-start choice
$startup = [System.Environment]::GetFolderPath('Startup')
$autoStart = "no"
if (Test-Path (Join-Path $startup "BambuStudio Bridge.lnk")) { $autoStart = "yes" }

Write-Status "installing" "Installing v$Version"
Write-Host "  Installing v$Version (auto-start: $autoStart)..." -ForegroundColor White
Write-Host ""

$installArgs = @{ Unattended = $true; AllowNodeDownload = $true; AutoStart = $autoStart }
if ($BambuDir) { $installArgs.BambuDir = $BambuDir }
$code = 1
try {
    & (Join-Path $PkgDir "install.ps1") @installArgs *>&1 | Tee-Object -FilePath $installLog
    $code = $LASTEXITCODE
} catch {
    Add-Content -Path $installLog -Value "Installer error: $_"
    $code = 1
}

# 3. Report
Write-Host ""
if ($code -eq 0) {
    Write-Status "done" "Updated to v$Version"
    Write-Host "  Updated to v$Version." -ForegroundColor Green
} elseif ($code -eq 2) {
    Write-Status "done" "Updated to v$Version with warnings (see update-install.log)"
    Write-Host "  Updated to v$Version, with warnings - see above." -ForegroundColor Yellow
} else {
    Write-Status "failed" "" "The installer stopped with code $code. Details in $installLog"
    Write-Host "  [X] The installer stopped with code $code. Details: $installLog" -ForegroundColor Red
}
Write-Host ""

if (-not $bambuExe -and $BambuDir) { $bambuExe = Join-Path $BambuDir "bambu-studio.exe" }
if ($bambuExe -and (Test-Path $bambuExe)) {
    $answer = Read-Host "  Reopen BambuStudio now? (Y/n)"
    if ($answer -eq "" -or $answer -eq "Y" -or $answer -eq "y") {
        # Through Explorer so BambuStudio runs as you, not elevated like this window
        Start-Process "explorer.exe" -ArgumentList "`"$bambuExe`""
    }
} else {
    Read-Host "  Press Enter to close"
}
if ($code -eq 0 -or $code -eq 2) { exit 0 }
exit 1
