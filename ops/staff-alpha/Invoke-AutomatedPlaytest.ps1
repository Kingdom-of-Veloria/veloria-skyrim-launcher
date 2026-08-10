[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$NodePath
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pluginRoot = Join-Path $repositoryRoot 'skymp-plugin'
$launcherRoot = Join-Path $repositoryRoot 'launcher'
$stateRoot = Join-Path $repositoryRoot '.staff-alpha'
$evidenceRoot = Join-Path $stateRoot 'evidence'
$timestamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
$logPath = Join-Path $evidenceRoot "automated-playtest-$timestamp.log"
$evidencePath = Join-Path $evidenceRoot "automated-playtest-$timestamp.json"
$relativeTests = @(
    'tests/integration/two-player-vertical-slice.test.ts'
    'tests/integration/restart-recovery.test.ts'
    'tests/world-cell-fencing.test.ts'
    'tests/event-recovery.test.ts'
    'tests/no-speculative-state.test.ts'
    'tests/event-tamper.test.ts'
)
$launcherFrontendTest = 'tests/local-launcher-vertical-slice.test.ts'
$launcherRustTest = 'local_test_vertical_slice'

if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw 'staff_alpha_node_missing' }
foreach ($relativeTest in $relativeTests) {
    if (-not (Test-Path -LiteralPath (Join-Path $pluginRoot $relativeTest) -PathType Leaf)) {
        throw 'staff_alpha_playtest_contract_missing'
    }
}
if (-not (Test-Path -LiteralPath (Join-Path $launcherRoot $launcherFrontendTest) -PathType Leaf)) {
    throw 'staff_alpha_local_launcher_contract_missing'
}
$cargo = Get-Command -Name 'cargo' -ErrorAction Stop
New-Item -ItemType Directory -Force -Path $evidenceRoot | Out-Null

Push-Location $pluginRoot
try {
    $output = & $NodePath 'node_modules/vitest/vitest.mjs' run @relativeTests '--testTimeout=15000' 2>&1
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
}
$allOutput = @($output)
if ($exitCode -eq 0) {
    Push-Location $launcherRoot
    try {
        $launcherOutput = & $NodePath 'node_modules/vitest/vitest.mjs' run $launcherFrontendTest 2>&1
        $launcherExitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    $allOutput += $launcherOutput
    if ($launcherExitCode -ne 0) { $exitCode = $launcherExitCode }
}
if ($exitCode -eq 0) {
    $previousErrorAction = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $rustOutput = & $cargo.Source test '--manifest-path' (Join-Path $launcherRoot 'src-tauri/Cargo.toml') '--test' $launcherRustTest '--locked' 2>&1
        $rustExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    $allOutput += $rustOutput
    if ($rustExitCode -ne 0) { $exitCode = $rustExitCode }
}
$encoding = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($logPath, (($allOutput -join [Environment]::NewLine) + [Environment]::NewLine), $encoding)
if ($exitCode -ne 0) { throw 'staff_alpha_automated_playtest_failed' }

$testEvidence = @($relativeTests | ForEach-Object {
    [ordered]@{
        name = $_
        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $pluginRoot $_)).Hash.ToLowerInvariant()
    }
})
$testEvidence += [ordered]@{
    name = $launcherFrontendTest
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $launcherRoot $launcherFrontendTest)).Hash.ToLowerInvariant()
}
$testEvidence += [ordered]@{
    name = "src-tauri/tests/$launcherRustTest.rs"
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $launcherRoot "src-tauri/tests/$launcherRustTest.rs")).Hash.ToLowerInvariant()
}
$report = [ordered]@{
    schemaVersion = 1
    status = 'passed'
    automatedSimulation = $true
    humanPlaytestComplete = $false
    signals = [ordered]@{
        twoPlayer = $true
        responseLossIdempotency = $true
        reconnectRecovery = $true
        economyConservation = $true
        inventoryConservation = $true
        worldCellFencing = $true
        orderedEventRecovery = $true
        noSpeculativeMutation = $true
        localLauncherSelectToPair = $true
        thirdPartyFilesUnchanged = $true
        veloriaRepairAtomic = $true
        gameLinkSingleUse = $true
    }
    tests = $testEvidence
    completedAtUtc = [DateTime]::UtcNow.ToString('O')
}
$json = $report | ConvertTo-Json -Depth 6 -Compress
[System.IO.File]::WriteAllText($evidencePath, ($json + [Environment]::NewLine), $encoding)
$json
