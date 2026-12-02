# Run on the disposable Windows build runner. Use the same per-user installation
# for the published alpha and the candidate so the NSIS upgrade path is exercised.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires a disposable GitHub-hosted runner.' }

$testDir = Join-Path $env:RUNNER_TEMP 'yingzuo-install-check'
$installDir = Join-Path $testDir '映作 安装'
New-Item -Path $testDir -ItemType Directory | Out-Null
$baseline = Join-Path $testDir 'previous.exe'
$installer = (Get-ChildItem dist -Filter 'Yingzuo-Setup-*.exe' -File).FullName
$portable = (Get-ChildItem dist -Filter 'Yingzuo-Portable-*.exe' -File).FullName
Invoke-WebRequest 'https://github.com/TIPSONG/yingzuo/releases/download/v0.1.0-alpha.2/Yingzuo-Setup-0.1.0-alpha.2-x64.exe' -OutFile $baseline
if ((Get-FileHash $baseline).Hash -ne '2436fe4ca62e79ca6f5286cb992c98a3579dabcb2538d397d945883442e2dd60') { throw 'Previous installer hash mismatch.' }

function Run-Checked($executable, $arguments) {
  $options = @{FilePath=$executable; WindowStyle='Hidden'; PassThru=$true; Wait=$true}
  if ($arguments) { $options.ArgumentList = $arguments }
  $process = Start-Process @options
  if ($process.ExitCode -ne 0) { throw "Exit $($process.ExitCode) from $executable" }
}
function Check-Startup($executable, $name, $mode, $expectedRoot) {
  $env:YZ_INIT_CHECK = Join-Path $testDir "$name.json"
  try {
    if ($expectedRoot) { $env:YZ_INIT_EXPECT_DATA_ROOT = $expectedRoot }
    $process = Start-Process -FilePath $executable -WindowStyle Hidden -Wait -PassThru
    $result = Get-Content -LiteralPath $env:YZ_INIT_CHECK -Raw | ConvertFrom-Json
    # The published probe reports ok only in override mode. Here the real
    # installed and portable data locations and the initialized services are the check.
    if ($result.dataRootMode -ne $mode -or !$result.taskService -or !$result.templateService -or
        !$result.onlineService -or $result.methods -le 50 -or $result.workbench -ne 'yingzuo://app/desktop/workbench.html') {
      throw "Startup failed for $name ($($result | ConvertTo-Json -Compress))"
    }
    if ($expectedRoot) {
      if (!$result.ok -or $process.ExitCode -ne 0) { throw "Candidate did not initialize the expected data root for $name." }
    } elseif ($process.ExitCode -ne 1) { throw "Unexpected legacy probe exit $($process.ExitCode)" }
  } finally {
    Remove-Item Env:YZ_INIT_CHECK
    Remove-Item Env:YZ_INIT_EXPECT_DATA_ROOT -ErrorAction SilentlyContinue
  }
}

Run-Checked $baseline "/S /currentuser /D=$installDir"
$appFile = Join-Path $installDir '映作.exe'
Check-Startup $appFile previous installed
$profiles = @('映作','yingzuo') | ForEach-Object { Join-Path $env:APPDATA "$_/data" } |
  Where-Object { Test-Path -LiteralPath (Join-Path $_ 'yingzuo.sqlite') }
if (@($profiles).Count -ne 1) { throw 'Could not identify the installed application data.' }
$sentinel = Join-Path $profiles 'drafts/升级保留.txt'
$marker = [guid]::NewGuid().ToString()
Set-Content -LiteralPath $sentinel -Value $marker -NoNewline
Run-Checked $installer "/S /currentuser /D=$installDir"
Check-Startup $appFile candidate installed $profiles
$expectedApp = Join-Path (Get-ChildItem dist -Directory -Filter 'win-unpacked*' | Select-Object -First 1).FullName 'resources/app.asar'
if ((Get-FileHash $expectedApp).Hash -ne (Get-FileHash (Join-Path $installDir 'resources/app.asar')).Hash) { throw 'Installed code differs from candidate.' }
if ((Get-Content -LiteralPath $sentinel -Raw) -ne $marker) { throw 'Upgrade changed the draft.' }

$uninstaller = (Get-ChildItem -LiteralPath $installDir -Filter 'Uninstall*.exe' -File).FullName
Run-Checked $uninstaller '/S /currentuser'
if (Test-Path -LiteralPath $appFile) { throw 'Uninstall left the executable installed.' }
if ((Get-Content -LiteralPath $sentinel -Raw) -ne $marker) { throw 'Uninstall changed the draft.' }

$portableDir = Join-Path $testDir '映作 便携'
New-Item -Path $portableDir -ItemType Directory | Out-Null
Copy-Item -LiteralPath $portable -Destination $portableDir
New-Item -Path (Join-Path $portableDir 'portable.flag') -ItemType File | Out-Null
Check-Startup (Join-Path $portableDir (Split-Path $portable -Leaf)) portable portable (Join-Path $portableDir 'data')
if (!(Test-Path -LiteralPath (Join-Path $portableDir 'data/yingzuo.sqlite'))) { throw 'Portable database missing.' }
