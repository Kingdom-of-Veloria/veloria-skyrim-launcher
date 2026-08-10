[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$NodePath
)

$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) {
    throw 'local_staff_interactive_console_required'
}
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$environmentPath = Join-Path $repositoryRoot '.staff-alpha\runtime.env'
if (-not (Test-Path -LiteralPath $environmentPath)) { throw 'staff_alpha_environment_missing' }
$settings = @{}
foreach ($line in Get-Content -LiteralPath $environmentPath) {
    if ($line -match '^([A-Z0-9_]+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] }
}
if ([string]$settings.VELORIA_DB_NAME -ne 'veloria_staff_alpha' -or
    [string]$settings.VELORIA_MARIADB_PORT -ne '33306') {
    throw 'staff_alpha_database_invalid'
}

$user = [Uri]::EscapeDataString([string]$settings.VELORIA_DB_USER)
$databasePassword = [Uri]::EscapeDataString([string]$settings.VELORIA_DB_PASSWORD)
$databaseUrl = "mysql://${user}:${databasePassword}@127.0.0.1:33306/veloria_staff_alpha"
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Resolve-Path -LiteralPath $NodePath).Path
$start.Arguments = 'scripts/provision-local-staff.mjs'
$start.WorkingDirectory = Join-Path $repositoryRoot 'backend'
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.CreateNoWindow = $true
$start.EnvironmentVariables['DATABASE_URL'] = $databaseUrl
$start.EnvironmentVariables['NODE_ENV'] = 'test'
$aliceSecure = Read-Host -AsSecureString -Prompt 'Password for Staff Alice'
$bobSecure = Read-Host -AsSecureString -Prompt 'Password for Staff Bob'
$process = $null
try {
    $process = [System.Diagnostics.Process]::Start($start)
    foreach ($credential in @(
        @{ CharacterName = 'Staff Alice'; Secure = $aliceSecure },
        @{ CharacterName = 'Staff Bob'; Secure = $bobSecure }
    )) {
        $secure = $credential.Secure
        $bstr = [IntPtr]::Zero
        $plain = $null
        try {
            $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
            $record = @{ characterName = $credential.CharacterName; password = $plain } | ConvertTo-Json -Compress
            $process.StandardInput.WriteLine($record)
            $process.StandardInput.Flush()
        } finally {
            $plain = $null
            $secure = $null
            if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        }
    }
    $process.StandardInput.Close()
    $output = $process.StandardOutput.ReadToEnd()
    $null = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw 'local_staff_provisioning_failed' }
    $output.Trim()
} finally {
    if ($null -ne $process) {
        if (-not $process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
    $aliceSecure = $null
    $bobSecure = $null
    $databaseUrl = $null
    $databasePassword = $null
}
