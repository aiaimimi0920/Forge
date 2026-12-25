#requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='Open')]
param(
    [Parameter(ParameterSetName='Open')][switch]$Check,
    [Parameter(ParameterSetName='Pin', Mandatory)][string]$PinOrigin,
    [Parameter(ParameterSetName='Baseline', Mandatory)][switch]$Baseline,
    [Parameter(ParameterSetName='Baseline', Mandatory)][Parameter(ParameterSetName='Verify', Mandatory)][string]$Project,
    [Parameter(ParameterSetName='Verify', Mandatory)][string]$Proof,
    [Parameter(ParameterSetName='Provision', Mandatory)][string]$AdminConfig,
    [Parameter(ParameterSetName='Baseline', Mandatory)][Parameter(ParameterSetName='Provision', Mandatory)][Parameter(ParameterSetName='Verify', Mandatory)][Parameter(ParameterSetName='Open')][string]$Revision
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This launcher requires Windows CurrentUser DPAPI.' }
$root = Join-Path $env:LOCALAPPDATA 'Forge'
$binding = Join-Path $root 'production-domain.dpapi'
$keyPath = Join-Path $root 'production-admin.dpapi'
$production = 'https://forge.aiaimimi.com'
if ($PSCmdlet.ParameterSetName -eq 'Open') {
    if ($Revision -and $Revision -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Invalid revision.' }
    $argv = @((Join-Path $PSScriptRoot 'managed-window.js'), $production)
    if ($Revision) { $argv += $Revision }
    & node.exe @argv
    if ($LASTEXITCODE -ne 0) { throw 'Forge sign-in check failed.' }
    if (!$Check) { Start-Process -FilePath "$production/auth/login" }
    return
}
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$cipher = [IO.File]::ReadAllText($keyPath, $utf8)
$entropy = [Security.Cryptography.SHA256]::HashData($utf8.GetBytes('Forge site v1:' + $cipher))
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($PSCmdlet.ParameterSetName -eq 'Pin') {
    if ($PinOrigin -cne $production) { throw 'Invalid production origin.' }
    $sealed = [Security.Cryptography.ProtectedData]::Protect($utf8.GetBytes($PinOrigin), $entropy, $scope)
    $file = [IO.File]::Open($binding, 'CreateNew', 'Write', 'None')
    try { $file.Write($sealed) } finally { $file.Dispose() }
    Write-Output 'Forge origin pinned to this Windows user and encrypted key. No request sent.'
    return
}
$bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($binding), $entropy, $scope)
$origin = $utf8.GetString($bytes)
if ($origin -cne $production) { throw 'Invalid site binding.' }
$verify = $PSCmdlet.ParameterSetName -eq 'Verify'
if (($verify -or $Baseline) -and $Project -cnotmatch '\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z') { throw 'Expected a project UUID.' }
if ($verify -and $Proof -cnotmatch '\A[a-f0-9]{64}\z') { throw 'Expected a preservation proof.' }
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

if ($PSCmdlet.ParameterSetName -eq 'Provision') {
    $inputFile = Get-Item -LiteralPath $AdminConfig
    if ($inputFile.PSIsContainer -or $inputFile.Length -gt 2048 -or $inputFile.FullName -notlike 'C:\*') { throw 'Expected a local JSON file.' }
    $body = [IO.File]::ReadAllText($inputFile.FullName, $utf8)
    try { $config = ConvertFrom-Json -InputObject $body -AsHashtable -NoEnumerate }
    catch { throw 'Invalid administrator configuration JSON.' }
    if ($config -isnot [Collections.IDictionary] -or ($config.Count -ne 0 -and
        ($config.Count -ne 2 -or $config.Keys -cnotcontains 'rev' -or $config.Keys -cnotcontains 'subject' -or
        $config.rev -isnot [long] -or $config.rev -lt 0 -or ($null -ne $config.subject -and
        ($config.subject -isnot [string] -or $config.subject -cnotmatch '\A[^\s\p{Cc}]{1,255}\z'))))) {
        throw 'Expected {} or a revision and an exact NAccount subject (null to revoke).'
    }
    $body = ConvertTo-Json -InputObject $config -Compress
    $secret = ConvertTo-SecureString -String $cipher
    try {
        $reply = Invoke-WebRequest @web -Uri "$origin/api/naccountadmin" -Method Post -Authentication Bearer -Token $secret -ContentType 'application/json' -Body ($utf8.GetBytes($body))
    } finally { $secret.Dispose() }
    if ($reply.StatusCode -ne 200) { throw "Admin configuration HTTP $($reply.StatusCode). Check status before retrying." }
    $reply.Content | ConvertFrom-Json | Select-Object rev,bound,active
    return
}

# Only the existing read-only verification harness receives the management
# credential via private stdin. No browser or browser session is involved.
$psi = [Diagnostics.ProcessStartInfo]::new((Get-Command python.exe -CommandType Application | Select-Object -First 1).Source)
$psi.WorkingDirectory = Split-Path $PSScriptRoot -Parent
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.StandardInputEncoding = $utf8
$psi.Environment.Clear()
foreach ($name in @('PATH','PATHEXT','SystemRoot','WINDIR','SystemDrive','TEMP','TMP','USERPROFILE',
    'LOCALAPPDATA','APPDATA','PROGRAMDATA','ProgramFiles','ProgramFiles(x86)','HOMEDRIVE','HOMEPATH','COMSPEC')) {
    if ($value = [Environment]::GetEnvironmentVariable($name)) { $psi.Environment[$name] = $value }
}
$argv = @('-B','-m','tests.managed','--origin',$origin,'--sha',$Revision,'--project',$Project)
if ($Baseline) { $argv += @('--action','baseline') }
else { $argv += @('--action','verify','--proof',$Proof) }
foreach ($arg in $argv) { $psi.ArgumentList.Add($arg) }
$secret = ConvertTo-SecureString -String $cipher
try {
    $child = [Diagnostics.Process]::Start($psi)
    try {
        try { $child.StandardInput.WriteLine([Net.NetworkCredential]::new('', $secret).Password) } finally { $child.StandardInput.Close() }
        $receipt = $child.StandardOutput.ReadToEnd()
        $child.WaitForExit()
        if ($child.ExitCode -ne 0) { throw 'Forge verification failed.' }
        $receipt.TrimEnd()
    } finally { $child.Dispose() }
} finally { $secret.Dispose() }
