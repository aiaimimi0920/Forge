# Current-user launcher. Install from a trusted checkout; subsequent runs use its snapshot.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9_-]{0,31}$')][string]$Name,
    [ValidateSet('Install','Start','Status','Stop','Run','AutoStart')][string]$Action = 'Status',
    [string]$Image, [string]$SshAlias, [string]$ExpectedHost,
    [Security.SecureString]$RunnerToken
)
$ErrorActionPreference = 'Stop'
# A PowerShell 7 parent may pass incompatible module paths to Windows PowerShell.
if ($Action -eq 'Run') { $env:PSModulePath = "$PSHOME\Modules" }
$Name = $Name.ToLowerInvariant()
$dir = Join-Path $env:LOCALAPPDATA "Forge\Nodes\$Name"
if ($dir -notmatch '^C:\\') { throw 'A local C: profile is required' }
$file = Join-Path $dir 'node.dpapi'
$launcher = Join-Path $dir 'lan-node.ps1'
$eventName = "Local\ForgeRunner-$Name"
$utf8 = [Text.UTF8Encoding]::new($false, $true)

function Validate-Engine($pin, $aliasName, $machine) {
    if ($pin -cnotmatch '^sha256:[0-9a-f]{64}\z') { throw 'Invalid image pin' }
    if ($aliasName -or $machine) {
        foreach ($value in @($aliasName, $machine)) {
            if (!$value -or $value -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\z') {
                throw 'Both SSH alias and expected hostname are required'
            }
        }
    }
}

if ($Action -eq 'Install') {
    Validate-Engine $Image $SshAlias $ExpectedHost
    if (!$RunnerToken) { throw 'Supply a SecureString from the runner grant' }
    $key = [Net.NetworkCredential]::new('', $RunnerToken).Password
    if ($key -cnotmatch '^[0-9a-f]{64}\z') { throw 'Invalid runner credential' }
    $python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
    if ($python -notmatch '^C:\\') { throw 'A local Python installation is required' }
    $json = @{token=$key; image=$Image; ssh=$SshAlias; hostname=$ExpectedHost; python=$python} | ConvertTo-Json -Compress
    $secret = ConvertTo-SecureString -AsPlainText -Force -String $json
    try { $encrypted = ConvertFrom-SecureString $secret } finally { $secret.Dispose() }
    $null = New-Item -ItemType Directory -Path $dir
    $null = New-Item -ItemType Directory -Path (Join-Path $dir 'runner')
    foreach ($module in '__init__','__main__','calibration','guest','judge','sandbox','lan') {
        [IO.File]::Copy((Join-Path $PSScriptRoot "..\runner\$module.py"), (Join-Path $dir "runner\$module.py"))
    }
    [IO.File]::Copy($PSCommandPath, $launcher)
    [IO.File]::WriteAllText($file, $encrypted, $utf8)
    return "$Name installed"
}

if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Node not installed' }
$shell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -File `"$launcher`" -Name $Name -Action Run"
if ($Action -eq 'AutoStart') {
    $path = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run'
    $value = "`"$shell`" $arguments"
    if ($value.Length -gt 260) { throw 'Startup command too long' }
    $existing = (Get-Item -LiteralPath $path).GetValue("Forge-Node-$Name")
    if ($null -ne $existing -and $existing -cne $value) { throw 'Conflicting startup entry' }
    if ($null -eq $existing) {
        $null = New-ItemProperty -LiteralPath $path -Name "Forge-Node-$Name" -Value $value -PropertyType String
    }
    if ((Get-Item -LiteralPath $path).GetValue("Forge-Node-$Name") -cne $value) { throw 'Startup registration failed' }
    return "$Name registered for current-user logon"
}
if ($Action -ne 'Run') {
    $handle = $null
    if ([Threading.EventWaitHandle]::TryOpenExisting($eventName, [ref]$handle)) {
        try {
            if ($Action -eq 'Stop') { $null = $handle.Set() }
            if ($handle.WaitOne(0)) { return "$Name stopping" }
            return "$Name running"
        } finally { $handle.Dispose() }
    }
    if ($Action -ne 'Start') { return "$Name stopped" }
    $process = Start-Process -FilePath $shell -ArgumentList $arguments -WindowStyle Hidden -WorkingDirectory $dir -PassThru
    try {
        if ($process.WaitForExit(4000)) { throw "$Name failed to start ($($process.ExitCode))" }
        return "$Name started"
    } finally { $process.Dispose() }
}

$created = $false
$signal = [Threading.EventWaitHandle]::new($false, 'ManualReset', $eventName, [ref]$created)
if (!$created) { $signal.Dispose(); throw 'Node already running' }
$stage = 'config'
try {
    $secret = ConvertTo-SecureString -String ([IO.File]::ReadAllText($file, $utf8))
    try { $cfg = [Net.NetworkCredential]::new('', $secret).Password | ConvertFrom-Json }
    finally { $secret.Dispose() }
    Validate-Engine $cfg.image $cfg.ssh $cfg.hostname
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $cfg.python
    $info.WorkingDirectory = $dir
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.Arguments = '-I -B -c "import sys;sys.path.insert(0,''.'');from runner.lan import main;sys.exit(main())" --image ' + $cfg.image
    if ($cfg.ssh) { $info.Arguments += " --ssh $($cfg.ssh) --hostname $($cfg.hostname)" }
    $stage = 'launch'
    $child = [Diagnostics.Process]::Start($info)
    try {
        $stage = 'pipe'
        # Windows PowerShell may prepend a UTF-8 BOM via StreamWriter.
        $bytes = [Text.Encoding]::ASCII.GetBytes($cfg.token + "`n")
        $pipe = $child.StandardInput.BaseStream
        $pipe.Write($bytes, 0, $bytes.Length)
        $pipe.Flush()
        $stage = 'runner'
        while (!$child.HasExited -and !$signal.WaitOne(1000)) {}
    } finally {
        $child.StandardInput.Close()
        $child.WaitForExit()
        $code = $child.ExitCode
        $child.Dispose()
    }
    if ($code) { $stage = "runner exit $code"; throw "Runner exited ($code)" }
} catch {
    $message = '{0:o} {1}: {2} line {3}' -f [DateTime]::UtcNow, $stage, $_.Exception.GetType().Name, $_.InvocationInfo.ScriptLineNumber
    [IO.File]::WriteAllText((Join-Path $dir 'last-failure.txt'), $message, $utf8)
    throw $message
} finally { $signal.Dispose() }
