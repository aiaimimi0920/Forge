#requires -Version 7.4
# Standalone, offline Windows test. No authenticated requests or production files.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot '../tools/open-managed.ps1'
if (!$env:FORGE_TEST_TMP -or $env:FORGE_TEST_TMP -notmatch '^C:[\\/]' -or !(Test-Path -LiteralPath $env:FORGE_TEST_TMP -PathType Container)) {
    throw 'Set FORGE_TEST_TMP to an existing temporary directory on C:.'
}
$sandbox = Join-Path $env:FORGE_TEST_TMP ('forge-admin-' + [guid]::NewGuid().ToString('N'))
$old = $env:LOCALAPPDATA
$siteUrl = 'https://forge.aiaimimi.com'
$sha = 'd' * 40
$probe = @{ sent=0; expected='' }
function Invoke-WebRequest {
    param($Uri, $Method, $Token, $Authentication, $Body, $MaximumRedirection, [switch]$NoProxy)
    if ($MaximumRedirection -ne 0 -or !$NoProxy) { throw 'Unsafe transport' }
    if ($Uri -ceq "$siteUrl/health" -and !$Token) {
        return @{StatusCode=200; Content=(@{service='forge';schema=1;ready=$true;revision=$sha} | ConvertTo-Json)}
    }
    if ($Uri -cne "$siteUrl/api/naccountadmin" -or $Method -ne 'Post' -or $Authentication -ne 'Bearer' -or
        $Token -isnot [securestring] -or [Text.Encoding]::UTF8.GetString($Body) -cne $probe.expected) {
        throw 'Unexpected credential, endpoint or request body'
    }
    $probe.sent++
    return @{StatusCode=200; Content='{"bound":true,"active":true,"rev":1}'}
}
try {
    $env:LOCALAPPDATA = $sandbox
    $dir = [IO.Directory]::CreateDirectory((Join-Path $sandbox 'Forge'))
    $fake = ConvertTo-SecureString ([guid]::NewGuid().ToString('N')) -AsPlainText -Force
    try {
        [IO.File]::WriteAllText((Join-Path $dir.FullName 'production-admin.dpapi'), (ConvertFrom-SecureString $fake))
    } finally { $fake.Dispose() }
    $null = & $launcher -PinOrigin $siteUrl
    $path = Join-Path $sandbox 'input.json'
    foreach ($sample in @('{}','{"rev":0,"subject":"synthetic-user"}','{"rev":1,"subject":null}')) {
        $probe.expected = $sample
        [IO.File]::WriteAllText($path,$sample)
        $result = & $launcher -Revision $sha -AdminConfig $path
        if ($result.rev -ne 1 -or !$result.active) { throw 'Invalid response' }
    }
    foreach ($bad in @('[]','invalid','{"rev":0,"subject":" "}','{"rev":0,"subject":"user","extra":1}')) {
        [IO.File]::WriteAllText($path,$bad)
        try { & $launcher -Revision $sha -AdminConfig $path }
        catch { if ($_.Exception.Message -match '^(Expected |Invalid administrator)') { continue }; throw }
        throw 'Invalid configuration accepted'
    }
    if ($probe.sent -ne 3) { throw 'Unexpected write count' }
    Write-Output 'Forge synthetic Windows binding, status, provisioning, revocation and invalid input checks passed.'
} finally { $env:LOCALAPPDATA = $old }
