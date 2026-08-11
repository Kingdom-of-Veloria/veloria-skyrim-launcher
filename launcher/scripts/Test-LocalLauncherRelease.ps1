[CmdletBinding()]
param(
    [string]$ReleaseRoot = '',
    [string]$InstallerPath = ''
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$launcherRoot = Join-Path $repositoryRoot 'launcher'
if (-not $ReleaseRoot) { $ReleaseRoot = Join-Path $repositoryRoot '.staff-alpha\local-release' }
$release = (Resolve-Path -LiteralPath $ReleaseRoot).Path
if (-not $InstallerPath) {
    $installer = Get-Item -LiteralPath (Join-Path $launcherRoot 'src-tauri\target\release\bundle\nsis\Kingdoms of Veloria Launcher_0.0.33_x64-setup.exe') -ErrorAction SilentlyContinue
    if ($null -eq $installer) { throw 'local_installer_missing' }
    $InstallerPath = $installer.FullName
}
$installerFile = Get-Item -LiteralPath $InstallerPath

$profilePath = Join-Path $release 'local-test-profile.json'
$manifestPath = Join-Path $release 'manifest-v2.json'
$signaturePath = Join-Path $release 'manifest-v2.sig'
$capsuleEvidencePath = Join-Path $release 'capsule-evidence.json'
$runtimeInventoryPath = Join-Path $release 'local-world-runtime\local-world-runtime-inventory.json'
$buildEvidencePath = Join-Path $release 'build-evidence.json'
$wallpaperPath = Join-Path $launcherRoot 'src\assets\veloria-local-test-wallpaper.png'
foreach ($required in @($profilePath, $manifestPath, $signaturePath, $capsuleEvidencePath, $runtimeInventoryPath, $buildEvidencePath, $wallpaperPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw 'local_release_incomplete' }
}

$profile = Get-Content -Raw -LiteralPath $profilePath | ConvertFrom-Json
$capsuleEvidence = Get-Content -Raw -LiteralPath $capsuleEvidencePath | ConvertFrom-Json
$buildEvidence = Get-Content -Raw -LiteralPath $buildEvidencePath | ConvertFrom-Json
if ($profile.label -ne 'LOCAL STAFF TEST') { throw 'local_profile_label_invalid' }
foreach ($property in @('apiOrigin', 'websocketOrigin', 'manifestUrl')) {
    $uri = $null
    if (-not [Uri]::TryCreate([string]$profile.$property, [UriKind]::Absolute, [ref]$uri) -or
        @('127.0.0.1', 'localhost') -notcontains $uri.Host) {
        throw 'local_profile_origin_invalid'
    }
}
if (@('127.0.0.1', 'localhost') -notcontains [string]$profile.skyMpHost) {
    throw 'local_profile_skymp_invalid'
}
if ([DateTimeOffset]::Parse([string]$profile.expiresAt) -le [DateTimeOffset]::UtcNow) {
    throw 'local_profile_expired'
}
if ((Get-Item -LiteralPath $signaturePath).Length -ne 64) { throw 'local_signature_invalid' }
if ($capsuleEvidence.privateKeyRetained -ne $false) { throw 'local_private_key_retained' }
if ($capsuleEvidence.prerequisiteBundleCount -ne 1) { throw 'local_prerequisite_bundle_missing' }
$manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
$bundle = @($manifest.prerequisite_bundles)
if ($bundle.Count -ne 1 -or
    $bundle[0].component_id -ne 'skymp-client' -or
    $bundle[0].redistribution -ne 'gpl-3.0' -or
    $bundle[0].source_revision -ne 'd85f18d808f877401c4e20484d2c2f6f73cf9caa') {
    throw 'local_prerequisite_bundle_invalid'
}
$packagePath = Join-Path $release 'packages\skymp-client.zip'
if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf) -or
    (Get-Item -LiteralPath $packagePath).Length -ne [long]$bundle[0].archive_size -or
    (Get-FileHash -Algorithm SHA256 -LiteralPath $packagePath).Hash.ToLowerInvariant() -ne [string]$bundle[0].archive_sha256) {
    throw 'local_prerequisite_package_invalid'
}

$privateFiles = @(Get-ChildItem -LiteralPath $release -Recurse -File | Where-Object {
    @('.pem', '.key') -contains $_.Extension.ToLowerInvariant() -or
    $_.Name -match '(?i)private|secret|ticket|password|pairing-code'
})
$privateKeyRetained = $privateFiles.Count -gt 0
if ($privateKeyRetained) { throw 'local_private_material_present' }

$wallpaperSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $wallpaperPath).Hash.ToLowerInvariant()
if ($wallpaperSha256 -ne '3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288') {
    throw 'local_wallpaper_invalid'
}

$manifestSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
$signatureSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $signaturePath).Hash.ToLowerInvariant()
if ($manifestSha256 -ne [string]$capsuleEvidence.manifestSha256 -or
    $signatureSha256 -ne [string]$capsuleEvidence.signatureSha256) {
    throw 'local_capsule_digest_mismatch'
}

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'audit-installer.ps1') -LocalReleaseRoot $release | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'local_installer_audit_failed' }

$installerSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $installerFile.FullName).Hash.ToLowerInvariant()
$runtimeInventorySha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $runtimeInventoryPath).Hash.ToLowerInvariant()
if ($runtimeInventorySha256 -ne [string]$buildEvidence.runtimeInventorySha256 -or
    $installerSha256 -ne [string]$buildEvidence.installerSha256 -or
    [string]$buildEvidence.pinnedSkyMpRevision -ne 'd85f18d808f877401c4e20484d2c2f6f73cf9caa') {
    throw 'local_build_evidence_mismatch'
}
$assetCount = @(Get-ChildItem -LiteralPath (Join-Path $release 'files') -Recurse -File).Count
if ($assetCount -ne [int]$capsuleEvidence.assetCount) { throw 'local_capsule_asset_count_mismatch' }
$report = [ordered]@{
    schemaVersion = 1
    status = 'verified'
    completedAtUtc = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    checkCount = 9
    assetCount = $assetCount
    wallpaperSha256 = $wallpaperSha256
    manifestSha256 = $manifestSha256
    installerSha256 = $installerSha256
    runtimeInventorySha256 = $runtimeInventorySha256
    privateKeyRetained = $false
    trustedProductionRelease = $false
    humanPlaytestComplete = $false
}
$report | ConvertTo-Json -Compress
