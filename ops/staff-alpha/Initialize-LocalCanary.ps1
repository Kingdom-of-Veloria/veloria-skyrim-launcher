[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stateRoot = Join-Path $repositoryRoot '.staff-alpha'
$environmentPath = Join-Path $stateRoot 'runtime.env'
$composePath = Join-Path $PSScriptRoot 'compose.yaml'
$sqlPath = Join-Path $PSScriptRoot 'sql\local-canary.sql'
$evidenceRoot = Join-Path $stateRoot 'evidence'

if (-not (Test-Path -LiteralPath $environmentPath)) { throw 'staff_alpha_environment_missing' }
$settings = @{}
foreach ($line in Get-Content -LiteralPath $environmentPath) {
    if ($line -match '^([A-Z0-9_]+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] }
}
if ([string]$settings.VELORIA_DB_NAME -ne 'veloria_staff_alpha') {
    throw 'staff_alpha_database_invalid'
}
if ([string]$settings.VELORIA_INSTANCE_ID -notmatch '^[0-9a-f]{32}$') {
    throw 'staff_alpha_instance_identity_invalid'
}

$result = Get-Content -Raw -LiteralPath $sqlPath |
    & docker compose --env-file $environmentPath -f $composePath exec -T mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE" -N'
if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_canary_seed_failed' }
$fields = ([string]($result | Select-Object -Last 1)) -split "`t"
if ($fields.Count -ne 4 -or $fields[0] -ne 'disabled' -or $fields[1] -ne '8' -or $fields[2] -ne '2' -or $fields[3] -ne '1') {
    throw 'staff_alpha_canary_verification_failed'
}

New-Item -ItemType Directory -Force -Path $evidenceRoot | Out-Null
$report = [ordered]@{
    schemaVersion = 1
    status = 'passed'
    canaryStatus = $fields[0]
    capabilityCount = [int]$fields[1]
    cohortCount = [int]$fields[2]
    membershipCount = [int]$fields[3]
    generatedAtUtc = [DateTime]::UtcNow.ToString('O')
}
$json = $report | ConvertTo-Json -Compress
$encoding = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText((Join-Path $evidenceRoot 'local-canary.json'), ($json + [Environment]::NewLine), $encoding)
$json
