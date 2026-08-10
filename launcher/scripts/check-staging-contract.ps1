[CmdletBinding()]
param(
    [switch]$ContractOnly
)

$ErrorActionPreference = 'Stop'
$origin = 'https://api.kingdomsofveloria.com'
$launcherRoot = Split-Path -Parent $PSScriptRoot
$contractPath = Join-Path $launcherRoot 'tests\fixtures\launcher-auth-contract.json'
$contract = Get-Content -Raw -LiteralPath $contractPath | ConvertFrom-Json
$checks = @(
    @{ Name = 'login'; Method = [string]$contract.login.method; Path = [string]$contract.login.path; Body = '{"identity":"","password":""}' },
    @{ Name = 'refresh'; Method = [string]$contract.refresh.method; Path = [string]$contract.refresh.path; Body = '{"refreshToken":""}' },
    @{ Name = 'admissionApproval'; Method = [string]$contract.admissionApproval.method; Path = [string]$contract.admissionApproval.path; Body = '{"userCode":""}' }
)

if ($ContractOnly) {
    @($checks | ForEach-Object {
        [ordered]@{ endpoint = $_.Name; method = $_.Method; path = $_.Path }
    }) | ConvertTo-Json -Depth 3 -Compress
    exit 0
}
$failures = [System.Collections.Generic.List[string]]::new()
$report = [System.Collections.Generic.List[object]]::new()

foreach ($check in $checks) {
    $uri = $origin + $check.Path
    try {
        $response = Invoke-WebRequest -Uri $uri -Method $check.Method -ContentType 'application/json' -Body $check.Body -MaximumRedirection 0 -TimeoutSec 10
    } catch [System.Net.WebException] {
        if ($null -eq $_.Exception.Response) {
            $failures.Add("$($check.Name) could not be reached over trusted HTTPS.")
            $report.Add([pscustomobject]@{ endpoint = $check.Name; status = $null; available = $false; contentType = $null; bytes = 0 })
            continue
        }
        $response = $_.Exception.Response
    }
    try {
        $status = [int]$response.StatusCode
        $contentType = [string]$response.ContentType
        if (-not $contentType) { $contentType = [string]$response.Headers.'Content-Type' }
        $length = if ($response.ContentLength -ge 0) { [int64]$response.ContentLength } elseif ($null -eq $response.Content) { 0 } else { $response.Content.Length }
        $available = $status -in @(400, 401, 403, 405, 415, 422, 429)
        if (-not $available) { $failures.Add("$($check.Name) returned HTTP $status instead of an expected unauthenticated response.") }
        if ($length -gt 65536) { $failures.Add("$($check.Name) returned an oversized response.") }
        if ($contentType -and $contentType.IndexOf('application/json', [StringComparison]::OrdinalIgnoreCase) -lt 0) {
            $failures.Add("$($check.Name) did not return JSON.")
        }
        $report.Add([pscustomobject]@{ endpoint = $check.Name; status = $status; available = $available; contentType = $contentType; bytes = $length })
    } catch {
        $failures.Add("$($check.Name) could not be reached over trusted HTTPS.")
        $report.Add([pscustomobject]@{ endpoint = $check.Name; status = $null; available = $false; contentType = $null; bytes = 0 })
    }
}

$report | ConvertTo-Json -Depth 3
if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ -ErrorAction Continue }
    exit 1
}
Write-Host 'VELORIA_STAGING_CONTRACT_AVAILABLE'
