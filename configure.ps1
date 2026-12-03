# configure.ps1 - re-run the Bridge setup (printer connection, Spoolman, remote access)
# without reinstalling, then restart the Bridge so the changes apply.
# Usage: configure.bat                 (all settings)
#        configure.bat spoolman        (one section: printer | spoolman | remote)
Import-Module "$PSScriptRoot\install-common.psm1"
Set-ConsoleUtf8

$Host.UI.RawUI.WindowTitle = "Snapmaker U1 - Bridge Settings"

$bambuDir = Find-BambuStudioDir -DetectionMode Uninstall
$wizard = "$bambuDir\bridge\setup-wizard.js"
if (-not (Test-Path $wizard)) {
    Write-Host "  [X] The Bridge isn't installed in $bambuDir (or is an older version)." -ForegroundColor Red
    Write-Host "      Run install.bat first." -ForegroundColor Red
    Read-Host "Press Enter to exit"
    exit 1
}

try { $nodePath = Resolve-NodePath } catch { exit 1 }

$wizardArgs = @($wizard)
if ($args.Count -gt 0) { $wizardArgs += @("--section", $args[0]) }
& $nodePath @wizardArgs

$vbsPath = "$env:APPDATA\BambuStudio-Bridge\start-hidden.vbs"
if (Test-Path $vbsPath) {
    Write-Host ""
    Write-Host "  Restarting the Bridge to apply the settings..." -ForegroundColor White
    Start-BridgeAndWait -VbsPath $vbsPath -BambuDir $bambuDir -StopExistingFirst | Out-Null
}
Write-Host ""
Read-Host "Press Enter to exit"
