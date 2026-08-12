Set-StrictMode -Version Latest

function Get-VeloriaPrivateMaterial {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$ReleaseRoot
    )

    $privateExtensions = @('.pem', '.key', '.pfx', '.p12')
    $privateNames = @(
        '.env',
        'credentials.json',
        'secrets.json',
        'private-key.json',
        'private_key.json',
        'password.txt',
        'ticket.txt',
        'pairing-code.txt',
        'id_rsa',
        'id_ed25519'
    )

    Get-ChildItem -LiteralPath $ReleaseRoot -Recurse -File | Where-Object {
        $privateExtensions -contains $_.Extension.ToLowerInvariant() -or
        $privateNames -contains $_.Name.ToLowerInvariant()
    }
}

Export-ModuleMember -Function Get-VeloriaPrivateMaterial
