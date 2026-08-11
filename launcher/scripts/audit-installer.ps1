[CmdletBinding()]
param(
    [string]$LocalReleaseRoot = '',
    [switch]$ContractOnly
)

$ErrorActionPreference = 'Stop'
$launcherRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $launcherRoot 'src-tauri\tauri.conf.json'
$capabilityPath = Join-Path $launcherRoot 'src-tauri\capabilities\default.json'
$bundleRoot = Join-Path $launcherRoot 'src-tauri\target\release\bundle'
$failures = [System.Collections.Generic.List[string]]::new()
$manifestPath = Join-Path $launcherRoot 'public\manifest-v2.json'
$signaturePath = Join-Path $launcherRoot 'public\manifest-v2.sig'
$wallpaperPath = Join-Path $launcherRoot 'src\assets\veloria-local-test-wallpaper.png'
$expectedWallpaperSha256 = '3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288'
$expectedWallpaperLength = 2728524
$requiredSource = @(
    'src-tauri\src\auth.rs',
    'src-tauri\src\admission.rs',
    'src-tauri\src\readiness.rs',
    'src-tauri\src\launch.rs'
)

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
if ($config.version -ne '0.0.33') {
    Add-Failure 'The unified test installer version must be 0.0.33.'
}
$releaseWrapper = Get-Content -Raw -LiteralPath (Join-Path $launcherRoot 'scripts\New-LocalTestRelease.ps1')
if ($releaseWrapper.IndexOf("externalBin = @('binaries/local-world-host')", [StringComparison]::Ordinal) -lt 0) {
    Add-Failure 'The Local World host sidecar is not declared by the release configuration.'
}
if ($config.identifier -ne 'com.kingdomsofveloria.launcher') {
    Add-Failure 'The application identifier changed unexpectedly.'
}
if ($config.app.windows[0].title -notmatch 'Local Staff Test') {
    Add-Failure 'The LOCAL STAFF TEST window label is missing.'
}
if (-not (Test-Path -LiteralPath $wallpaperPath -PathType Leaf)) {
    Add-Failure 'The approved local launcher wallpaper is missing.'
} else {
    $wallpaper = Get-Item -LiteralPath $wallpaperPath
    $wallpaperHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $wallpaperPath).Hash.ToLowerInvariant()
    if ($wallpaperHash -ne $expectedWallpaperSha256 -or $wallpaper.Length -ne $expectedWallpaperLength) {
        Add-Failure 'The approved local launcher wallpaper bytes changed.'
    }
}
foreach ($relative in $requiredSource) {
    if (-not (Test-Path -LiteralPath (Join-Path $launcherRoot $relative) -PathType Leaf)) {
        Add-Failure "Required unified launcher module is missing: $relative"
    }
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

$forbiddenExtensions = @('.esm', '.bsa', '.ba2', '.pem', '.key', '.asar', '.7z', '.zip')
foreach ($file in $files) {
    if ($forbiddenExtensions -contains $file.Extension.ToLowerInvariant()) {
        Add-Failure "Forbidden packaged file type: $($file.FullName)"
    }
}

$forbiddenBundleNames = @(
    'local-test-profile.json',
    'skse64_loader.exe',
    'Open Cities Skyrim.esp',
    'skymp5-client.js',
    'skymp5-client-settings.txt',
    'auth-data-no-load.js',
    'cmd.exe',
    'powershell.exe',
    'session-ticket.txt',
    'pairing-code.txt',
    'password.txt'
)
if (Test-Path -LiteralPath $bundleRoot -PathType Container) {
    foreach ($name in $forbiddenBundleNames) {
        if (Get-ChildItem -LiteralPath $bundleRoot -Recurse -File -Filter $name) {
            Add-Failure "Forbidden bundled file detected: $name"
        }
    }
}

$textExtensions = @('.html', '.json', '.md', '.rs', '.toml', '.ts', '.tsx', '.css', '.js')
$forbiddenText = @(
    ('BEGIN PRIVATE' + ' KEY'),
    ('github' + '_pat_'),
    ('VPS' + '_SSH_KEY')
    ('secure_runtime' + '_pass'),
    ('X-Service' + '-Secret')
)
foreach ($file in $files | Where-Object { $textExtensions -contains $_.Extension.ToLowerInvariant() }) {
    $content = Get-Content -Raw -LiteralPath $file.FullName
    foreach ($term in $forbiddenText) {
        if ($content.IndexOf($term, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            Add-Failure "Forbidden secret marker detected in $($file.FullName)"
        }
    }
}

$commandSource = Get-Content -Raw -LiteralPath (Join-Path $launcherRoot 'src-tauri\src\commands.rs')
foreach ($handler in @('login', 'restore_session', 'verify_installation', 'repair_installation', 'launch_game')) {
    if ($commandSource.IndexOf("fn $handler", [StringComparison]::Ordinal) -lt 0) {
        Add-Failure "Required native command is missing: $handler"
    }
}

$authSource = Get-Content -Raw -LiteralPath (Join-Path $launcherRoot 'src-tauri\src\auth.rs')
if ($authSource.IndexOf('https://api.kingdomsofveloria.com', [StringComparison]::Ordinal) -lt 0) {
    Add-Failure 'The production account origin is not pinned in the native client.'
}

if ($LocalReleaseRoot) {
    $resolvedReleaseRoot = (Resolve-Path -LiteralPath $LocalReleaseRoot).Path
    $profilePath = Join-Path $resolvedReleaseRoot 'local-test-profile.json'
    $runtimeInventoryPath = Join-Path $resolvedReleaseRoot 'local-world-runtime\local-world-runtime-inventory.json'
    $buildEvidencePath = Join-Path $resolvedReleaseRoot 'build-evidence.json'
    if (-not (Test-Path -LiteralPath $runtimeInventoryPath -PathType Leaf)) {
        Add-Failure 'The signed runtime inventory is missing.'
    }
    if (Test-Path -LiteralPath $buildEvidencePath -PathType Leaf) {
        $buildEvidence = Get-Content -Raw -LiteralPath $buildEvidencePath | ConvertFrom-Json
        if ($buildEvidence.runtimeInventorySha256 -and (Test-Path -LiteralPath $runtimeInventoryPath)) {
            $runtimeDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath $runtimeInventoryPath).Hash.ToLowerInvariant()
            if ($runtimeDigest -ne [string]$buildEvidence.runtimeInventorySha256) { Add-Failure 'Runtime inventory evidence mismatch.' }
        }
    }
    if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) {
        Add-Failure 'The Local Staff Test capsule profile is missing.'
    } else {
        $profile = Get-Content -Raw -LiteralPath $profilePath | ConvertFrom-Json
        if ($profile.label -ne 'LOCAL STAFF TEST') {
            Add-Failure 'The capsule is not labeled LOCAL STAFF TEST.'
        }
        foreach ($property in @('apiOrigin', 'websocketOrigin', 'manifestUrl')) {
            $value = [string]$profile.$property
            $uri = $null
            if (-not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or
                @('127.0.0.1', 'localhost') -notcontains $uri.Host) {
                Add-Failure "The local capsule endpoint is not loopback-only: $property"
            }
        }
        if (@('127.0.0.1', 'localhost') -notcontains [string]$profile.skyMpHost) {
            Add-Failure 'The local capsule SkyMP host is not loopback-only.'
        }
    }
    $privateFiles = @(Get-ChildItem -LiteralPath $resolvedReleaseRoot -Recurse -File | Where-Object {
        @('.pem', '.key') -contains $_.Extension.ToLowerInvariant() -or
        $_.Name -match '(?i)^(private-key|secret-key|session-ticket|pairing-code)([._-].*)?$|^password\.txt$|^credentials\.json$'
    })
    $privateKeyRetained = $privateFiles.Count -gt 0
    if ($privateKeyRetained) {
        Add-Failure 'The local capsule retained a private key or plaintext credential artifact.'
    }
    $localManifestPath = Join-Path $resolvedReleaseRoot 'manifest-v2.json'
    $localPackagePath = Join-Path $resolvedReleaseRoot 'packages\skymp-client.zip'
    if (-not (Test-Path -LiteralPath $localManifestPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath $localPackagePath -PathType Leaf)) {
        Add-Failure 'The signed local SkyMP package is missing.'
    } else {
        $localManifest = Get-Content -Raw -LiteralPath $localManifestPath | ConvertFrom-Json
        $prerequisite_bundles = @($localManifest.prerequisite_bundles)
        if ($prerequisite_bundles.Count -ne 1 -or
            $prerequisite_bundles[0].component_id -ne 'skymp-client' -or
            $prerequisite_bundles[0].redistribution -ne 'gpl-3.0' -or
            (Get-Item -LiteralPath $localPackagePath).Length -ne [long]$prerequisite_bundles[0].archive_size -or
            (Get-FileHash -Algorithm SHA256 -LiteralPath $localPackagePath).Hash.ToLowerInvariant() -ne [string]$prerequisite_bundles[0].archive_sha256) {
            Add-Failure 'The signed local SkyMP package does not match its manifest.'
        }
    }
}

if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ -ErrorAction Continue }
    exit 1
}

Write-Host 'VELORIA_INSTALLER_AUDIT_OK'
