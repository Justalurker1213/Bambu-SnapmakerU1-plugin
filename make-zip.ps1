# Build the release ZIP on Windows: dist\Snapmaker-U1-BambuStudio-v<version>.zip
# (Same contents as scripts/make-release.sh; version from bridge-node\package.json.)
$ErrorActionPreference = "Stop"
$repo = $PSScriptRoot
$version = (Get-Content "$repo\bridge-node\package.json" -Raw | ConvertFrom-Json).version
$name = "Snapmaker-U1-BambuStudio-v$version"
New-Item -ItemType Directory -Force -Path "$repo\dist" | Out-Null
$zipPath = "$repo\dist\$name.zip"
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$topItems = @(
    "install.bat", "install-console.bat", "install-gui.ps1", "install.ps1", "install-common.psm1",
    "configure.bat", "configure.ps1", "configure.sh",
    "reinstall.bat", "reinstall.ps1", "uninstall.bat", "uninstall.ps1",
    "install.sh", "reinstall.sh", "uninstall.sh",
    "Snapmaker.json", "Snapmaker",
    "bridge", "bridge-node",
    "README.md", "traps.md", "LICENSE"
)
# never shipped
$skipNames = @("node_modules", "dist", "test", ".git", "package-lock.json")

$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    function Add-FileToZip([string]$absPath, [string]$entryName) {
        # Forward slashes: backslash entry names break unzip on Linux/macOS
        $entry = $zip.CreateEntry("$name/" + $entryName.Replace('\', '/'), [System.IO.Compression.CompressionLevel]::Optimal)
        $es = $entry.Open(); $fs = [System.IO.File]::OpenRead($absPath)
        try { $fs.CopyTo($es) } finally { $fs.Dispose(); $es.Dispose() }
    }
    foreach ($item in $topItems) {
        $abs = Join-Path $repo $item
        if (-not (Test-Path $abs)) { throw "missing: $item" }
        if (Test-Path $abs -PathType Leaf) {
            Add-FileToZip $abs $item
        } else {
            $files = Get-ChildItem $abs -Recurse -File | Where-Object {
                $rel = $_.FullName.Substring($abs.Length + 1)
                -not ($skipNames | Where-Object { $rel -eq $_ -or $rel -like "$_\*" -or $rel -like "*\$_\*" })
            }
            foreach ($f in $files) { Add-FileToZip $f.FullName ($item + "\" + $f.FullName.Substring($abs.Length + 1)) }
        }
    }
} finally {
    $zip.Dispose()
}

$size = (Get-Item $zipPath).Length
Write-Host "Zip created: $zipPath ($([math]::Round($size/1MB, 2)) MB)" -ForegroundColor Green
