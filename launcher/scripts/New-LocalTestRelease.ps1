[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$NodePath,
    [Parameter(Mandatory = $true)]
    [string]$PnpmPath,
    [Parameter(Mandatory = $true)]
    [string]$PythonPath,
    [Parameter(Mandatory = $true)]
    [string]$SkyrimRoot,
    [string]$WorkingRoot = '',
    [string]$SkyMpSourceCache = ''
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$env:PYTHONPATH = $repositoryRoot
$env:PYTHONPATH += [IO.Path]::PathSeparator + (Join-Path $repositoryRoot 'src')
$node = (Resolve-Path -LiteralPath $NodePath).Path
$pnpm = (Resolve-Path -LiteralPath $PnpmPath).Path
$python = (Resolve-Path -LiteralPath $PythonPath).Path
if ((& $node --version).Trim() -ne 'v22.23.2') { throw 'local_release_node_invalid' }
if ((& $node $pnpm --version).Trim() -ne '11.9.0') { throw 'local_release_pnpm_invalid' }

$workingBase = if ([string]::IsNullOrWhiteSpace($WorkingRoot)) {
    Join-Path $repositoryRoot '.staff-alpha'
} else {
    [IO.Path]::GetFullPath($WorkingRoot)
}
$workingBase = $workingBase.TrimEnd('\')
if ($workingBase -eq [IO.Path]::GetPathRoot($workingBase).TrimEnd('\')) {
    throw 'local_release_working_root_too_broad'
}
$skyrimPath = (Resolve-Path -LiteralPath $SkyrimRoot).Path.TrimEnd('\')
$workingPrefix = $workingBase + '\'
$skyrimPrefix = $skyrimPath + '\'
if (
    $workingBase.Equals($skyrimPath, [StringComparison]::OrdinalIgnoreCase) -or
    $workingPrefix.StartsWith($skyrimPrefix, [StringComparison]::OrdinalIgnoreCase) -or
    $skyrimPrefix.StartsWith($workingPrefix, [StringComparison]::OrdinalIgnoreCase)
) {
    throw 'local_release_working_root_overlaps_skyrim'
}
New-Item -ItemType Directory -Force -Path $workingBase | Out-Null
$sourceCacheArguments = @()
if (-not [string]::IsNullOrWhiteSpace($SkyMpSourceCache)) {
    $sourceCache = (Resolve-Path -LiteralPath $SkyMpSourceCache).Path
    if (-not (Test-Path -LiteralPath $sourceCache -PathType Container)) {
        throw 'local_release_source_cache_invalid'
    }
    $sourceCacheArguments = @('--source-cache', $sourceCache)
}
$releaseRoot = Join-Path $workingBase 'local-release'
$clientPackage = Join-Path $workingBase 'local-client-package'
$prerequisitePackage = Join-Path $workingBase 'local-skymp-package'
$veloriaServerPackage = Join-Path $workingBase 'local-veloria-server-package'
$backendRuntime = Join-Path $workingBase 'local-backend-runtime'
$skympServerRuntime = Join-Path $workingBase 'local-skymp-server-runtime'
$sidecarDirectory = Join-Path $repositoryRoot 'launcher\src-tauri\binaries'
$sidecarStaged = Join-Path $sidecarDirectory 'local-world-host-x86_64-pc-windows-msvc.exe'
$runtimeRoot = Join-Path $releaseRoot 'local-world-runtime'
if (Test-Path -LiteralPath $releaseRoot) { throw 'local_release_output_exists' }
if (Test-Path -LiteralPath $clientPackage) { throw 'local_client_package_exists' }
if (Test-Path -LiteralPath $prerequisitePackage) { throw 'local_prerequisite_package_exists' }
if (Test-Path -LiteralPath $veloriaServerPackage) { throw 'local_veloria_server_package_exists' }
if (Test-Path -LiteralPath $backendRuntime) { throw 'local_backend_runtime_exists' }
if (Test-Path -LiteralPath $skympServerRuntime) { throw 'local_skymp_server_runtime_exists' }
$epoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$productionManifest = Join-Path $repositoryRoot 'launcher\public\manifest-v2.json'
$productionSignature = Join-Path $repositoryRoot 'launcher\public\manifest-v2.sig'
$manifestBefore = (Get-FileHash -Algorithm SHA256 -LiteralPath $productionManifest).Hash
$signatureBefore = (Get-FileHash -Algorithm SHA256 -LiteralPath $productionSignature).Hash

Push-Location (Join-Path $repositoryRoot 'skymp-plugin')
try {
    & $node '.\packaging\write-client-package.mjs' --output $clientPackage --source-date-epoch $epoch
    if ($LASTEXITCODE -ne 0) { throw 'local_client_package_failed' }
    & $node -e "import('./packaging/write-package.mjs').then(async m=>{await m.writeServerPackage({outputDirectory:process.argv[1],sourceDateEpoch:Number(process.argv[2])})})" $veloriaServerPackage $epoch
    if ($LASTEXITCODE -ne 0) { throw 'local_veloria_server_package_failed' }
} finally { Pop-Location }

& $python (Join-Path $PSScriptRoot 'build_skymp_client.py') `
    --skyrim-root $SkyrimRoot `
    --output $prerequisitePackage `
    --notice (Join-Path $repositoryRoot 'launcher\docs\open-source-notices\SkyMP.md') `
    --source-date-epoch $epoch @sourceCacheArguments
if ($LASTEXITCODE -ne 0) { throw 'local_skymp_package_failed' }

& $python (Join-Path $PSScriptRoot 'build_backend_runtime.py') `
    --backend-root (Join-Path $repositoryRoot 'backend') `
    --output $backendRuntime --node $node --pnpm $pnpm --source-date-epoch $epoch
if ($LASTEXITCODE -ne 0) { throw 'local_backend_runtime_failed' }

& $python (Join-Path $PSScriptRoot 'build_skymp_server.py') `
    --output $skympServerRuntime `
    --veloria-server-plugin (Join-Path $veloriaServerPackage 'server\VeloriaBridgeServer.js') `
    --notice (Join-Path $repositoryRoot 'launcher\docs\open-source-notices\SkyMP.md') `
    --source-date-epoch $epoch @sourceCacheArguments
if ($LASTEXITCODE -ne 0) { throw 'local_skymp_server_runtime_failed' }

try {
    & $python (Join-Path $PSScriptRoot 'local_test_capsule.py') `
        --files-root $clientPackage --prerequisite-package $prerequisitePackage `
        --backend-runtime $backendRuntime --skymp-server $skympServerRuntime `
        --compose (Join-Path $repositoryRoot 'ops\staff-alpha\compose.yaml') `
        --output $releaseRoot --source-date-epoch $epoch
    if ($LASTEXITCODE -ne 0) { throw 'local_capsule_failed' }
    $profile = Join-Path $releaseRoot 'local-test-profile.json'
    $env:VELORIA_LOCAL_TEST_PROFILE_PATH = $profile
    Push-Location (Join-Path $repositoryRoot 'launcher\src-tauri')
    try {
        & cargo build --release --features local-staff-test --bin local-world-host
        if ($LASTEXITCODE -ne 0) { throw 'local_world_host_build_failed' }
    } finally { Pop-Location }
    New-Item -ItemType Directory -Force -Path $sidecarDirectory | Out-Null
    Copy-Item -LiteralPath (Join-Path $repositoryRoot 'launcher\src-tauri\target\release\local-world-host.exe') -Destination $sidecarStaged
    $sidecarSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $sidecarStaged).Hash.ToLowerInvariant()
    New-Item -ItemType Directory -Path $runtimeRoot | Out-Null
    Copy-Item -LiteralPath (Join-Path $backendRuntime 'backend') -Destination (Join-Path $runtimeRoot 'backend') -Recurse
    Copy-Item -LiteralPath (Join-Path $skympServerRuntime 'server') -Destination (Join-Path $runtimeRoot 'skymp') -Recurse
    Copy-Item -LiteralPath (Split-Path -Parent $node) -Destination (Join-Path $runtimeRoot 'node-v22.23.2-win-x64') -Recurse
    Copy-Item -LiteralPath (Join-Path $repositoryRoot 'ops\staff-alpha\compose.yaml') -Destination (Join-Path $runtimeRoot 'compose.yaml')
    $runtimeRecords = @(Get-ChildItem -LiteralPath $runtimeRoot -Recurse -File | Sort-Object FullName | ForEach-Object {
        [ordered]@{
            path = $_.FullName.Substring($runtimeRoot.Length + 1).Replace('\', '/')
            size = $_.Length
            sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant()
        }
    })
    $runtimeInventory = [ordered]@{
        schemaVersion = 1
        files = $runtimeRecords
    }
    $runtimeInventoryPath = Join-Path $runtimeRoot 'local-world-runtime-inventory.json'
    [IO.File]::WriteAllText($runtimeInventoryPath, ($runtimeInventory | ConvertTo-Json -Depth 8 -Compress), [Text.UTF8Encoding]::new($false))
    $runtimeInventorySha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $runtimeInventoryPath).Hash.ToLowerInvariant()
    $resourceMap = [ordered]@{}
    $releasePrefix = $releaseRoot.TrimEnd('\') + '\'
    foreach ($file in Get-ChildItem -LiteralPath $releaseRoot -Recurse -File) {
        if (-not $file.FullName.StartsWith($releasePrefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'local_resource_path_invalid'
        }
        $relative = $file.FullName.Substring($releasePrefix.Length).Replace('\', '/')
        if (
            $relative -in @('manifest-v2.json', 'manifest-v2.sig') -or
            $relative.StartsWith('files/', [StringComparison]::Ordinal) -or
            $relative.StartsWith('packages/', [StringComparison]::Ordinal) -or
            $relative.StartsWith('local-world-runtime/', [StringComparison]::Ordinal)
        ) {
            $resourceMap[$file.FullName] = if ($relative.StartsWith('local-world-runtime/', [StringComparison]::Ordinal)) { $relative } else { "local-release/$relative" }
        }
    }
    $localResourceConfig = Join-Path $releaseRoot 'tauri-local-resources.json'
    [IO.File]::WriteAllText(
        $localResourceConfig,
        (@{ bundle = @{ resources = $resourceMap; externalBin = @('binaries/local-world-host') } } | ConvertTo-Json -Depth 6 -Compress),
        [Text.UTF8Encoding]::new($false)
    )
    Push-Location (Join-Path $repositoryRoot 'launcher')
    try {
        $env:VELORIA_PACKAGE_LOCAL_WORLD = '1'
        $env:VELORIA_LOCAL_WORLD_HOST_SHA256 = $sidecarSha256
        & $node $pnpm tauri build --config $localResourceConfig --bundles nsis --features local-staff-test
        if ($LASTEXITCODE -ne 0) { throw 'local_launcher_build_failed' }
        & powershell -NoProfile -ExecutionPolicy Bypass -File '.\scripts\audit-installer.ps1' -LocalReleaseRoot $releaseRoot
        if ($LASTEXITCODE -ne 0) { throw 'local_installer_audit_failed' }
    } finally {
        $env:VELORIA_PACKAGE_LOCAL_WORLD = $null
        $env:VELORIA_LOCAL_WORLD_HOST_SHA256 = $null
        Pop-Location
    }
    if (Get-ChildItem -LiteralPath $releaseRoot -Recurse -Filter '*.pem') {
        throw 'local_capsule_private_key_retained'
    }
    if (
        (Get-FileHash -Algorithm SHA256 -LiteralPath $productionManifest).Hash -ne $manifestBefore -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $productionSignature).Hash -ne $signatureBefore
    ) { throw 'production_launcher_trust_changed' }
    $installerPath = Join-Path $repositoryRoot 'launcher\src-tauri\target\release\bundle\nsis\Kingdoms of Veloria Launcher_0.0.33_x64-setup.exe'
    $installer = Get-Item -LiteralPath $installerPath -ErrorAction SilentlyContinue
    if ($null -eq $installer) { throw 'local_installer_missing' }
    $evidence = @{
        schemaVersion = 1
        status = 'verified'
        releaseEpoch = $epoch
        installerSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer.FullName).Hash.ToLowerInvariant()
        runtimeInventorySha256 = $runtimeInventorySha256
        pinnedSkyMpRevision = 'd85f18d808f877401c4e20484d2c2f6f73cf9caa'
        productionManifestUnchanged = $true
        privateKeyRetained = $false
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText(
        (Join-Path $releaseRoot 'build-evidence.json'),
        $evidence,
        [Text.UTF8Encoding]::new($false)
    )
} finally {
    if (Test-Path -LiteralPath $sidecarStaged -PathType Leaf) {
        Remove-Item -LiteralPath $sidecarStaged -Force
    }
    $env:VELORIA_LOCAL_TEST_PROFILE_PATH = $null
}
