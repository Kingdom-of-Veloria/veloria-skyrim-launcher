$ErrorActionPreference = 'Stop'

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$sourceScript = Join-Path $repositoryRoot 'ops\staff-alpha\New-LocalStaffAlpha.ps1'
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("veloria-local-env-" + [Guid]::NewGuid().ToString('N'))
$testScriptRoot = Join-Path $testRoot 'ops\staff-alpha'

try {
    New-Item -ItemType Directory -Force -Path $testScriptRoot | Out-Null
    Copy-Item -LiteralPath $sourceScript -Destination (Join-Path $testScriptRoot 'New-LocalStaffAlpha.ps1')

    & (Join-Path $testScriptRoot 'New-LocalStaffAlpha.ps1') -SkipStart | Out-Null

    $environmentPath = Join-Path $testRoot '.staff-alpha\runtime.env'
    if (-not (Test-Path -LiteralPath $environmentPath)) {
        throw 'runtime_environment_not_created'
    }
    if (-not (Select-String -LiteralPath $environmentPath -Pattern '^VELORIA_INSTANCE_ID=[0-9a-f]{32}$' -Quiet)) {
        throw 'runtime_instance_id_invalid'
    }
    Write-Output 'WINDOWS_POWERSHELL_COMPATIBILITY_OK'
} finally {
    if (Test-Path -LiteralPath $testRoot) {
        Remove-Item -LiteralPath $testRoot -Recurse -Force
    }
}
