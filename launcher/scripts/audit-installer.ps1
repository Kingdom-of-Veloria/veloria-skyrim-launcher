[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$launcherRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $launcherRoot 'src-tauri\tauri.conf.json'
$capabilityPath = Join-Path $launcherRoot 'src-tauri\capabilities\default.json'
$bundleRoot = Join-Path $launcherRoot 'src-tauri\target\release\bundle'
$failures = [System.Collections.Generic.List[string]]::new()
$manifestPath = Join-Path $launcherRoot 'public\manifest-v2.json'
$signaturePath = Join-Path $launcherRoot 'public\manifest-v2.sig'

function Add-Failure([string]$Message) {
    $failures.Add($Message)
}

$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$targets = @($config.bundle.targets)

if ($config.bundle.active -ne $true) {
    Add-Failure 'Tauri bundling must be active.'
}
if ($targets -notcontains 'nsis') {
    Add-Failure 'The only approved installer target must include NSIS.'
}
if ($config.version -ne '0.1.0') {
    Add-Failure 'The test installer version must be 0.1.0.'
}
if ($config.identifier -ne 'com.kingdomsofveloria.launcher') {
    Add-Failure 'The application identifier changed unexpectedly.'
}
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Add-Failure 'The bundled offline manifest is missing.'
}
if (-not (Test-Path -LiteralPath $signaturePath -PathType Leaf)) {
    Add-Failure 'The bundled detached signature is missing.'
} elseif ((Get-Item -LiteralPath $signaturePath).Length -ne 64) {
    Add-Failure 'The bundled detached Ed25519 signature must be exactly 64 bytes.'
}

$capabilityText = Get-Content -Raw -LiteralPath $capabilityPath
$forbiddenPermissions = @('shell:', 'process:', 'updater:', 'http:', 'fs:allow-', 'fs:scope')
foreach ($permission in $forbiddenPermissions) {
    if ($capabilityText.IndexOf($permission, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        Add-Failure "Forbidden Tauri permission detected: $permission"
    }
}

$scanRoots = @(
    (Join-Path $launcherRoot 'src'),
    (Join-Path $launcherRoot 'src-tauri\src'),
    (Join-Path $launcherRoot 'src-tauri\capabilities'),
    $configPath,
    (Join-Path $launcherRoot 'index.html'),
    (Join-Path $launcherRoot 'package.json'),
    (Join-Path $launcherRoot 'README.md')
)
if (Test-Path -LiteralPath $bundleRoot) {
    $scanRoots += $bundleRoot
}

$files = foreach ($root in $scanRoots) {
    if (Test-Path -LiteralPath $root -PathType Leaf) {
        Get-Item -LiteralPath $root
    } elseif (Test-Path -LiteralPath $root -PathType Container) {
        Get-ChildItem -LiteralPath $root -Recurse -File
    }
}

$forbiddenExtensions = @('.esm', '.bsa', '.ba2', '.pem', '.key')
foreach ($file in $files) {
    if ($forbiddenExtensions -contains $file.Extension.ToLowerInvariant()) {
        Add-Failure "Forbidden packaged file type: $($file.FullName)"
    }
}

$textExtensions = @('.html', '.json', '.md', '.rs', '.toml', '.ts', '.tsx', '.css', '.js')
$forbiddenText = @(
    ('BEGIN PRIVATE' + ' KEY'),
    ('github' + '_pat_'),
    ('VPS' + '_SSH_KEY')
)
foreach ($file in $files | Where-Object { $textExtensions -contains $_.Extension.ToLowerInvariant() }) {
    $content = Get-Content -Raw -LiteralPath $file.FullName
    foreach ($term in $forbiddenText) {
        if ($content.IndexOf($term, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            Add-Failure "Forbidden secret marker detected in $($file.FullName)"
        }
    }
}

if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ -ErrorAction Continue }
    exit 1
}

Write-Host 'VELORIA_INSTALLER_AUDIT_OK'
