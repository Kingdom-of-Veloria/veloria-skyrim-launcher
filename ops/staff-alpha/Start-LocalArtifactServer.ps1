[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$PythonPath
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$releaseRoot = Join-Path $repositoryRoot '.staff-alpha\local-release'
if (-not (Test-Path -LiteralPath (Join-Path $releaseRoot 'manifest-v2.json'))) {
    throw 'local_release_missing'
}
& (Resolve-Path -LiteralPath $PythonPath).Path `
    (Join-Path $PSScriptRoot 'local_artifact_server.py') `
    --release-root $releaseRoot `
    --port 33081
exit $LASTEXITCODE
