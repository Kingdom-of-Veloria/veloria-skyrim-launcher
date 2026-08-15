[CmdletBinding()]
param(
    [switch]$SkipStart
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stateRoot = Join-Path $repositoryRoot '.staff-alpha'
$environmentPath = Join-Path $stateRoot 'runtime.env'
$evidenceRoot = Join-Path $stateRoot 'evidence'
$composePath = Join-Path $PSScriptRoot 'compose.yaml'

function New-LocalSecret {
    $bytes = [byte[]]::new(32)
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
    } finally {
        $generator.Dispose()
    }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Set-Utf8NoBomFile([string]$Path, [string]$Value) {
    $encoding = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($Path, $Value, $encoding)
}

function New-LocalInstanceId {
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes((New-LocalSecret))
        $hash = $sha256.ComputeHash($bytes)
        return ([BitConverter]::ToString($hash).Replace('-', '').Substring(0, 32).ToLowerInvariant())
    } finally {
        $sha256.Dispose()
    }
}

New-Item -ItemType Directory -Force -Path $stateRoot, $evidenceRoot | Out-Null

if (-not (Test-Path -LiteralPath $environmentPath)) {
    $rootPassword = New-LocalSecret
    $databasePassword = New-LocalSecret
    $environmentContents = @(
        "VELORIA_DB_ROOT_PASSWORD=$rootPassword"
        'VELORIA_DB_NAME=veloria_staff_alpha'
        'VELORIA_DB_USER=veloria_staff'
        "VELORIA_DB_PASSWORD=$databasePassword"
        "VELORIA_INSTANCE_ID=$(New-LocalInstanceId)"
        'VELORIA_MARIADB_PORT=33306'
        'VELORIA_REDIS_PORT=36379'
    ) -join [Environment]::NewLine
    Set-Utf8NoBomFile -Path $environmentPath -Value ($environmentContents + [Environment]::NewLine)
} elseif (-not (Select-String -LiteralPath $environmentPath -Pattern '^VELORIA_INSTANCE_ID=[0-9a-f]{32}$' -Quiet)) {
    $existing = [System.IO.File]::ReadAllText($environmentPath).TrimEnd("`r", "`n")
    $instanceId = New-LocalInstanceId
    Set-Utf8NoBomFile -Path $environmentPath -Value ($existing + [Environment]::NewLine + "VELORIA_INSTANCE_ID=$instanceId" + [Environment]::NewLine)
}

if (-not $SkipStart) {
    & docker compose --env-file $environmentPath -f $composePath up -d --wait
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_services_unavailable' }
}

$report = [ordered]@{
    schemaVersion = 1
    environment = 'local-staff-alpha'
    secretsTracked = $false
    servicesRequested = -not $SkipStart
    generatedAtUtc = [DateTime]::UtcNow.ToString('O')
}
$reportJson = $report | ConvertTo-Json -Compress
Set-Utf8NoBomFile -Path (Join-Path $evidenceRoot 'environment.json') -Value ($reportJson + [Environment]::NewLine)
$report | ConvertTo-Json -Compress
