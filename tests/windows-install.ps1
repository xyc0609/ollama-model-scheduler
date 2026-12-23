# Opt in only on a disposable, clean Windows test account. Use a private
# OLLAMA_MODELS folder with bge-m3 and qwen2.5-coder:7b-base already present.
param(
    [Parameter(Mandatory=$true)][string]$Installer,
    [Parameter(Mandatory=$true)][switch]$DisposableAccount
)
$ErrorActionPreference = 'Stop'
if (!$DisposableAccount -or !$env:OLLAMA_MODELS) { throw 'A disposable profile and model directory are required' }
$package = (Resolve-Path -LiteralPath $Installer).Path
$base = Join-Path $env:LOCALAPPDATA 'Programs\OllamaResidencyScheduler'
$app = Join-Path $base 'app'
$data = Join-Path $env:LOCALAPPDATA 'Ollama Residency Scheduler\Data'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OllamaResidencyScheduler'
$link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Ollama Residency Scheduler.lnk'
foreach ($existing in @($base,$data,$key,$link)) {
    if (Test-Path -LiteralPath $existing) { throw ('Refusing to modify existing profile ' + $existing) }
}
if (Get-Process -Name ResidencyManager -ErrorAction SilentlyContinue) { throw 'Manager already running' }

function Invoke-SchedulerCheck([string]$Program, [string[]]$Options) {
    $p = Start-Process -FilePath $Program -ArgumentList $Options -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw ($Program + ' exit ' + $p.ExitCode) }
}
$env:ORS_OLLAMA = (Get-Command ollama.exe -CommandType Application).Source
$env:ORS_MANAGER = Join-Path $app 'ResidencyManager.exe'
$env:OLLAMA_NO_CLOUD = '1'
$env:OLLAMA_NOPRUNE = '1'
Invoke-SchedulerCheck $package @('--quiet')
try {
    if (!(Test-Path $key) -or !(Test-Path $link)) { throw 'Registration missing' }
    Invoke-SchedulerCheck $env:ORS_MANAGER @('--verify-live')
    node.exe (Join-Path $PSScriptRoot 'windows-live.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Live inference failed' }
    $tray = Start-Process $env:ORS_MANAGER -ArgumentList '--tray' -PassThru
    Start-Sleep -Seconds 4
    if ($tray.HasExited) { throw 'Tray exited early' }
    $fixture = Join-Path $data 'appearance.txt'
    if (Test-Path $fixture) { throw 'Unexpected profile' }
    [IO.File]::WriteAllText($fixture,'en-light')
    $before = (Get-FileHash $fixture).Hash
    Invoke-SchedulerCheck $package @('--quiet')
    if (!$tray.HasExited -or (Test-Path (Join-Path $base 'previous'))) { throw 'Upgrade did not finish' }
    if ($before -ne (Get-FileHash $fixture).Hash) { throw 'Configuration changed during upgrade' }
} finally {
    Invoke-SchedulerCheck (Join-Path $app 'Setup.exe') @('--uninstall','--quiet')
}
foreach ($removed in @($base,$key,$link)) {
    if (Test-Path -LiteralPath $removed) { throw ('Uninstall left ' + $removed) }
}
if ($before -ne (Get-FileHash $fixture).Hash) { throw 'Configuration removed during uninstall' }
Write-Output 'Verified setup, live requests, tray, in-place update and removal. The test profile is retained.'
