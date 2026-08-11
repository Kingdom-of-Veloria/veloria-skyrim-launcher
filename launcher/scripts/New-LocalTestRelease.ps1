[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$NodePath,
    [Parameter(Mandatory = $true)]
    [string]$PnpmPath,
    [Parameter(Mandatory = $true)]
    [string]$PythonPath,
    [Parameter(Mandatory = $true)]
    [string]$SkyrimRoot
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Resolve-Path -LiteralPath $NodePath).Path
$pnpm = (Resolve-Path -LiteralPath $PnpmPath).Path
$python = (Resolve-Path -LiteralPath $PythonPath).Path
if ((& $node --version).Trim() -ne 'v22.23.2') { throw 'local_release_node_invalid' }
if ((& $pnpm --version).Trim() -ne '11.9.0') { throw 'local_release_pnpm_invalid' }

$releaseRoot = Join-Path $repositoryRoot '.staff-alpha\local-release'
$clientPackage = Join-Path $repositoryRoot '.staff-alpha\local-client-package'
$prerequisitePackage = Join-Path $repositoryRoot '.staff-alpha\local-skymp-package'
$veloriaServerPackage = Join-Path $repositoryRoot '.staff-alpha\local-veloria-server-package'
$backendRuntime = Join-Path $repositoryRoot '.staff-alpha\local-backend-runtime'
$skympServerRuntime = Join-Path $repositoryRoot '.staff-alpha\local-skymp-server-runtime'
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
    --source-date-epoch $epoch
if ($LASTEXITCODE -ne 0) { throw 'local_skymp_package_failed' }

& $python (Join-Path $PSScriptRoot 'build_backend_runtime.py') `
    --backend-root (Join-Path $repositoryRoot 'backend') `
    --output $backendRuntime --node $node --pnpm $pnpm --source-date-epoch $epoch
if ($LASTEXITCODE -ne 0) { throw 'local_backend_runtime_failed' }

& $python (Join-Path $PSScriptRoot 'build_skymp_server.py') `
    --output $skympServerRuntime `
    --veloria-server-plugin (Join-Path $veloriaServerPackage 'server\VeloriaBridgeServer.js') `
    --notice (Join-Path $repositoryRoot 'launcher\docs\open-source-notices\SkyMP.md') `
    --source-date-epoch $epoch
if ($LASTEXITCODE -ne 0) { throw 'local_skymp_server_runtime_failed' }

try {
    $env:PYTHONPATH = (Join-Path $repositoryRoot 'src')
    & $python (Join-Path $PSScriptRoot 'local_test_capsule.py') `
        --files-root $clientPackage --prerequisite-package $prerequisitePackage `
        --backend-runtime $backendRuntime --skymp-server $skympServerRuntime `
        --compose (Join-Path $repositoryRoot 'ops\staff-alpha\compose.yaml') `
        --output $releaseRoot --source-date-epoch $epoch
    if ($LASTEXITCODE -ne 0) { throw 'local_capsule_failed' }
    $profile = Join-Path $releaseRoot 'local-test-profile.json'
    $env:VELORIA_LOCAL_TEST_PROFILE_PATH = $profile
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
            $relative.StartsWith('packages/', [StringComparison]::Ordinal)
        ) {
            $resourceMap[$file.FullName] = "local-release/$relative"
        }
    }
    $localResourceConfig = Join-Path $releaseRoot 'tauri-local-resources.json'
    [IO.File]::WriteAllText(
        $localResourceConfig,
        (@{ bundle = @{ resources = $resourceMap } } | ConvertTo-Json -Depth 6 -Compress),
        [Text.UTF8Encoding]::new($false)
    )
    Push-Location (Join-Path $repositoryRoot 'launcher')
    try {
        & $pnpm tauri build --config $localResourceConfig --bundles nsis --features local-staff-test
        if ($LASTEXITCODE -ne 0) { throw 'local_launcher_build_failed' }
        & powershell -NoProfile -ExecutionPolicy Bypass -File '.\scripts\audit-installer.ps1' -LocalReleaseRoot $releaseRoot
        if ($LASTEXITCODE -ne 0) { throw 'local_installer_audit_failed' }
    } finally { Pop-Location }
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
        productionManifestUnchanged = $true
        privateKeyRetained = $false
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText(
        (Join-Path $releaseRoot 'build-evidence.json'),
        $evidence,
        [Text.UTF8Encoding]::new($false)
    )
} finally {
    $env:VELORIA_LOCAL_TEST_PROFILE_PATH = $null
}
