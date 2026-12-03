# install-gui.ps1 - graphical installer for the Snapmaker U1 BambuStudio pack.
# Opened by install.bat. Pages: Welcome -> Location -> Installing -> Printer ->
# Spoolman -> Finish. The actual install is install.ps1 -Unattended, run in the
# background with its output shown live; settings are written through
# bridge-node\setup-wizard.js helper commands. Windows PowerShell 5.1 compatible.

# Anything that goes wrong is written here and shown in a message box, instead
# of the window silently closing.
$script:DiagLog = Join-Path $env:TEMP "snapmaker-u1-installer.log"
function Write-Diag([string]$msg) {
    try { Add-Content -Path $script:DiagLog -Value ("{0:HH:mm:ss}  {1}" -f (Get-Date), $msg) } catch { }
}
trap {
    $err = $_
    Write-Diag ("ERROR: " + $err.Exception.Message + "`r`n" + $err.InvocationInfo.PositionMessage + "`r`n" + $err.ScriptStackTrace)
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            "The installer hit an error and has to close:`r`n`r`n$($err.Exception.Message)`r`n`r`nDetails were saved to:`r`n$script:DiagLog`r`n`r`nYou can use install-console.bat instead.",
            "Snapmaker U1 Installer", "OK", "Error") | Out-Null
    } catch { }
    exit 1
}
Write-Diag "---- install-gui.ps1 started (PowerShell $($PSVersionTable.PSVersion), from $PSScriptRoot)"

# ---- Run elevated (BambuStudio lives in Program Files) -------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Diag "Not elevated - asking for administrator rights"
    try {
        # Hide the console with powershell.exe's own -WindowStyle switch. Start-Process
        # -WindowStyle Hidden would make Windows hide the first window the new
        # process shows - which is the installer window itself.
        Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File `"$PSCommandPath`""
    } catch {
        Write-Diag "Elevation declined or failed: $($_.Exception.Message)"
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show("The installer needs administrator rights to add profiles to BambuStudio.", "Snapmaker U1 Installer") | Out-Null
    }
    exit
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$pkgDir = $PSScriptRoot
# Files unzipped from a download carry the "from the internet" mark, which can
# make Windows block the scripts the installer runs. Clear it for this folder.
try { Get-ChildItem -Path $pkgDir -Recurse -File | Unblock-File -ErrorAction SilentlyContinue } catch { }
Import-Module "$pkgDir\install-common.psm1"
Write-Diag "Elevated; module loaded"
Set-InstallerUnattended -AllowNodeDownload $true   # never block on console prompts
$Version = "5.49.1"

# ---- State ----------------------------------------------------------------------
$state = @{
    BambuDir   = ""
    NodePath   = ""
    Wizard     = ""
    Config     = $null
    Spools     = @()
    InstallOk  = $false
    Proc       = $null
    LogFile    = ""
    Job        = $null     # running node helper: @{ Proc; Out; Done }
}

function Find-NodeQuiet {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
        if (Test-Path $p) { return $p }
    }
    return ""
}

function Test-BambuRunning {
    return [bool](Get-Process -Name "bambu-studio", "bambustudio" -ErrorAction SilentlyContinue)
}

# Run a setup-wizard.js helper without blocking the window. $onDone gets the parsed JSON (or $null).
function Start-NodeHelper([string[]]$helperArgs, [scriptblock]$onDone) {
    if ($state.Job) { return }
    $out = [System.IO.Path]::GetTempFileName()
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $state.NodePath
    $quoted = @("`"$($state.Wizard)`"") + ($helperArgs | ForEach-Object { "`"$_`"" }) + @("--out", "`"$out`"")
    $psi.Arguments = $quoted -join " "
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $state.Job = @{ Proc = [System.Diagnostics.Process]::Start($psi); Out = $out; Done = $onDone; Started = Get-Date }
}

function Read-HelperResult($job) {
    try {
        $text = [System.IO.File]::ReadAllText($job.Out)
        Remove-Item $job.Out -Force -ErrorAction SilentlyContinue
        if ($text.Trim()) { return $text | ConvertFrom-Json }
    } catch { }
    return $null
}

# ---- Window ---------------------------------------------------------------------
$font = New-Object System.Drawing.Font("Segoe UI", 9.5)
$form = New-Object System.Windows.Forms.Form
$form.Text = "Snapmaker U1 for BambuStudio - Setup"
$form.ClientSize = New-Object System.Drawing.Size(660, 500)
$form.StartPosition = "CenterScreen"
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false
$form.Font = $font
$form.BackColor = [System.Drawing.Color]::White

$header = New-Object System.Windows.Forms.Panel
$header.Dock = "Top"; $header.Height = 70
$header.BackColor = [System.Drawing.Color]::FromArgb(22, 33, 62)
$form.Controls.Add($header)
$title = New-Object System.Windows.Forms.Label
$title.ForeColor = [System.Drawing.Color]::White
$title.Font = New-Object System.Drawing.Font("Segoe UI Semibold", 14)
$title.Location = New-Object System.Drawing.Point(20, 10); $title.AutoSize = $true
$header.Controls.Add($title)
$subtitle = New-Object System.Windows.Forms.Label
$subtitle.ForeColor = [System.Drawing.Color]::FromArgb(170, 190, 220)
$subtitle.Location = New-Object System.Drawing.Point(22, 42); $subtitle.AutoSize = $true
$header.Controls.Add($subtitle)

$footer = New-Object System.Windows.Forms.Panel
$footer.Dock = "Bottom"; $footer.Height = 56
$footer.BackColor = [System.Drawing.Color]::FromArgb(245, 246, 248)
$form.Controls.Add($footer)
function New-Button($text, $x, $w = 96) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $text; $b.Size = New-Object System.Drawing.Size($w, 30)
    $b.Location = New-Object System.Drawing.Point($x, 13)
    $footer.Controls.Add($b); return $b
}
$btnBack = New-Button "< Back" 330
$btnNext = New-Button "Next >" 432
$btnCancel = New-Button "Cancel" 548
$form.AcceptButton = $btnNext

$pages = @()
function New-Page {
    $p = New-Object System.Windows.Forms.Panel
    $p.Location = New-Object System.Drawing.Point(0, 70)
    $p.Size = New-Object System.Drawing.Size(660, 374)
    $p.Visible = $false
    $form.Controls.Add($p)
    return $p
}
function Add-Label($page, $text, $x, $y, $w = 600, $h = 0, $color = $null, $bold = $false) {
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $text; $l.Location = New-Object System.Drawing.Point($x, $y)
    if ($h -gt 0) { $l.Size = New-Object System.Drawing.Size($w, $h) } else { $l.AutoSize = $true; $l.MaximumSize = New-Object System.Drawing.Size($w, 0) }
    if ($color) { $l.ForeColor = $color }
    if ($bold) { $l.Font = New-Object System.Drawing.Font("Segoe UI Semibold", 9.5) }
    $page.Controls.Add($l); return $l
}
function Add-TextBox($page, $x, $y, $w, $text = "") {
    $t = New-Object System.Windows.Forms.TextBox
    $t.Location = New-Object System.Drawing.Point($x, $y); $t.Width = $w; $t.Text = $text
    $page.Controls.Add($t); return $t
}
function Add-Check($page, $text, $x, $y, $checked) {
    $c = New-Object System.Windows.Forms.CheckBox
    $c.Text = $text; $c.Location = New-Object System.Drawing.Point($x, $y); $c.AutoSize = $true; $c.Checked = $checked
    $page.Controls.Add($c); return $c
}
function Add-Radio($page, $text, $x, $y) {
    $r = New-Object System.Windows.Forms.RadioButton
    $r.Text = $text; $r.Location = New-Object System.Drawing.Point($x, $y); $r.AutoSize = $true
    $page.Controls.Add($r); return $r
}
function Add-PageButton($page, $text, $x, $y, $w = 110) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $text; $b.Location = New-Object System.Drawing.Point($x, $y); $b.Size = New-Object System.Drawing.Size($w, 27)
    $page.Controls.Add($b); return $b
}
$green = [System.Drawing.Color]::FromArgb(46, 125, 50)
$red = [System.Drawing.Color]::FromArgb(198, 40, 40)
$gray = [System.Drawing.Color]::FromArgb(110, 110, 110)
$orange = [System.Drawing.Color]::FromArgb(230, 120, 0)

# ---- Page 0: Welcome ------------------------------------------------------------
$pWelcome = New-Page; $pages += $pWelcome
Add-Label $pWelcome "This will set up BambuStudio to slice for and print on your Snapmaker U1." 24 20 | Out-Null
Add-Label $pWelcome ("It will:`r`n" +
    "   -  add the Snapmaker U1 printer, process and filament profiles to BambuStudio`r`n" +
    "   -  install the Bridge, a small background app that sends prints to the U1 and`r`n" +
    "      powers BambuStudio's Device tab (camera, temperatures, toolheads, filament)`r`n" +
    "   -  help you connect your printer and, if you use it, Spoolman`r`n`r`n" +
    "Your existing presets and Bridge settings are kept.") 24 52 | Out-Null
$lblRunning = Add-Label $pWelcome "" 24 210 600 40 $red
$btnRecheck = Add-PageButton $pWelcome "Check again" 24 250
$btnRecheck.Visible = $false
$lblNode = Add-Label $pWelcome "" 24 300 600 40 $gray

function Update-Welcome {
    if (Test-BambuRunning) {
        $lblRunning.Text = "BambuStudio is open. Please close it, then click Check again."
        $btnRecheck.Visible = $true; $btnNext.Enabled = $false
    } else {
        $lblRunning.Text = ""; $btnRecheck.Visible = $false; $btnNext.Enabled = $true
    }
    $state.NodePath = Find-NodeQuiet
    if ($state.NodePath) {
        $lblNode.Text = "Node.js found: $($state.NodePath)"
    } else {
        $lblNode.Text = "Node.js (needed by the Bridge) isn't installed. The installer will download and install the LTS version for you."
    }
}
$btnRecheck.Add_Click({ Update-Welcome })

# ---- Page 1: Location & options -------------------------------------------------
$pLocation = New-Page; $pages += $pLocation
Add-Label $pLocation "BambuStudio folder" 24 20 600 0 $null $true | Out-Null
$txtBambu = Add-TextBox $pLocation 24 44 500
$btnBrowse = Add-PageButton $pLocation "Browse..." 532 42 100
$lblBambu = Add-Label $pLocation "" 24 74 600 20
Add-Label $pLocation "Options" 24 120 600 0 $null $true | Out-Null
$chkAutoStart = Add-Check $pLocation "Start the Bridge automatically when I log in to Windows (recommended)" 24 144 $true
Add-Label $pLocation "BambuStudio can only send prints and show the Device tab while the Bridge is running." 42 168 580 0 $gray | Out-Null

function Test-BambuDirValid([string]$dir) { return ($dir -and (Test-Path (Join-Path $dir "resources\profiles"))) }
function Update-Location {
    if (Test-BambuDirValid $txtBambu.Text) {
        $lblBambu.ForeColor = $green; $lblBambu.Text = "BambuStudio found."; $btnNext.Enabled = $true
    } else {
        $lblBambu.ForeColor = $red; $lblBambu.Text = "That folder doesn't contain BambuStudio (no resources\profiles folder)."; $btnNext.Enabled = $false
    }
}
$txtBambu.Add_TextChanged({ Update-Location })
$btnBrowse.Add_Click({
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = "Select the folder BambuStudio is installed in (it contains bambu-studio.exe)"
    if ($txtBambu.Text -and (Test-Path $txtBambu.Text)) { $dlg.SelectedPath = $txtBambu.Text }
    if ($dlg.ShowDialog($form) -eq "OK") { $txtBambu.Text = $dlg.SelectedPath }
})

# ---- Page 2: Installing ---------------------------------------------------------
$pInstall = New-Page; $pages += $pInstall
$lblInstall = Add-Label $pInstall "Installing..." 24 16 600 20
$progress = New-Object System.Windows.Forms.ProgressBar
$progress.Location = New-Object System.Drawing.Point(24, 42); $progress.Size = New-Object System.Drawing.Size(610, 16)
$progress.Style = "Marquee"; $pInstall.Controls.Add($progress)
$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Multiline = $true; $txtLog.ReadOnly = $true; $txtLog.ScrollBars = "Vertical"
$txtLog.Font = New-Object System.Drawing.Font("Consolas", 8.5)
$txtLog.BackColor = [System.Drawing.Color]::FromArgb(250, 250, 250)
$txtLog.Location = New-Object System.Drawing.Point(24, 68); $txtLog.Size = New-Object System.Drawing.Size(610, 296)
$pInstall.Controls.Add($txtLog)

function Start-Install {
    $btnNext.Enabled = $false; $btnBack.Enabled = $false; $btnCancel.Enabled = $false
    $state.LogFile = Join-Path $env:TEMP "snapmaker-u1-install.log"
    Remove-Item $state.LogFile -Force -ErrorAction SilentlyContinue
    $autoStart = if ($chkAutoStart.Checked) { "yes" } else { "no" }
    $bambuDir = $txtBambu.Text.TrimEnd('\')
    $q = { param($v) "'" + $v.Replace("'", "''") + "'" }   # PowerShell single-quote escaping
    $cmd = "& $(& $q "$pkgDir\install.ps1") -Unattended -AllowNodeDownload -BambuDir $(& $q $bambuDir) -AutoStart $autoStart *> $(& $q $state.LogFile); exit `$LASTEXITCODE"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "powershell.exe"
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -Command `"$($cmd.Replace('"', '\"'))`""
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $state.Proc = [System.Diagnostics.Process]::Start($psi)
    $state.BambuDir = $bambuDir
}

function Read-InstallLog {
    if (-not (Test-Path $state.LogFile)) { return }
    try {
        $fs = [System.IO.File]::Open($state.LogFile, "Open", "Read", "ReadWrite")
        $sr = New-Object System.IO.StreamReader($fs, $true)
        $text = $sr.ReadToEnd(); $sr.Close()
        if ($text.Length -ne $txtLog.TextLength) {
            $txtLog.Text = $text; $txtLog.SelectionStart = $txtLog.TextLength; $txtLog.ScrollToCaret()
        }
    } catch { }
}

function Complete-Install {
    Read-InstallLog
    $code = $state.Proc.ExitCode
    $state.Proc = $null
    $progress.Style = "Continuous"; $progress.Value = 100
    $btnCancel.Enabled = $true
    $state.Wizard = Join-Path $state.BambuDir "bridge\setup-wizard.js"
    $state.NodePath = Find-NodeQuiet
    $bridgeReady = (Test-Path $state.Wizard) -and (Test-Path (Join-Path $state.BambuDir "bridge\node_modules\express")) -and $state.NodePath
    if ($code -eq 0 -and $bridgeReady) {
        $lblInstall.ForeColor = $green; $lblInstall.Text = "Installed. Next, connect your printer."
        $state.InstallOk = $true; $btnNext.Enabled = $true
    } elseif ($bridgeReady) {
        $lblInstall.ForeColor = $orange; $lblInstall.Text = "Installed with warnings (see the log). You can still continue."
        $state.InstallOk = $true; $btnNext.Enabled = $true
    } else {
        $lblInstall.ForeColor = $red
        $lblInstall.Text = "Installation failed - see the log below. Fix the problem and run install.bat again."
        $btnCancel.Text = "Close"
    }
}

# ---- Page 3: Printer ------------------------------------------------------------
$pPrinter = New-Page; $pages += $pPrinter
Add-Label $pPrinter "How should the Bridge reach your Snapmaker U1?" 24 14 600 0 $null $true | Out-Null
$rbSearch = Add-Radio $pPrinter "Find it on my network" 24 40
$rbIp = Add-Radio $pPrinter "Enter its IP address" 24 64
$rbRemote = Add-Radio $pPrinter "Connect through my home Bridge over Tailscale (this PC is away from home)" 24 88
$rbAuto = Add-Radio $pPrinter "Decide later (the Bridge looks for the printer when it starts)" 24 112

$btnScan = Add-PageButton $pPrinter "Search" 44 142 90
$lstPrinters = New-Object System.Windows.Forms.ListBox
$lstPrinters.Location = New-Object System.Drawing.Point(142, 142); $lstPrinters.Size = New-Object System.Drawing.Size(490, 52)
$pPrinter.Controls.Add($lstPrinters)
$lblIp = Add-Label $pPrinter "Printer IP" 44 206 90
$txtIp = Add-TextBox $pPrinter 142 203 170
$lblPort = Add-Label $pPrinter "Port" 326 206 40
$txtPort = Add-TextBox $pPrinter 366 203 60 "80"
$lblKey = Add-Label $pPrinter "API key" 44 238 90
$txtKey = Add-TextBox $pPrinter 142 235 284
$lblKeyHint = Add-Label $pPrinter "Only if the printer asks for one" 436 238 200 0 $gray
$lblUrl = Add-Label $pPrinter "Home Bridge URL" 44 206 100
$txtUrl = Add-TextBox $pPrinter 152 203 480
$lblUrlHint = Add-Label $pPrinter "e.g. https://home-pc.tailxxxx.ts.net  -  on the home PC run: tailscale serve --bg http://127.0.0.1:13628" 44 232 590 0 $gray
$btnTestPrinter = Add-PageButton $pPrinter "Test connection" 44 280 120
$lblPrinterStatus = Add-Label $pPrinter "" 176 285 450 40
Add-Label $pPrinter "Tip: the U1 shows its IP address under Settings > Network on its touchscreen." 24 340 600 0 $gray | Out-Null

function Update-PrinterMode {
    $search = $rbSearch.Checked; $ip = $rbIp.Checked; $remote = $rbRemote.Checked
    $btnScan.Visible = $search; $lstPrinters.Visible = $search
    foreach ($c in @($lblIp, $txtIp, $lblPort, $txtPort, $lblKey, $txtKey, $lblKeyHint)) { $c.Visible = ($search -or $ip) }
    foreach ($c in @($lblUrl, $txtUrl, $lblUrlHint)) { $c.Visible = $remote }
    $btnTestPrinter.Visible = -not $rbAuto.Checked
    $lblPrinterStatus.Text = ""
}
foreach ($rb in @($rbSearch, $rbIp, $rbRemote, $rbAuto)) { $rb.Add_CheckedChanged({ Update-PrinterMode }) }

$btnScan.Add_Click({
    $btnScan.Enabled = $false; $lstPrinters.Items.Clear(); $lstPrinters.Items.Add("Searching for 5 seconds...") | Out-Null
    Start-NodeHelper @("--scan") {
        param($r)
        $btnScan.Enabled = $true; $lstPrinters.Items.Clear()
        # Windows PowerShell 5.1 returns a JSON array as one object; piping enumerates it
        $found = @($r | ForEach-Object { $_ } | Where-Object { $_ -and $_.ip })
        if (-not $found) {
            $lstPrinters.Items.Add("No printer found - check it's on and on the same network, or enter its IP.") | Out-Null
            return
        }
        foreach ($p in $found) { $lstPrinters.Items.Add("$($p.ip)   $($p.name)") | Out-Null }
        $lstPrinters.SelectedIndex = 0
    }
})
$lstPrinters.Add_SelectedIndexChanged({
    $item = [string]$lstPrinters.SelectedItem
    if ($item -match '^(\d+\.\d+\.\d+\.\d+)') { $txtIp.Text = $Matches[1] }
})

$btnTestPrinter.Add_Click({
    $lblPrinterStatus.ForeColor = $gray; $lblPrinterStatus.Text = "Testing..."
    if ($rbRemote.Checked) {
        $url = $txtUrl.Text.Trim().TrimEnd('/')
        if ($url -and $url -notmatch '^https?://') { $url = "https://$url"; $txtUrl.Text = $url }
        Start-NodeHelper @("--test-bridge", $url) {
            param($r)
            if ($r -and $r.ok) { $lblPrinterStatus.ForeColor = $green; $lblPrinterStatus.Text = "Reachable." }
            else { $lblPrinterStatus.ForeColor = $red; $lblPrinterStatus.Text = "Not reachable. Check Tailscale is connected on both PCs and the URL is right." }
        }
    } else {
        Start-NodeHelper @("--test-printer", $txtIp.Text.Trim(), $txtPort.Text.Trim(), $txtKey.Text.Trim()) {
            param($r)
            if ($r -and $r.ok) {
                $lblPrinterStatus.ForeColor = $green; $lblPrinterStatus.Text = "Connected to the printer."
            } elseif ($r -and $r.auth) {
                $lblPrinterStatus.ForeColor = $orange; $lblPrinterStatus.Text = "The printer wants an API key - enter it above and test again."
            } else {
                $err = if ($r) { $r.error } else { "no answer" }
                $lblPrinterStatus.ForeColor = $red; $lblPrinterStatus.Text = "Couldn't connect ($err)."
            }
        }
    }
})

# ---- Page 4: Spoolman -----------------------------------------------------------
$pSpool = New-Page; $pages += $pSpool
$chkSpool = Add-Check $pSpool "Track filament usage in Spoolman" 24 16 $false
Add-Label $pSpool "When a print finishes, the filament each toolhead used is subtracted from the spool on it." 42 40 580 0 $gray | Out-Null
$lblSpUrl = Add-Label $pSpool "Spoolman URL" 42 76 100
$txtSpUrl = Add-TextBox $pSpool 150 73 360
$btnSpTest = Add-PageButton $pSpool "Connect" 520 71 112
$lblSpStatus = Add-Label $pSpool "" 150 100 480 20
$spCombos = @()
for ($i = 0; $i -lt 4; $i++) {
    Add-Label $pSpool "Toolhead $($i + 1)" 42 (132 + $i * 32) 100 | Out-Null
    $cb = New-Object System.Windows.Forms.ComboBox
    $cb.DropDownStyle = "DropDownList"; $cb.Location = New-Object System.Drawing.Point(150, (129 + $i * 32)); $cb.Width = 482
    $pSpool.Controls.Add($cb); $spCombos += $cb
}
$chkAutoTrack = Add-Check $pSpool "Also track prints started from the printer screen or the Snapmaker app" 42 262 $true

function Set-SpoolCombos($spools, $assigned) {
    for ($i = 0; $i -lt 4; $i++) {
        $cb = $spCombos[$i]; $cb.Items.Clear(); $cb.Items.Add("(none)") | Out-Null
        foreach ($s in $spools) { $cb.Items.Add($s.label) | Out-Null }
        $cb.SelectedIndex = 0
        $want = $null
        if ($assigned) { $want = $assigned.PSObject.Properties["$i"] }
        if ($want) {
            for ($j = 0; $j -lt $spools.Count; $j++) {
                if ([string]$spools[$j].id -eq [string]$want.Value) { $cb.SelectedIndex = $j + 1 }
            }
        }
    }
}
function Update-SpoolEnabled {
    $on = $chkSpool.Checked
    foreach ($c in @($lblSpUrl, $txtSpUrl, $btnSpTest, $lblSpStatus, $chkAutoTrack) + $spCombos) { $c.Enabled = $on }
}
$chkSpool.Add_CheckedChanged({ Update-SpoolEnabled })
$btnSpTest.Add_Click({
    $url = $txtSpUrl.Text.Trim().TrimEnd('/')
    if ($url -and $url -notmatch '^https?://') { $url = "http://$url"; $txtSpUrl.Text = $url }
    $lblSpStatus.ForeColor = $gray; $lblSpStatus.Text = "Connecting..."
    Start-NodeHelper @("--test-spoolman", $url) {
        param($r)
        if ($r -and $r.ok) {
            $state.Spools = @($r.spools)
            $lblSpStatus.ForeColor = $green; $lblSpStatus.Text = "Connected - $($state.Spools.Count) spools. Pick the spool on each toolhead."
            $assigned = $null
            if ($state.Config -and $state.Config.spoolman) { $assigned = $state.Config.spoolman.tools }
            Set-SpoolCombos $state.Spools $assigned
        } else {
            $err = if ($r) { $r.error } else { "no answer" }
            $lblSpStatus.ForeColor = $red; $lblSpStatus.Text = "Couldn't connect ($err)."
        }
    }
})

# ---- Page 5: Finish -------------------------------------------------------------
$pFinish = New-Page; $pages += $pFinish
Add-Label $pFinish "Who can open the Bridge?" 24 16 600 0 $null $true | Out-Null
$rbLocal = Add-Radio $pFinish "Only this computer (recommended)" 24 40
$rbTailnet = Add-Radio $pFinish "This computer and my Tailscale devices (to print from away)" 24 64
$rbAll = Add-Radio $pFinish "Any device on my network (not recommended - there is no password)" 24 88
$chkOpen = Add-Check $pFinish "Open the Bridge page in my browser when I click Finish" 24 136 $true
$lblSummary = Add-Label $pFinish "" 24 176 610 150 $gray
$lblFinishStatus = Add-Label $pFinish "" 24 330 610 30

function Get-Settings {
    $s = @{}
    if ($rbRemote.Checked) {
        $s.upstream = $txtUrl.Text.Trim().TrimEnd('/')
    } elseif ($rbSearch.Checked -or $rbIp.Checked) {
        if ($txtIp.Text.Trim()) {
            $port = 0; [int]::TryParse($txtPort.Text.Trim(), [ref]$port) | Out-Null
            if ($port -le 0) { $port = 80 }
            $s.host = $txtIp.Text.Trim(); $s.port = $port; $s.apikey = $txtKey.Text.Trim(); $s.upstream = ""
        }
    }
    $s.bind = if ($rbTailnet.Checked) { "tailnet" } elseif ($rbAll.Checked) { "0.0.0.0" } else { "127.0.0.1" }
    $tools = @{}
    for ($i = 0; $i -lt 4; $i++) {
        $idx = $spCombos[$i].SelectedIndex
        if ($idx -gt 0 -and $idx -le $state.Spools.Count) { $tools["$i"] = [int]$state.Spools[$idx - 1].id }
    }
    $sp = @{ enabled = $chkSpool.Checked; url = $txtSpUrl.Text.Trim().TrimEnd('/'); autoTrack = $chkAutoTrack.Checked }
    # Keep existing assignments if the spool list was never loaded this session
    if ($state.Spools.Count -gt 0) { $sp.tools = $tools }
    $s.spoolman = $sp
    return $s
}

function Update-Summary {
    $s = Get-Settings
    $printer = if ($s.upstream) { "through $($s.upstream)" } elseif ($s.host) { "$($s.host):$($s.port)" } else { "found automatically when the Bridge starts" }
    $spool = if ($s.spoolman.enabled) { "on ($($s.spoolman.url))" } else { "off" }
    $auto = if ($chkAutoStart.Checked) { "yes" } else { "no" }
    $lblSummary.Text = "Summary`r`n   Printer:  $printer`r`n   Spoolman:  $spool`r`n   Start at login:  $auto`r`n`r`n" +
        "You can change any of this later with configure.bat, or from the gear icon and the Spools page in the Bridge."
}
foreach ($rb in @($rbLocal, $rbTailnet, $rbAll)) { $rb.Add_CheckedChanged({ Update-Summary }) }

function Save-AndFinish {
    $btnNext.Enabled = $false; $btnBack.Enabled = $false
    $lblFinishStatus.ForeColor = $gray; $lblFinishStatus.Text = "Saving settings and restarting the Bridge..."
    $form.Refresh()
    # Callbacks run later from the timer, so anything they need lives in $state.
    $state.PatchFile = [System.IO.Path]::GetTempFileName()
    [System.IO.File]::WriteAllText($state.PatchFile, (Get-Settings | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
    Start-NodeHelper @("--merge-config", $state.PatchFile) {
        param($r)
        Remove-Item $state.PatchFile -Force -ErrorAction SilentlyContinue
        if (-not ($r -and $r.ok)) {
            $lblFinishStatus.ForeColor = $red; $lblFinishStatus.Text = "Couldn't save settings. Run configure.bat to try again."
            $btnNext.Enabled = $true; $btnBack.Enabled = $true
            return
        }
        $vbs = "$env:APPDATA\BambuStudio-Bridge\start-hidden.vbs"
        $running = $false
        if (Test-Path $vbs) { $running = Start-BridgeAndWait -VbsPath $vbs -BambuDir $state.BambuDir -StopExistingFirst }
        if ($chkOpen.Checked) { Start-Process "http://127.0.0.1:13628/" }
        if ($running) {
            [System.Windows.Forms.MessageBox]::Show($form, "All set! Start BambuStudio, add the printer (Snapmaker > Snapmaker U1) and slice away.", "Setup complete", "OK", "Information") | Out-Null
        } else {
            [System.Windows.Forms.MessageBox]::Show($form, "Settings were saved, but the Bridge didn't start. Check %APPDATA%\BambuStudio-Bridge\bridge.log, or restart the PC.", "Setup complete", "OK", "Warning") | Out-Null
        }
        $form.Close()
    }
}

# ---- Navigation -----------------------------------------------------------------
$headings = @(
    @("Welcome", "Snapmaker U1 for BambuStudio  v$Version"),
    @("Where is BambuStudio?", "Choose the install folder and a couple of options"),
    @("Installing", "This takes a minute or two"),
    @("Connect your printer", "How the Bridge talks to your Snapmaker U1"),
    @("Spoolman (optional)", "Keep track of how much filament is left on each spool"),
    @("Almost done", "Remote access and a final check")
)
$script:pageIndex = 0
function Show-Page([int]$i) {
    $script:pageIndex = $i
    for ($j = 0; $j -lt $pages.Count; $j++) { $pages[$j].Visible = ($j -eq $i) }
    $title.Text = $headings[$i][0]; $subtitle.Text = $headings[$i][1]
    $btnBack.Enabled = ($i -gt 0 -and $i -ne 2 -and $i -ne 3)
    $btnNext.Enabled = $true
    $btnNext.Text = "Next >"
    switch ($i) {
        0 { Update-Welcome }
        1 { $btnNext.Text = "Install"; Update-Location }
        2 { Start-Install }
        5 { $btnNext.Text = "Finish"; Update-Summary }
    }
}

$btnNext.Add_Click({
    switch ($script:pageIndex) {
        1 {
            if (Test-BambuRunning) {
                [System.Windows.Forms.MessageBox]::Show($form, "Please close BambuStudio first.", "BambuStudio is open") | Out-Null
                return
            }
            Show-Page 2
        }
        3 {
            if ($rbIp.Checked -and -not $txtIp.Text.Trim()) { $lblPrinterStatus.ForeColor = $red; $lblPrinterStatus.Text = "Enter the printer's IP address."; return }
            if ($rbRemote.Checked -and -not $txtUrl.Text.Trim()) { $lblPrinterStatus.ForeColor = $red; $lblPrinterStatus.Text = "Enter your home Bridge URL."; return }
            Show-Page 4
        }
        4 {
            if ($chkSpool.Checked -and -not $txtSpUrl.Text.Trim()) { $lblSpStatus.ForeColor = $red; $lblSpStatus.Text = "Enter your Spoolman URL, or untick Spoolman."; return }
            Show-Page 5
        }
        5 { Save-AndFinish }
        default { Show-Page ($script:pageIndex + 1) }
    }
})
$btnBack.Add_Click({ if ($script:pageIndex -gt 0) { Show-Page ($script:pageIndex - 1) } })
$btnCancel.Add_Click({ $form.Close() })
$form.Add_FormClosing({
    param($s, $e)
    if ($state.Proc -and -not $state.Proc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show($form, "Please wait for the installation to finish.", "Installing") | Out-Null
        $e.Cancel = $true
    }
})

# Polls the background install and node helpers (keeps the window responsive).
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 300
$timer.Add_Tick({
    if ($state.Proc) {
        Read-InstallLog
        if ($state.Proc.HasExited) { Complete-Install; Load-ExistingSettings }
    }
    $job = $state.Job
    if ($job -and $job.Proc.HasExited) {
        $state.Job = $null
        & $job.Done (Read-HelperResult $job)
    } elseif ($job -and ((Get-Date) - $job.Started).TotalSeconds -gt 30) {
        try { $job.Proc.Kill() } catch { }
        $state.Job = $null
        & $job.Done $null
    }
})

# Pre-fill the printer/Spoolman pages from the existing bridge_config.json.
function Load-ExistingSettings {
    if (-not $state.InstallOk) { return }
    Start-NodeHelper @("--show-config") {
        param($cfg)
        $state.Config = $cfg
        $rbSearch.Checked = $true
        if ($cfg) {
            if ($cfg.upstream) { $rbRemote.Checked = $true; $txtUrl.Text = $cfg.upstream }
            elseif ($cfg.host) { $rbIp.Checked = $true; $txtIp.Text = $cfg.host; if ($cfg.port) { $txtPort.Text = [string]$cfg.port }; if ($cfg.apikey) { $txtKey.Text = $cfg.apikey } }
            switch ($cfg.bind) { "tailnet" { $rbTailnet.Checked = $true } "0.0.0.0" { $rbAll.Checked = $true } default { $rbLocal.Checked = $true } }
            if ($cfg.spoolman) {
                $chkSpool.Checked = [bool]$cfg.spoolman.enabled
                if ($cfg.spoolman.url) { $txtSpUrl.Text = $cfg.spoolman.url }
                if ($cfg.spoolman.autoTrack -eq $false) { $chkAutoTrack.Checked = $false }
            }
        } else { $rbLocal.Checked = $true }
        Update-PrinterMode; Update-SpoolEnabled
        if ($chkSpool.Checked -and $txtSpUrl.Text) { $btnSpTest.PerformClick() }
    }
}

# ---- Start ----------------------------------------------------------------------
$detected = Get-BambuStudioDirCandidates | Where-Object { Test-BambuDirValid $_ } | Select-Object -First 1
if ($detected) { $txtBambu.Text = $detected }
$rbSearch.Checked = $true; $rbLocal.Checked = $true
Update-PrinterMode; Set-SpoolCombos @() $null; Update-SpoolEnabled
$timer.Start()
Show-Page 0
Write-Diag "Window ready (BambuStudio detected at: $detected)"
# Show and activate explicitly before the message loop: if Windows swallows the
# first show (window started hidden), Run() shows it again.
$form.Show()
$form.Activate()
[System.Windows.Forms.Application]::Run($form)
Write-Diag "Window closed"
