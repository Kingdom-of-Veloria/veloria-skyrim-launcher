[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$PythonPath
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stateRoot = Join-Path $repositoryRoot '.staff-alpha'
$timestamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
$rehearsalRoot = Join-Path $stateRoot "signing\$timestamp"
$definitionPath = Join-Path $rehearsalRoot 'release-definition.json'
$privateKeyPath = Join-Path $rehearsalRoot 'ephemeral-private.pem'
$publicKeyPath = Join-Path $rehearsalRoot 'ephemeral-public.pem'
$manifestPath = Join-Path $rehearsalRoot 'manifest.json'
$signaturePath = Join-Path $rehearsalRoot 'manifest.json.sig'
$evidencePath = Join-Path $rehearsalRoot 'evidence.json'
$helperPath = Join-Path $PSScriptRoot 'rehearsal_signing.py'
$sampleDefinitionPath = Join-Path $repositoryRoot 'samples\release-definition.json'
$stagingRoot = Join-Path $repositoryRoot 'samples\staging'
$encoding = [System.Text.UTF8Encoding]::new($false)

New-Item -ItemType Directory -Force -Path $rehearsalRoot | Out-Null
$now = [DateTime]::UtcNow
$definition = Get-Content -Raw -LiteralPath $sampleDefinitionPath | ConvertFrom-Json
$definition.release_id = "veloria-rehearsal-$timestamp"
$definition.generated_at = $now.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ssZ')
$definition.expires_at = $now.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ssZ')
$definition.game_server.host = '127.0.0.1'
$definition.game_server.port = 7777
$definition.signing_key_id = 'veloria-rehearsal-ephemeral-v1'
$definitionJson = $definition | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText($definitionPath, ($definitionJson + [Environment]::NewLine), $encoding)

$previousPythonPath = $env:PYTHONPATH
$env:PYTHONPATH = Join-Path $repositoryRoot 'src'
try {
    & $PythonPath $helperPath generate --private-key $privateKeyPath --public-key $publicKeyPath
    if ($LASTEXITCODE -ne 0) { throw 'rehearsal_key_generation_failed' }
    & $PythonPath -m veloria_manifest.cli generate --definition $definitionPath --staging-root $stagingRoot --private-key $privateKeyPath --output $manifestPath --signature-output $signaturePath
    if ($LASTEXITCODE -ne 0) { throw 'rehearsal_manifest_generation_failed' }
    & $PythonPath $helperPath verify --manifest $manifestPath --signature $signaturePath --public-key $publicKeyPath
    if ($LASTEXITCODE -ne 0) { throw 'rehearsal_signature_verification_failed' }

    $report = [ordered]@{
        schemaVersion = 1
        status = 'passed'
        rehearsalOnly = $true
        launcherTrusted = $false
        manifestSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
        signatureSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $signaturePath).Hash.ToLowerInvariant()
        expiresAtUtc = $definition.expires_at
        completedAtUtc = [DateTime]::UtcNow.ToString('O')
    }
    $reportJson = $report | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($evidencePath, ($reportJson + [Environment]::NewLine), $encoding)
    $reportJson
} finally {
    $env:PYTHONPATH = $previousPythonPath
    if (Test-Path -LiteralPath $privateKeyPath) {
        Remove-Item -LiteralPath $privateKeyPath -Force
    }
}
