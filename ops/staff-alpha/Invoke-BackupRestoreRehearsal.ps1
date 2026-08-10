[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stateRoot = Join-Path $repositoryRoot '.staff-alpha'
$environmentPath = Join-Path $stateRoot 'runtime.env'
$composePath = Join-Path $PSScriptRoot 'compose.yaml'
$backupRoot = Join-Path $stateRoot 'backups'
$evidenceRoot = Join-Path $stateRoot 'evidence'

if (-not (Test-Path -LiteralPath $environmentPath)) { throw 'staff_alpha_environment_missing' }
New-Item -ItemType Directory -Force -Path $backupRoot, $evidenceRoot | Out-Null

$settings = @{}
foreach ($line in Get-Content -LiteralPath $environmentPath) {
    if ($line -match '^([A-Z0-9_]+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] }
}
$sourceDatabase = [string]$settings.VELORIA_DB_NAME
if ($sourceDatabase -notmatch '^[a-z0-9_]+$') { throw 'staff_alpha_database_name_invalid' }

$timestamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
$restoreDatabase = "veloria_restore_$timestamp"
if ($restoreDatabase -notmatch '^[a-z0-9_]+$') { throw 'staff_alpha_restore_name_invalid' }
$backupPath = Join-Path $backupRoot "staff-alpha-$timestamp.sql"
$evidencePath = Join-Path $evidenceRoot "restore-$timestamp.json"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Invoke-Compose([string[]]$Arguments) {
    $result = & docker compose --env-file $environmentPath -f $composePath @Arguments
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_docker_command_failed' }
    return $result
}

$restoreCreated = $false
try {
    $dumpLines = Invoke-Compose @('exec', '-T', 'mariadb', 'sh', '-lc', 'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" --single-transaction --routines --events "$MARIADB_DATABASE"')
    [System.IO.File]::WriteAllText($backupPath, (($dumpLines -join "`n") + "`n"), $utf8NoBom)

    $createSql = "CREATE DATABASE ``$restoreDatabase`` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
    $createSql | & docker compose --env-file $environmentPath -f $composePath exec -T mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"'
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_restore_create_failed' }
    $restoreCreated = $true

    Get-Content -Raw -LiteralPath $backupPath | & docker compose --env-file $environmentPath -f $composePath exec -T -e "RESTORE_DB=$restoreDatabase" mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$RESTORE_DB"'
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_restore_import_failed' }

    $sourceTables = @('SHOW TABLES;' | & docker compose --env-file $environmentPath -f $composePath exec -T mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE" -N')
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_source_reconciliation_failed' }
    $restoredTables = @('SHOW TABLES;' | & docker compose --env-file $environmentPath -f $composePath exec -T -e "RESTORE_DB=$restoreDatabase" mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$RESTORE_DB" -N')
    if ($LASTEXITCODE -ne 0) { throw 'staff_alpha_restore_reconciliation_failed' }
    $sourceTableCount = $sourceTables.Count
    $restoredTableCount = $restoredTables.Count
    if ($sourceTableCount -lt 1 -or $sourceTableCount -ne $restoredTableCount) {
        throw 'staff_alpha_restore_reconciliation_failed'
    }

    $report = [ordered]@{
        schemaVersion = 1
        status = 'passed'
        backupSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $backupPath).Hash.ToLowerInvariant()
        sourceTableCount = $sourceTableCount
        restoredTableCount = $restoredTableCount
        completedAtUtc = [DateTime]::UtcNow.ToString('O')
    }
    $reportJson = $report | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($evidencePath, ($reportJson + [Environment]::NewLine), $utf8NoBom)
    $reportJson
} finally {
    if ($restoreCreated -and $restoreDatabase -match '^veloria_restore_[0-9]{14}$') {
        $dropSql = "DROP DATABASE ``$restoreDatabase``;"
        $dropSql | & docker compose --env-file $environmentPath -f $composePath exec -T mariadb sh -lc 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"'
        if ($LASTEXITCODE -ne 0) { Write-Error 'staff_alpha_restore_cleanup_failed' }
    }
}
