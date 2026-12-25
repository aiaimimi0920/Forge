#requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='Open')]
param(
    [Parameter(ParameterSetName='Open')][switch]$Check,
    [Parameter(ParameterSetName='Pin', Mandatory)][string]$PinOrigin,
    [Parameter(ParameterSetName='Verify', Mandatory)][string]$Project,
    [Parameter(ParameterSetName='Verify', Mandatory)][string]$Proof,
    [Parameter(ParameterSetName='Verify', Mandatory)][Parameter(ParameterSetName='Open')][string]$Revision
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This launcher requires Windows CurrentUser DPAPI.' }
$root = Join-Path $env:LOCALAPPDATA 'Forge'
$binding = Join-Path $root 'production-site.dpapi'
$keyPath = Join-Path $root 'production-admin.dpapi'
$pattern = '\Ahttps://prod-forge\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev\z'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$cipher = [IO.File]::ReadAllText($keyPath, $utf8)
$entropy = [Security.Cryptography.SHA256]::HashData($utf8.GetBytes('Forge site v1:' + $cipher))
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($PSCmdlet.ParameterSetName -eq 'Pin') {
    if ($PinOrigin -cnotmatch $pattern) { throw 'Invalid production origin.' }
    $sealed = [Security.Cryptography.ProtectedData]::Protect($utf8.GetBytes($PinOrigin), $entropy, $scope)
    $file = [IO.File]::Open($binding, 'CreateNew', 'Write', 'None')
    try { $file.Write($sealed) } finally { $file.Dispose() }
    Write-Output 'Forge origin pinned to this Windows user and encrypted key. No request sent.'
    return
}
$bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($binding), $entropy, $scope)
$origin = $utf8.GetString($bytes)
if ($origin -cnotmatch $pattern) { throw 'Invalid site binding.' }
$verify = $PSCmdlet.ParameterSetName -eq 'Verify'
if ($verify -and ($Project -cnotmatch '\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z' -or
    $Proof -cnotmatch '\A[a-f0-9]{64}\z')) { throw 'Expected a project UUID and preservation proof.' }
$web = @{
    MaximumRedirection = 0; TimeoutSec = 30; NoProxy = $true
    UserAgent = 'Forge-Desktop/0.1'; SkipHttpErrorCheck = $true
}
$health = Invoke-WebRequest @web -Uri "$origin/health"
if ($health.StatusCode -ne 200) { throw 'Forge health check failed.' }
$site = $health.Content | ConvertFrom-Json
if ($site.service -cne 'forge' -or $site.ready -isnot [bool] -or !$site.ready -or $site.schema -ne 1 -or
    $site.revision -cnotmatch '\A[a-f0-9]{40}\z' -or ($Revision -and $site.revision -cne $Revision)) {
    throw 'Unexpected Forge deployment.'
}

# Only the temporary session crosses the private stdin pipe. Neither process inherits account secrets.
$exe = if ($verify) { 'python.exe' } else { 'node.exe' }
$psi = [Diagnostics.ProcessStartInfo]::new((Get-Command $exe -CommandType Application | Select-Object -First 1).Source)
$psi.WorkingDirectory = Split-Path $PSScriptRoot -Parent
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.StandardInputEncoding = $utf8
$psi.Environment.Clear()
foreach ($name in @('PATH','PATHEXT','SystemRoot','WINDIR','SystemDrive','TEMP','TMP','USERPROFILE',
    'LOCALAPPDATA','APPDATA','PROGRAMDATA','ProgramFiles','ProgramFiles(x86)','HOMEDRIVE','HOMEPATH','COMSPEC')) {
    if ($value = [Environment]::GetEnvironmentVariable($name)) { $psi.Environment[$name] = $value }
}
if ($verify) {
    $argv = @('-B','-m','tests.managed','--origin',$origin,'--sha',$Revision,'--action','verify',
        '--session','--project',$Project,'--proof',$Proof)
} else {
    $argv = @('tools/managed-window.js', $origin)
    if ($Check) { $argv += '--check' }
}
foreach ($arg in $argv) { $psi.ArgumentList.Add($arg) }
$secret = ConvertTo-SecureString -String $cipher
try {
    $reply = Invoke-WebRequest @web -Uri "$origin/auth/session" -Method Post -SessionVariable login -Authentication Bearer -Token $secret
} finally { $secret.Dispose() }
if ($reply.StatusCode -ne 204) { throw "Forge rejected the login: HTTP $($reply.StatusCode)." }
$cookie = $login.Cookies.GetCookies([uri]$origin)['forge']
if (!$cookie -or !$cookie.Secure -or !$cookie.HttpOnly -or $cookie.Path -cne '/' -or
    $cookie.Domain -cne ([uri]$origin).Host -or $cookie.Value -cnotmatch '\A[a-f0-9]{64}\z') {
    throw 'Missing or invalid Forge session.'
}
$session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
$session.Cookies.Add([uri]$origin, $cookie)
try {
    $child = [Diagnostics.Process]::Start($psi)
    try {
        try { $child.StandardInput.WriteLine($cookie.Value) } finally { $child.StandardInput.Close() }
        $child.WaitForExit()
        if ($child.ExitCode -ne 0) { throw 'Forge session operation failed.' }
    } finally { $child.Dispose() }
} finally {
    $logout = Invoke-WebRequest @web -Uri "$origin/auth/logout" -WebSession $session -Method Post
    if ($logout.StatusCode -ne 204) { throw 'Forge logout was not confirmed.' }
    Write-Output 'Forge session closed.'
}
