# Run in a new native Windows PowerShell process. Only opt in to
# -VerifyUserPath in a disposable Windows account/VM.
param(
  [string]$Source = (Split-Path -Parent $PSScriptRoot),
  [switch]$WithPaseo,
  [switch]$CleanPaseoInstall,
  [string]$DesktopBundleDirectory,
  [switch]$VerifyUserPath,
  [switch]$VerifyBinCollision
)
$ErrorActionPreference = 'Stop'
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) { $PSNativeCommandUseErrorActionPreference = $false }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$npm = (Get-Command npm.cmd -CommandType Application | Select-Object -First 1).Source
$tar = (Get-Command tar.exe -CommandType Application | Select-Object -First 1).Source
$sourceDir = (Resolve-Path -LiteralPath $Source).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('Folio e2e #&() ' + [guid]::NewGuid().ToString('N'))
if (@($WithPaseo.IsPresent, $CleanPaseoInstall.IsPresent, [bool]$DesktopBundleDirectory).Where({ $_ }).Count -gt 1) {
  throw 'Select only one Paseo scenario.'
}

function Assert-Folio([bool]$condition, [string]$message) {
  if (-not $condition) { throw $message }
}

function Write-FolioStep([string]$label) {
  Write-Host ("[windows-install {0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $label)
}

function Get-Sha256([string]$text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

function Get-V1LauncherSource([string]$path) {
  # The frozen v1 launcher differs from v2 only by the retired folioctl command
  # check. Reconstruct it from the staged v2 source and prove it is exact.
  $text = [IO.File]::ReadAllText($path)
  $v2Check = 'if (command !== "folio") throw new Error();'
  $v1Check = 'if (command !== "folio" && command !== "folioctl") throw new Error();'
  Assert-Folio (-not $text.Contains($v1Check)) 'The staged launcher still accepts folioctl.'
  Assert-Folio ($text.Contains($v2Check)) "The staged launcher is missing the single folio-only command check: $v2Check"
  $v1 = $text.Replace($v2Check, $v1Check)
  Assert-Folio ((Get-Sha256 ($v1.Replace("`r`n", "`n"))) -ceq 'fb6e56fde7f9a4c4ed99294ae73de254c02e424d31b268fe2acaf45f3debee5e') 'The reconstructed v1 launcher does not match the historical baseline.'
  return $v1
}

function New-LauncherText([string]$version, [string]$template, [string]$binding) {
  return '// Folio-managed Windows launcher ' + $version + ': ' + $binding + "`r`n" + $template.Replace('__FOLIO_INSTALL_DIR_BASE64__', $binding)
}

function New-WrapperBody([string]$name) {
  return @('@rem Folio-managed Windows command v1', '@echo off', 'setlocal DisableDelayedExpansion',
    ('node.exe "%~dp0folio-launch.mjs" ' + $name + ' %*'), 'exit /b %errorlevel%', '') -join "`r`n"
}

function Start-LoopbackListener {
  $tcp = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $tcp.Start()
  return $tcp
}

function Invoke-FolioInstall {
  # Same download/execute entry as the README, serving this exact snapshot over
  # isolated loopback HTTP instead of depending on what is published to main.
  irm "$fixtureOrigin/install.ps1" | iex
}

function Invoke-FolioInstallWithoutConsole([string]$StdinText) {
  # No console, so CONIN$ cannot open and a piped "y" cannot be treated as consent.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $psi.Arguments = "-NoProfile -NonInteractive -Command `"& { irm '$fixtureOrigin/install.ps1' | iex }`""
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  if ($StdinText) { $proc.StandardInput.Write($StdinText) }
  $proc.StandardInput.Close()
  if (-not $proc.WaitForExit(900000)) {
    try { $proc.Kill() } catch {}
    throw 'Headless Folio installer timed out.'
  }
  return @{ ExitCode = $proc.ExitCode; Stdout = $stdoutTask.Result; Stderr = $stderrTask.Result }
}

function Connect-Folio([string]$origin, [string]$passphrase) {
  $body = @{ passphrase = $passphrase } | ConvertTo-Json -Compress
  $response = Invoke-WebRequest -UseBasicParsing -Uri "$origin/api/auth/login" -Method Post -Body $body `
    -Headers @{ Origin = $origin } -ContentType 'application/json' -SessionVariable folioSession -TimeoutSec 10
  Assert-Folio ($response.StatusCode -eq 200) 'Login failed.'
  return $folioSession
}

function Get-FolioWriteHeaders([string]$origin, $session) {
  $me = Invoke-RestMethod -Uri "$origin/api/auth/me" -WebSession $session -TimeoutSec 10
  return @{ Origin = $origin; 'x-desk-csrf' = $me.csrf }
}

function Get-FolioConnections([string]$origin, $session) {
  (Invoke-RestMethod -Uri "$origin/api/connections" -WebSession $session -TimeoutSec 10).connections
}

function Add-FolioConnection([string]$origin, $session, $headers, [string]$name, [string]$url, [string]$password) {
  $connection = @{ name = $name; url = $url }
  if ($password) { $connection.password = $password }
  (Invoke-RestMethod -Uri "$origin/api/connections" -Method Post -Headers $headers -WebSession $session `
    -ContentType 'application/json' -Body ($connection | ConvertTo-Json -Compress) -TimeoutSec 10).connection
}

function Invoke-PaseoLifecycle([string]$verb) {
  if ($DesktopBundleDirectory) { & $cli daemon $verb --home $env:PASEO_HOME }
  else { & $node $cli daemon $verb --home $env:PASEO_HOME }
}

function Set-FixturePaseoPassword([string]$value) {
  # Use Paseo's own password hash from the isolated npm installation. The
  # generated password never goes in argv, stdout, or the daemon's environment.
  $env:FOLIO_TEST_PASEO_PASSWORD = $value
  try {
    $null = & $node -e @'
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const requireCli = createRequire(process.argv[1]);
const configPath = path.join(process.env.PASEO_HOME, 'config.json');
(async () => {
  const { hashDaemonPassword } = await import(pathToFileURL(requireCli.resolve('@getpaseo/server/auth')).href);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.daemon.auth = { password: hashDaemonPassword(process.env.FOLIO_TEST_PASEO_PASSWORD) };
  fs.writeFileSync(configPath, JSON.stringify(config));
})().catch(() => { process.exitCode = 1; });
'@ -- $cli
    Assert-Folio ($LASTEXITCODE -eq 0) 'Could not set the fixture daemon password.'
  } finally { Remove-Item Env:FOLIO_TEST_PASEO_PASSWORD -ErrorAction SilentlyContinue }
}

Remove-Item Env:FOLIO_SOURCE_DIR -ErrorAction SilentlyContinue
$env:LOCALAPPDATA = Join-Path $root 'local-app-data'
$env:FOLIO_INSTALL_DIR = Join-Path $root 'app'
$env:FOLIO_BIN_DIR = Join-Path $root 'commands'
$env:FOLIO_HOME = Join-Path $root 'home'
$env:DESK_DATA_DIR = Join-Path $env:FOLIO_HOME 'data'
$env:DESK_BIND = '127.0.0.1'
$env:DESK_DEMO = '0'
Remove-Item Env:FOLIO_TASK_ID, Env:FOLIO_STAGE_RUN_ID, Env:FOLIO_CLI_ONLY -ErrorAction SilentlyContinue
$env:FOLIO_SKIP_USER_PATH = if ($VerifyUserPath) { '0' } else { '1' }
$env:FOLIO_SKIP_PASEO_SETUP = '1'
$env:PASEO_HOME = Join-Path $root 'paseo-home'
$env:npm_config_prefix = Join-Path $root 'npm-global'
$env:npm_config_cache = Join-Path $root 'npm-cache'
$env:npm_config_userconfig = Join-Path $root 'npmrc'
$outside = Join-Path $root 'outside'
[void][IO.Directory]::CreateDirectory($outside)
$pathBefore = [Environment]::GetEnvironmentVariable('Path', 'User')
$machinePathBefore = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$jobs = @()
$cli = $null
$fixture = $null
$paseoPidFile = Join-Path $env:PASEO_HOME 'paseo.pid'
$paseoStarted = $false
Push-Location -LiteralPath $outside
try {
  $staged = Join-Path $root 'folio-snapshot'
  [void][IO.Directory]::CreateDirectory($staged)
  foreach ($item in @('package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'client', 'server', 'shared', 'cli')) {
    Copy-Item -LiteralPath (Join-Path $sourceDir $item) -Destination $staged -Recurse
  }
  Copy-Item -LiteralPath (Join-Path $sourceDir 'scripts\install.ps1') -Destination $root
  & $tar -czf (Join-Path $root 'source.tar.gz') -C $root 'folio-snapshot'
  Assert-Folio ($LASTEXITCODE -eq 0) 'Could not archive the source snapshot.'
  [IO.File]::WriteAllText((Join-Path $root 'serve.cjs'), @'
const { createServer } = require('node:http');
const { appendFileSync, createReadStream, writeFileSync } = require('node:fs');
const server = createServer((req, res) => {
  appendFileSync('request-log.txt', `${req.method} ${req.url}\n`);
  if (req.url === '/install.ps1') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    createReadStream('install.ps1').pipe(res);
  } else if (
    req.url === '/source.tar.gz'
    || req.url === '/AchanYao/folio/archive/refs/tags/v0.2.0.tar.gz'
    || req.url === '/AchanYao/folio/archive/refs/heads/main.tar.gz'
  ) {
    res.setHeader('Content-Type', 'application/gzip');
    if (req.method === 'HEAD') { res.writeHead(200).end(); return; }
    createReadStream('source.tar.gz').pipe(res);
  } else if (req.url === '/latest-tag') {
    res.writeHead(302, { Location: '/AchanYao/folio/releases/tag/v0.2.0' }).end();
  } else if (req.url === '/latest-empty') {
    res.writeHead(302, { Location: '/AchanYao/folio/releases' }).end();
  } else if (req.url === '/AchanYao/folio/releases/tag/v0.2.0' || req.url === '/AchanYao/folio/releases') {
    res.writeHead(200).end();
  } else { res.writeHead(404).end(); }
});
server.listen(0, '127.0.0.1', () => writeFileSync('fixture-port', String(server.address().port)));
'@)
  $fixture = Start-Process -FilePath $node -ArgumentList 'serve.cjs' -WorkingDirectory $root -WindowStyle Hidden -PassThru
  $portFile = Join-Path $root 'fixture-port'
  for ($try = 0; $try -lt 100 -and -not (Test-Path -LiteralPath $portFile); $try++) { Start-Sleep -Milliseconds 50 }
  Assert-Folio ((Test-Path -LiteralPath $portFile) -and -not $fixture.HasExited) 'Archive fixture did not start.'
  $fixtureOrigin = 'http://127.0.0.1:' + [IO.File]::ReadAllText($portFile)
  $requestLog = Join-Path $root 'request-log.txt'
  $env:FOLIO_GITHUB_BASE_URL = $fixtureOrigin
  $env:FOLIO_RELEASES_LATEST_URL = "$fixtureOrigin/latest-tag"
  Remove-Item Env:FOLIO_ARCHIVE_URL, Env:FOLIO_VERSION, Env:FOLIO_REF -ErrorAction SilentlyContinue
  # Invalid and missing FOLIO_VERSION fail fast without falling back to main.
  $env:FOLIO_VERSION = '../bad'
  $badVersionErr = $null
  try { Invoke-FolioInstall | Out-Null } catch { $badVersionErr = $_.Exception.Message }
  Assert-Folio ($badVersionErr -and $badVersionErr.Contains('Invalid FOLIO_VERSION')) 'Invalid FOLIO_VERSION was not rejected.'
  $env:FOLIO_VERSION = '9.9.9'
  $missingVersionErr = $null
  try { Invoke-FolioInstall | Out-Null } catch { $missingVersionErr = $_.Exception.Message }
  Assert-Folio ($missingVersionErr -and $missingVersionErr.Contains('9.9.9')) 'Missing FOLIO_VERSION tag did not fail.'
  Assert-Folio (-not ([IO.File]::ReadAllText($requestLog)).Contains('/archive/refs/heads/main.tar.gz')) 'Missing FOLIO_VERSION fell back to main.'
  Remove-Item Env:FOLIO_VERSION -ErrorAction SilentlyContinue
  $occupied = Start-LoopbackListener
  $env:DESK_PORT = $occupied.LocalEndpoint.Port.ToString()
  $origin = 'http://127.0.0.1:' + $env:DESK_PORT
  $scriptBin = Join-Path $root '%FOLIO_TEST_PATH_REF%'
  $outsideBin = Join-Path $root 'external commands'
  [void][IO.Directory]::CreateDirectory($scriptBin)
  [void][IO.Directory]::CreateDirectory($outsideBin)
  [void][IO.Directory]::CreateDirectory($env:FOLIO_BIN_DIR)
  $externalScript = Join-Path $scriptBin 'folio.ps1'
  $external = Join-Path $outsideBin 'folio.cmd'
  $marker = Join-Path $outside 'unknown-folio-ran'
  $foreignBody = "@echo off`r`n>unknown-folio-ran echo executed`r`n"
  [IO.File]::WriteAllText($externalScript, 'Set-Content -LiteralPath unknown-folio-ran -Value executed')
  [IO.File]::WriteAllText($external, $foreignBody)
  $externalScriptHash = (Get-FileHash -LiteralPath $externalScript).Hash
  $externalHash = (Get-FileHash -LiteralPath $external).Hash
  $pathOriginal = $env:Path
  $pathExtOriginal = $env:PATHEXT
  $env:FOLIO_TEST_PATH_REF = 'missing expanded directory'
  $env:PATHEXT = '.COM;.EXE;.BAT;.CMD'
  $env:Path = "$scriptBin;$outsideBin;$pathOriginal"
  $pathWithConflict = $env:Path
  $resolvedPowerShell = (Get-Command folio -CommandType ExternalScript,Application -ErrorAction Stop).Source
  $resolvedCmd = & (Join-Path $env:SystemRoot 'System32\where.exe') '$PATH:folio' | Select-Object -First 1
  Assert-Folio ($resolvedPowerShell -eq $externalScript -and $resolvedCmd -eq $external) 'The two shells did not resolve the expected distinct fixture paths.'
  $profileExists = Test-Path -LiteralPath $PROFILE.CurrentUserCurrentHost
  $profileHash = if ($profileExists) { (Get-FileHash -LiteralPath $PROFILE.CurrentUserCurrentHost).Hash }
  $current = Join-Path $env:FOLIO_INSTALL_DIR 'current'
  foreach ($name in @('folio.cmd', 'folio.exe', 'folio.ps1', 'folio.bat')) {
    $target = Join-Path $env:FOLIO_BIN_DIR $name
    [IO.File]::WriteAllText($target, $foreignBody)
    $hash = (Get-FileHash -LiteralPath $target).Hash
    $failure = $null
    try { Invoke-FolioInstall | Out-Null } catch { $failure = $_.Exception.Message }
    Assert-Folio ($failure -and $failure.Contains($target) -and $failure.Contains('FOLIO_BIN_DIR')) "Missing collision diagnostic for $target."
    Assert-Folio ((Get-FileHash -LiteralPath $target).Hash -eq $hash) 'Installer modified a conflicting target file.'
    Assert-Folio (-not (Test-Path -LiteralPath $current) -and -not (Test-Path -LiteralPath $marker)) 'Installer published or executed a conflict.'
    Remove-Item -LiteralPath $target
  }
  $launcher = Join-Path $env:FOLIO_BIN_DIR 'folio-launch.mjs'
  $binding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($env:FOLIO_INSTALL_DIR))
  $v1Source = Get-V1LauncherSource (Join-Path $staged 'cli\windows-launch.mjs')
  $v2Source = [IO.File]::ReadAllText((Join-Path $staged 'cli\windows-launch.mjs'))
  Assert-Folio ((Get-Sha256 ($v2Source.Replace("`r`n", "`n"))) -ceq '0d8bc8e9909d0762d8dfcb549e12891930ce0715dd03e89c1ccb4ff4757d2836') 'The staged launcher is not the frozen v2 source.'
  $v1Text = New-LauncherText 'v1' $v1Source $binding
  $v2Text = (New-LauncherText 'v2' $v2Source $binding).Replace("`r`n", "`n")
  $legacyBody = New-WrapperBody 'folioctl'
  [IO.File]::WriteAllText($launcher, $v1Text, [Text.Encoding]::Unicode)
  $encodingHash = (Get-FileHash -LiteralPath $launcher).Hash
  $failure = $null
  try { Invoke-FolioInstall | Out-Null } catch { $failure = $_.Exception.Message }
  Assert-Folio ($failure -and $failure.Contains($launcher) -and $failure.Contains('FOLIO_BIN_DIR')) 'Installer accepted the UTF-16LE launcher with a valid v1 body.'
  Assert-Folio ((Get-FileHash -LiteralPath $launcher).Hash -eq $encodingHash -and -not (Test-Path -LiteralPath $current)) 'Installer modified the UTF-16LE launcher or published current.'
  Remove-Item -LiteralPath $launcher
  # Exact legacy bytes without a managed launcher are third-party provenance.
  # The first and every later install must preserve them; only a v1 launcher
  # observed during the same run authorizes removing its managed wrapper.
  $legacyWrapper = Join-Path $env:FOLIO_BIN_DIR 'folioctl.cmd'
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  $legacyHash = (Get-FileHash -LiteralPath $legacyWrapper).Hash
  Write-FolioStep 'first install with PATH conflict and legacy folioctl.cmd'
  $installOutput = @(Invoke-FolioInstall *>&1 | ForEach-Object { if ($null -ne $_) { $_.ToString() } }) -join "`n"
  Assert-Folio (([IO.File]::ReadAllText($requestLog)).Contains('/AchanYao/folio/archive/refs/tags/v0.2.0.tar.gz')) 'Default install did not follow /releases/latest redirect to the release tag.'
  $expectedCommand = Join-Path $env:FOLIO_BIN_DIR 'folio.cmd'
  $missingCollisionChecks = @()
  if ($installOutput.IndexOf("(PowerShell filesystem search): $externalScript.", [StringComparison]::OrdinalIgnoreCase) -lt 0) { $missingCollisionChecks += "PowerShell path ($externalScript)" }
  if ($installOutput.IndexOf("(Cmd filesystem search): $external.", [StringComparison]::OrdinalIgnoreCase) -lt 0) { $missingCollisionChecks += "Cmd path ($external)" }
  if ($installOutput.IndexOf($expectedCommand, [StringComparison]::OrdinalIgnoreCase) -lt 0) { $missingCollisionChecks += "installed command ($expectedCommand)" }
  if ($installOutput.IndexOf('FOLIO_BIN_DIR', [StringComparison]::Ordinal) -lt 0) { $missingCollisionChecks += 'FOLIO_BIN_DIR' }
  if ($installOutput -match '\(this session\).*PATH') { $missingCollisionChecks += 'unexpected (this session) PATH rewrite' }
  Assert-Folio ($missingCollisionChecks.Count -eq 0) ("PATH collision guidance check failed [$($missingCollisionChecks -join ', ')]. Actual output:`n$installOutput")
  Assert-Folio ($installOutput -notmatch 'folioctl') 'Installer output advertised the retired standalone command.'
  Assert-Folio ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -ceq
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v2Text))) 'A new install did not create the exact v2 launcher.'
  Assert-Folio ((Get-FileHash -LiteralPath $legacyWrapper).Hash -eq $legacyHash -and
    @(Get-ChildItem -LiteralPath $env:FOLIO_BIN_DIR -Force | Where-Object Name -like 'folioctl*').Count -eq 1) 'The first install removed or added a standalone folioctl command.'
  Assert-Folio ($pathWithConflict -ceq $env:Path -and $machinePathBefore -ceq [Environment]::GetEnvironmentVariable('Path', 'Machine')) 'Installer modified process/machine PATH.'
  Assert-Folio ((Get-FileHash -LiteralPath $externalScript).Hash -eq $externalScriptHash -and
    (Get-FileHash -LiteralPath $external).Hash -eq $externalHash -and -not (Test-Path -LiteralPath $marker)) 'Installer modified or ran an external command.'
  Assert-Folio ($profileExists -eq (Test-Path -LiteralPath $PROFILE.CurrentUserCurrentHost)) 'Installer changed profile presence.'
  if ($profileExists) { Assert-Folio ($profileHash -eq (Get-FileHash -LiteralPath $PROFILE.CurrentUserCurrentHost).Hash) 'Installer modified a shell profile.' }
  $env:Path = "$env:FOLIO_BIN_DIR;$pathOriginal"
  $env:PATHEXT = $pathExtOriginal
  if (-not $VerifyUserPath) {
    Assert-Folio ($pathBefore -ceq [Environment]::GetEnvironmentVariable('Path', 'User')) 'User PATH changed with the skip flag.'
  }
  Write-FolioStep 'first install checks passed; testing repeat install fallback to main'
  $v2Hash = (Get-FileHash -LiteralPath $launcher).Hash
  $env:FOLIO_RELEASES_LATEST_URL = "$fixtureOrigin/latest-empty"
  Invoke-FolioInstall
  Assert-Folio (([IO.File]::ReadAllText($requestLog)).Contains('/AchanYao/folio/archive/refs/heads/main.tar.gz')) 'Empty /releases/latest did not fall back to main.'
  $env:FOLIO_ARCHIVE_URL = "$fixtureOrigin/source.tar.gz"
  Assert-Folio ((Get-FileHash -LiteralPath $launcher).Hash -eq $v2Hash -and
    (Get-FileHash -LiteralPath $legacyWrapper).Hash -eq $legacyHash -and
    @(Get-ChildItem -LiteralPath $env:FOLIO_BIN_DIR -Force | Where-Object Name -like 'folioctl*').Count -eq 1) 'A repeated install replaced the v2 launcher, adopted the third-party wrapper, or changed the standalone command set.'
  $mainHelp = folio --help | Out-String
  Assert-Folio ($LASTEXITCODE -eq 0 -and $mainHelp.Contains('folio attachment upload')) 'PowerShell help did not list the unified attachment command.'
  Assert-Folio ($mainHelp -notmatch 'folioctl') 'PowerShell help advertised the retired standalone command.'
  $attachmentHelp = & $env:ComSpec /d /c 'folio attachment --help' | Out-String
  Assert-Folio ($LASTEXITCODE -eq 0 -and $attachmentHelp.Contains('folio attachment download')) 'cmd attachment help failed.'
  Assert-Folio ($attachmentHelp -notmatch 'folioctl') 'Attachment help advertised the retired standalone command.'
  Assert-Folio (-not (Test-Path -LiteralPath $env:DESK_DATA_DIR)) 'Attachment help created a local data directory.'

  try {
    $message = & $env:ComSpec /d /c 'folio start 2>&1' | Out-String
    Assert-Folio ($LASTEXITCODE -eq 1 -and $message -match [regex]::Escape($origin.Substring(7)) -and $occupied.Server.IsBound) 'Occupied port did not produce the normal CLI error or the unrelated listener was disturbed.'
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $env:DESK_DATA_DIR 'desk.sqlite'))) 'A port conflict opened the daily database.'
  } finally { $occupied.Stop() }

  Write-FolioStep 'starting site and verifying health/passphrase/login'
  folio start
  Assert-Folio ($LASTEXITCODE -eq 0) 'PowerShell start failed.'
  & $env:ComSpec /d /c 'folio status'
  Assert-Folio ($LASTEXITCODE -eq 0) 'cmd status failed.'
  $frontPage = Invoke-WebRequest -UseBasicParsing -Uri $origin -TimeoutSec 10
  Assert-Folio ($frontPage.StatusCode -eq 200 -and $frontPage.Content -match '/assets/') 'Production frontend did not load.'
  $health = Invoke-RestMethod -Uri "$origin/health" -TimeoutSec 10
  Assert-Folio ($health.ok -and $health.demo -eq $false) 'Daily health check failed.'
  $passfile = Join-Path $env:DESK_DATA_DIR 'owner-passphrase.txt'
  $me = Invoke-RestMethod -Uri "$origin/api/auth/me" -TimeoutSec 10
  Assert-Folio ($me.authRequired -eq $false -and $me.csrf -and -not (Test-Path -LiteralPath $passfile)) 'Fresh daily site did not bootstrap without a passphrase file.'
  $passphrase = [guid]::NewGuid().ToString('N')
  $null = $passphrase | folio passphrase set --stdin
  Assert-Folio ($LASTEXITCODE -eq 0) 'Could not set a private site passphrase.'
  $null = Connect-Folio $origin $passphrase
  Write-FolioStep 'testing failed upgrade rollback with missing source'
  $oldRelease = [IO.File]::ReadAllText($current)
  # Seed the exact old pair and prove a failed upgrade leaves it untouched.
  [IO.File]::WriteAllText($launcher, $v1Text)
  $v1Hash = (Get-FileHash -LiteralPath $launcher).Hash
  $env:FOLIO_SOURCE_DIR = Join-Path $root 'missing-source'
  $failed = $false
  try { Invoke-FolioInstall } catch { $failed = $true }
  Remove-Item Env:FOLIO_SOURCE_DIR
  Assert-Folio ($failed -and $oldRelease -ceq [IO.File]::ReadAllText($current)) 'A failed upgrade changed the active release.'
  Assert-Folio ((Get-FileHash -LiteralPath $launcher).Hash -eq $v1Hash -and
    (Get-FileHash -LiteralPath $legacyWrapper).Hash -eq $legacyHash) 'A failed upgrade modified the v1 launcher or legacy wrapper.'
  Assert-Folio (@(Get-ChildItem -LiteralPath $env:FOLIO_BIN_DIR -Force | Where-Object Name -like 'folioctl*').Count -eq 1) 'A failed upgrade changed the standalone command set.'

  # Deny delete while allowing the installer to check the exact wrapper bytes.
  # A failed cleanup after publication must restore both the pointer and v1.
  Write-FolioStep 'testing held legacy wrapper cleanup rollback'
  $held = [IO.File]::Open($legacyWrapper, 'Open', 'Read', 'Read')
  try {
    $failure = $null
    try { Invoke-FolioInstall } catch { $failure = $_ }
    Assert-Folio ($failure -and $failure.Exception.Message.Contains('folioctl.cmd')) 'The held legacy wrapper did not fail at cleanup.'
    Assert-Folio ($oldRelease -ceq [IO.File]::ReadAllText($current) -and
      (Get-FileHash -LiteralPath $launcher).Hash -eq $v1Hash -and
      (Get-FileHash -LiteralPath $legacyWrapper).Hash -eq $legacyHash) 'Failed cleanup did not restore the old installation.'
  } finally { $held.Dispose() }

  Write-FolioStep 'testing v1-to-v2 launcher upgrade'
  Invoke-FolioInstall
  Assert-Folio ($oldRelease -ne [IO.File]::ReadAllText($current)) 'Successful upgrade did not switch the pointer.'
  Assert-Folio ([Convert]::ToBase64String([IO.File]::ReadAllBytes($launcher)) -ceq
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v2Text))) 'Successful upgrade did not replace the v1 launcher with the exact v2 launcher.'
  Assert-Folio (-not (Test-Path -LiteralPath $legacyWrapper)) 'Successful upgrade did not remove the exact legacy wrapper.'
  Assert-Folio (@(Get-ChildItem -LiteralPath $env:FOLIO_BIN_DIR -Force | Where-Object Name -like 'folioctl*').Count -eq 0) 'Successful upgrade left a standalone folioctl command.'
  $attachmentHelp = folio attachment --help | Out-String
  Assert-Folio ($LASTEXITCODE -eq 0 -and $attachmentHelp.Contains('folio attachment upload') -and
    $attachmentHelp -notmatch 'folioctl') 'The v2 launcher did not dispatch the unified attachment command.'
  folio status
  Assert-Folio ($LASTEXITCODE -eq 0) 'Upgrade disrupted the original running release.'
  $v2Hash = (Get-FileHash -LiteralPath $launcher).Hash
  # v1 was observed and its wrapper was removed. A later run must not adopt a
  # new third-party wrapper that happens to have the exact legacy bytes.
  Write-FolioStep 'testing repeat upgrade preserves third-party wrapper'
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  Invoke-FolioInstall
  Assert-Folio ($v2Hash -eq (Get-FileHash -LiteralPath $launcher).Hash -and
    (Get-FileHash -LiteralPath $legacyWrapper).Hash -eq $legacyHash) 'A repeated upgrade changed the v2 launcher or adopted the third-party wrapper.'
  [IO.File]::Delete($legacyWrapper)
  Write-FolioStep 'testing cmd stop/start and PowerShell stop'
  & $env:ComSpec /d /c 'folio stop'
  Assert-Folio ($LASTEXITCODE -eq 0) 'cmd stop failed.'
  folio status | Out-Null
  Assert-Folio ($LASTEXITCODE -eq 1) 'Stop did not release the site.'
  & $env:ComSpec /d /c 'folio start'
  Assert-Folio ($LASTEXITCODE -eq 0) 'cmd start failed.'
  Assert-Folio (-not (Test-Path -LiteralPath $passfile)) 'Reinstall recreated a plaintext passphrase file.'
  $null = Connect-Folio $origin $passphrase
  folio stop
  Assert-Folio ($LASTEXITCODE -eq 0) 'PowerShell stop failed.'

  Write-FolioStep 'testing failed install preserves active release'
  $active = [IO.File]::ReadAllText($current)
  $activeLauncher = (Get-FileHash -LiteralPath $launcher).Hash
  $env:FOLIO_SOURCE_DIR = Join-Path $root 'missing-source'
  $failed = $false
  try { Invoke-FolioInstall } catch { $failed = $true }
  Assert-Folio ($failed -and $active -eq [IO.File]::ReadAllText($current) -and
    $activeLauncher -eq (Get-FileHash -LiteralPath $launcher).Hash) 'Failed install changed the active release or launcher.'
  Remove-Item Env:FOLIO_SOURCE_DIR
  Write-Output 'PASS: downloaded installer and source archive, PowerShell and cmd CLI, conflict, health/login, v1-to-v2 launcher upgrade, third-party wrapper preservation, and rollback.'

  if ($WithPaseo -or $CleanPaseoInstall -or $DesktopBundleDirectory) {
    $cliPackage = Join-Path $env:npm_config_prefix 'node_modules\@getpaseo\cli'
    $env:FOLIO_SKIP_PASEO_SETUP = '0'
    $desktopDir = Join-Path $env:LOCALAPPDATA 'Programs\Paseo'
    if ($CleanPaseoInstall) {
      Assert-Folio (-not (Get-Command paseo -ErrorAction SilentlyContinue) -and
        -not (Test-Path -LiteralPath $cliPackage) -and -not (Test-Path -LiteralPath $env:PASEO_HOME)) 'Clean Paseo test requires absent CLI and home in a disposable Windows account.'
      [void][IO.Directory]::CreateDirectory((Join-Path $desktopDir 'resources'))
      [void][IO.Directory]::CreateDirectory($env:PASEO_HOME)
      [IO.File]::WriteAllText($paseoPidFile, '{')
      $failed = $false
      try { Invoke-FolioInstall } catch { $failed = $_.Exception.Message -like '*Paseo installation check did not complete*' }
      Assert-Folio ($failed -and -not (Test-Path -LiteralPath $cliPackage) -and
        [IO.File]::ReadAllText($paseoPidFile) -ceq '{') 'Ambiguous Paseo evidence did not prevent npm installation or was modified.'
      folio start | Out-Null
      Assert-Folio ($LASTEXITCODE -eq 0) 'Folio stopped being usable after the Paseo check failed.'
      $null = Connect-Folio $origin $passphrase
      folio stop | Out-Null
      Assert-Folio ($LASTEXITCODE -eq 0) 'Folio stop failed after the ambiguous case.'
      Remove-Item -LiteralPath $paseoPidFile, (Join-Path $desktopDir 'resources'), $desktopDir -Force
      Remove-Item Env:FOLIO_INSTALL_PASEO -ErrorAction SilentlyContinue
      $headless = Invoke-FolioInstallWithoutConsole -StdinText "y`n"
      Assert-Folio ($headless.ExitCode -eq 0 -and -not (Test-Path -LiteralPath $cliPackage)) (
        "Missing Paseo was installed without consent or the headless installer failed.`n$($headless.Stdout)`n$($headless.Stderr)")
      $env:FOLIO_INSTALL_PASEO = '1'
      Invoke-FolioInstall
      Remove-Item Env:FOLIO_INSTALL_PASEO -ErrorAction SilentlyContinue
      Assert-Folio ((Test-Path -LiteralPath $cliPackage) -and -not (Get-ChildItem -LiteralPath $env:PASEO_HOME -Force)) 'Confirmed install did not add only the npm CLI.'
      Write-Output 'PASS: ambiguous traces block npm without breaking Folio; absence without consent does not install; FOLIO_INSTALL_PASEO=1 installs only the official CLI.'
    } elseif ($DesktopBundleDirectory) {
      $bundle = (Resolve-Path -LiteralPath $DesktopBundleDirectory).Path
      Assert-Folio ((Test-Path -LiteralPath (Join-Path $bundle 'Paseo.exe') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $bundle 'resources\bin\paseo.cmd') -PathType Leaf)) 'Provide an extracted official Windows Paseo Desktop bundle.'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $desktopDir))
      Copy-Item -LiteralPath $bundle -Destination $desktopDir -Recurse
      $cli = Join-Path $desktopDir 'resources\bin\paseo.cmd'
      Assert-Folio (-not (Get-Command paseo -ErrorAction SilentlyContinue)) 'Desktop test requires no PATH CLI.'
    } else {
      & $npm install -g @getpaseo/cli
      Assert-Folio ($LASTEXITCODE -eq 0) 'Could not stage the official CLI in the isolated prefix.'
    }
    if (-not $DesktopBundleDirectory) {
      $packageFile = Join-Path $cliPackage 'package.json'
      $cliManifest = [IO.File]::ReadAllText($packageFile) | ConvertFrom-Json
      $cli = Join-Path $cliPackage $cliManifest.bin.paseo
      $shimFile = Join-Path $env:npm_config_prefix 'paseo.cmd'
      $shimWriteTime = (Get-Item -LiteralPath $shimFile).LastWriteTimeUtc
    }
    [void][IO.Directory]::CreateDirectory($env:PASEO_HOME)
    $listener = Start-LoopbackListener
    $paseoPort = $listener.LocalEndpoint.Port
    $listener.Stop()
    $config = Join-Path $env:PASEO_HOME 'config.json'
    [IO.File]::WriteAllText($config, (@{ version = 1; daemon = @{ listen = "127.0.0.1:$paseoPort"; relay = @{ enabled = $false } } } | ConvertTo-Json -Depth 6 -Compress))
    $manualPassword = if (-not $DesktopBundleDirectory) { [guid]::NewGuid().ToString('N') } else { $null }
    if ($manualPassword) { Set-FixturePaseoPassword $manualPassword }
    $configHash = (Get-FileHash -LiteralPath $config).Hash
    Invoke-FolioInstall
    Assert-Folio (-not (Test-Path -LiteralPath $paseoPidFile)) 'Installing Folio started a previously stopped daemon.'
    if ($DesktopBundleDirectory) {
      Assert-Folio (-not (Test-Path -LiteralPath $cliPackage)) 'Folio installed a separate CLI over the Desktop bundle.'
    } else {
      Assert-Folio ($shimWriteTime -eq (Get-Item -LiteralPath $shimFile).LastWriteTimeUtc) 'Folio reinstalled the existing CLI.'
    }
    Assert-Folio ((Get-FileHash -LiteralPath $config).Hash -eq $configHash) 'Folio changed the stopped Paseo configuration.'

    $paseoStarted = $true
    Invoke-PaseoLifecycle start | Out-Null
    Assert-Folio ($LASTEXITCODE -eq 0) 'The test could not manually start the installed daemon.'
    $pidHash = (Get-FileHash -LiteralPath $paseoPidFile).Hash
    $configHash = (Get-FileHash -LiteralPath $config).Hash

    # The source entry point is not a managed site and does not take its lock.
    # Exercise an ordinary source entry writer before AND after reinstall.
    $oldReleaseDir = Join-Path $env:FOLIO_INSTALL_DIR ('releases\' + [IO.File]::ReadAllText($current).Trim())
    $legacy = Start-Process -FilePath $node -ArgumentList '--import','tsx','server/main.ts' -WorkingDirectory $oldReleaseDir -WindowStyle Hidden -PassThru
    try {
      $online = $false
      for ($try = 0; $try -lt 100 -and -not $legacy.HasExited; $try++) {
        try { $online = (Invoke-RestMethod -Uri "$origin/health" -TimeoutSec 2).ok } catch { Start-Sleep -Milliseconds 200 }
        if ($online) { break }
      }
      Assert-Folio ($online) 'Could not start the source-entry Folio fixture.'
      $session = Connect-Folio $origin $passphrase
      $headers = Get-FolioWriteHeaders $origin $session
      $before = @(Get-FolioConnections $origin $session)
      Assert-Folio ($before.Count -eq 0) 'Folio automatically added a connection.'
      $manual = Add-FolioConnection $origin $session $headers 'Local fixture' "ws://127.0.0.1:$paseoPort/ws" $manualPassword
      $tested = Invoke-RestMethod -Uri "$origin/api/connections/$($manual.id)/test" -Method Post -Headers $headers -WebSession $session -TimeoutSec 30
      Assert-Folio ($tested.ok) 'The manually added connection failed its connection test.'
      Assert-Folio ((Invoke-WebRequest -UseBasicParsing -Uri "$origin/api/connections/$($manual.id)/catalog" -WebSession $session -TimeoutSec 30).StatusCode -eq 200) 'The manually added connection could not read the real catalog.'
      $database = Join-Path $env:DESK_DATA_DIR 'desk.sqlite'
      $dailyHash = (Get-FileHash -LiteralPath $database).Hash
      $secrets = Join-Path $env:DESK_DATA_DIR 'secrets.json'
      $secretsHash = if (Test-Path -LiteralPath $secrets) { (Get-FileHash -LiteralPath $secrets).Hash } else { $null }
      Invoke-FolioInstall
      Assert-Folio ((Get-FileHash -LiteralPath $database).Hash -eq $dailyHash) 'Installer modified the live source-entry database.'
      if ($secretsHash) { Assert-Folio ((Get-FileHash -LiteralPath $secrets).Hash -eq $secretsHash) 'Installer modified the live source-entry secrets.' }
      else { Assert-Folio (-not (Test-Path -LiteralPath $secrets)) 'Installer created an unexpected secrets file.' }
      Assert-Folio ((Get-FileHash -LiteralPath $config).Hash -eq $configHash -and (Get-FileHash -LiteralPath $paseoPidFile).Hash -eq $pidHash) 'The running daemon or its configuration was replaced.'
      $second = Add-FolioConnection $origin $session $headers 'Second fixture' 'ws://127.0.0.1:1/ws' ([guid]::NewGuid().ToString('N'))
      Assert-Folio (@(Get-FolioConnections $origin $session).Count -eq 2) 'The source-entry writer did not see exactly the two manually added connections.'
    } finally { if (-not $legacy.HasExited) { $legacy.Kill(); [void]$legacy.WaitForExit(5000) } }

    folio start | Out-Null
    Assert-Folio ($LASTEXITCODE -eq 0) 'Could not switch back to the managed site.'
    $session = Connect-Folio $origin $passphrase
    $rows = @(Get-FolioConnections $origin $session)
    Assert-Folio ($rows.Count -eq 2 -and $manual.id -in $rows.id -and $second.id -in $rows.id -and
      (-not (Test-Path -LiteralPath $passfile))) 'Upgrade did not preserve manually added connections without a plaintext passphrase file.'
    $headers = Get-FolioWriteHeaders $origin $session
    $tested = Invoke-RestMethod -Uri "$origin/api/connections/$($manual.id)/test" -Method Post -Headers $headers -WebSession $session -TimeoutSec 30
    Assert-Folio ($tested.ok) 'Existing connection could not authenticate after the old source entry wrote another secret.'
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $env:DESK_DATA_DIR '.folio-paseo-pending.json'))) 'Unexpected pending registration file.'
    folio stop | Out-Null
    Assert-Folio ($LASTEXITCODE -eq 0) 'Folio stop failed after the manual host check.'
    Write-Output 'PASS: stopped and running Paseo unchanged; no installer database writes; manual test/catalog and source-entry upgrade persistence.'
  }
  Write-FolioStep 'testing FOLIO_CLI_ONLY=1 thin install mode'
  $thinInstall = Join-Path $root 'thin-install'
  $thinBin = Join-Path $root 'thin-bin'
  $savedInstall = $env:FOLIO_INSTALL_DIR
  $savedBin = $env:FOLIO_BIN_DIR
  $savedArchive = $env:FOLIO_ARCHIVE_URL
  $savedSource = $env:FOLIO_SOURCE_DIR
  $savedSkipPaseo = $env:FOLIO_SKIP_PASEO_SETUP
  $savedInstallPaseo = $env:FOLIO_INSTALL_PASEO
  try {
    $env:FOLIO_INSTALL_DIR = $thinInstall
    $env:FOLIO_BIN_DIR = $thinBin
    $env:FOLIO_CLI_ONLY = '1'
    $env:FOLIO_INSTALL_PASEO = '1'
    Remove-Item Env:FOLIO_SKIP_PASEO_SETUP, Env:FOLIO_ARCHIVE_URL -ErrorAction SilentlyContinue
    $env:FOLIO_SOURCE_DIR = $sourceDir
    $thinOut = @(Invoke-FolioInstall *>&1 | ForEach-Object { if ($null -ne $_) { $_.ToString() } }) -join "`n"
    Assert-Folio ($thinOut.Contains('CLI-only mode') -and $thinOut.Contains('Paseo installation check was skipped')) 'Thin install did not report skipping Paseo in CLI-only mode.'
    $thinCurrent = [IO.File]::ReadAllText((Join-Path $thinInstall 'current')).Trim()
    $thinRelease = Join-Path $thinInstall ('releases\' + $thinCurrent)
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $thinRelease 'node_modules'))) 'Thin install created node_modules.'
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $thinRelease 'server'))) 'Thin install copied server/.'
    Assert-Folio (Test-Path -LiteralPath (Join-Path $thinRelease 'cli\folio.mjs') -PathType Leaf) 'Thin install is missing cli/folio.mjs.'
    Assert-Folio (Test-Path -LiteralPath (Join-Path $thinRelease 'cli\windows-launch.mjs') -PathType Leaf) 'Thin install is missing cli/windows-launch.mjs.'
    $thinCmd = Join-Path $thinBin 'folio.cmd'
    $thinVer = (& $thinCmd --version | Out-String).Trim()
    $expectedVer = (Get-Content -LiteralPath (Join-Path $sourceDir 'package.json') -Raw | ConvertFrom-Json).version
    Assert-Folio ($LASTEXITCODE -eq 0 -and $thinVer -eq $expectedVer) "Thin folio.cmd --version mismatch: $thinVer vs $expectedVer"
    $thinToolHelp = & $thinCmd tool --help | Out-String
    Assert-Folio ($LASTEXITCODE -eq 0 -and $thinToolHelp.Contains('folio tool')) 'Thin folio tool --help failed.'
    $thinAttachHelp = & $thinCmd attachment --help | Out-String
    Assert-Folio ($LASTEXITCODE -eq 0 -and $thinAttachHelp.Contains('folio attachment')) 'Thin folio attachment --help failed.'
    $savedEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $thinStartOut = @(& $thinCmd start 2>&1 | ForEach-Object { if ($null -ne $_) { $_.ToString() } }) -join "`n"
      $thinStartExit = $LASTEXITCODE
    } finally { $ErrorActionPreference = $savedEap }
    Assert-Folio ($thinStartExit -eq 1 -and $thinStartOut.Contains('FOLIO_CLI_ONLY=1')) "Thin folio start did not fail with FOLIO_CLI_ONLY=1 guidance. Output: $thinStartOut"

    Remove-Item Env:FOLIO_SOURCE_DIR -ErrorAction SilentlyContinue
    $env:FOLIO_ARCHIVE_URL = "$fixtureOrigin/source.tar.gz"
    Invoke-FolioInstall | Out-Null
    $thinArchiveCurrent = [IO.File]::ReadAllText((Join-Path $thinInstall 'current')).Trim()
    $thinArchiveRelease = Join-Path $thinInstall ('releases\' + $thinArchiveCurrent)
    Assert-Folio ($thinArchiveCurrent -ne $thinCurrent) 'Thin archive reinstall did not publish a new release.'
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $thinArchiveRelease 'node_modules'))) 'Thin archive install created node_modules.'
    Assert-Folio (-not (Test-Path -LiteralPath (Join-Path $thinArchiveRelease 'server'))) 'Thin archive install copied server/.'
    Assert-Folio (Test-Path -LiteralPath (Join-Path $thinArchiveRelease 'cli\folio.mjs') -PathType Leaf) 'Thin archive install is missing cli/folio.mjs.'
    Assert-Folio (Test-Path -LiteralPath (Join-Path $thinArchiveRelease 'cli\windows-launch.mjs') -PathType Leaf) 'Thin archive install is missing cli/windows-launch.mjs.'

    $missingThinDir = Join-Path $root 'thin-missing'
    [void][IO.Directory]::CreateDirectory((Join-Path $missingThinDir 'cli'))
    Copy-Item -LiteralPath (Join-Path $sourceDir 'package.json') -Destination (Join-Path $missingThinDir 'package.json')
    Copy-Item -LiteralPath (Join-Path $sourceDir 'cli\windows-launch.mjs') -Destination (Join-Path $missingThinDir 'cli\windows-launch.mjs')
    Remove-Item Env:FOLIO_ARCHIVE_URL -ErrorAction SilentlyContinue
    $env:FOLIO_SOURCE_DIR = $missingThinDir
    $missingThinErr = $null
    try { Invoke-FolioInstall | Out-Null } catch { $missingThinErr = $_.Exception.Message }
    Assert-Folio ($missingThinErr -and $missingThinErr.Contains('folio-thin.mjs')) 'Missing folio-thin.mjs did not fail cleanly.'
    Assert-Folio ([IO.File]::ReadAllText((Join-Path $thinInstall 'current')).Trim() -ceq $thinArchiveCurrent) 'Failed thin upgrade changed current pointer.'

    Write-Output 'PASS: FOLIO_CLI_ONLY=1 thin install verified (dir + archive, no node_modules, commands work, start fails cleanly, missing artifact rejected).'
  } finally {
    $env:FOLIO_INSTALL_DIR = $savedInstall
    $env:FOLIO_BIN_DIR = $savedBin
    if ($null -ne $savedArchive) { $env:FOLIO_ARCHIVE_URL = $savedArchive } else { Remove-Item Env:FOLIO_ARCHIVE_URL -ErrorAction SilentlyContinue }
    if ($null -ne $savedSource) { $env:FOLIO_SOURCE_DIR = $savedSource } else { Remove-Item Env:FOLIO_SOURCE_DIR -ErrorAction SilentlyContinue }
    if ($null -ne $savedSkipPaseo) { $env:FOLIO_SKIP_PASEO_SETUP = $savedSkipPaseo } else { Remove-Item Env:FOLIO_SKIP_PASEO_SETUP -ErrorAction SilentlyContinue }
    if ($null -ne $savedInstallPaseo) { $env:FOLIO_INSTALL_PASEO = $savedInstallPaseo } else { Remove-Item Env:FOLIO_INSTALL_PASEO -ErrorAction SilentlyContinue }
    Remove-Item Env:FOLIO_CLI_ONLY -ErrorAction SilentlyContinue
  }
  if ($VerifyBinCollision) {
    $sharedBin = Join-Path $root 'shared-bin'
    $roots = @((Join-Path $root 'competing-a'), (Join-Path $root 'competing-b'))
    $competitors = @()
    foreach ($candidate in $roots) {
      $competitors += Start-Job -ArgumentList $fixtureOrigin, $candidate, $sharedBin -ScriptBlock {
        param($fixtureOrigin, $installDir, $bin)
        $ErrorActionPreference = 'Stop'
        $env:FOLIO_SKIP_USER_PATH = '1'
        $env:FOLIO_SKIP_PASEO_SETUP = '1'
        $env:FOLIO_INSTALL_DIR = $installDir
        $env:FOLIO_BIN_DIR = $bin
        irm "$fixtureOrigin/install.ps1" | iex
      }
    }
    $jobs += $competitors
    $null = Wait-Job -Job $competitors -Timeout 600
    Assert-Folio (@($competitors | Where-Object State -eq 'Completed').Count -eq 1 -and
      @($competitors | Where-Object State -eq 'Failed').Count -eq 1) 'Two install roots sharing commands did not produce exactly one success and one refusal.'
    $published = @($roots | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'current') })
    Assert-Folio ($published.Count -eq 1) 'The losing install published a release pointer.'
    & (Join-Path $sharedBin 'folio.cmd') --version
    Assert-Folio ($LASTEXITCODE -eq 0) 'The winning shared command did not resolve its release.'
    Write-Output 'PASS: concurrent installs sharing one command directory published exactly one usable release.'
  }
  if ($VerifyUserPath) {
    $bins = @($env:FOLIO_BIN_DIR)
    $pathJobs = @()
    foreach ($suffix in @('parallel-a', 'parallel-b')) {
      $otherBin = Join-Path $root "$suffix-bin"
      $bins += $otherBin
      $pathJobs += Start-Job -ArgumentList $fixtureOrigin, (Join-Path $root $suffix), $otherBin -ScriptBlock {
        param($fixtureOrigin, $installDir, $bin)
        $ErrorActionPreference = 'Stop'
        $env:FOLIO_SKIP_PASEO_SETUP = '1'
        $env:FOLIO_INSTALL_DIR = $installDir
        $env:FOLIO_BIN_DIR = $bin
        irm "$fixtureOrigin/install.ps1" | iex
      }
    }
    $jobs += $pathJobs
    $null = Wait-Job -Job $pathJobs -Timeout 600
    foreach ($job in $pathJobs) { Assert-Folio ($job.State -eq 'Completed') 'Parallel install failed.' }
    $pathAfter = [Environment]::GetEnvironmentVariable('Path', 'User')
    Assert-Folio (-not $pathBefore -or $pathAfter.StartsWith($pathBefore, [StringComparison]::Ordinal)) 'Previous user PATH entries changed.'
    foreach ($bin in $bins) {
      Assert-Folio (@(($pathAfter -split ';') -ieq $bin).Count -eq 1) 'Installer lost or duplicated a bin entry.'
    }
    Assert-Folio ($machinePathBefore -ceq [Environment]::GetEnvironmentVariable('Path', 'Machine')) 'Machine PATH changed.'
    Write-Output 'PASS: both parallel install entries preserved, reinstall deduplicated, machine PATH unchanged.'
  }
} finally {
  foreach ($job in $jobs) { Remove-Job -Job $job -Force }
  if ($VerifyUserPath) { [Environment]::SetEnvironmentVariable('Path', $pathBefore, 'User') }
  if ($occupied) { $occupied.Stop() }
  if (Test-Path -LiteralPath (Join-Path $env:FOLIO_BIN_DIR 'folio.cmd')) { & (Join-Path $env:FOLIO_BIN_DIR 'folio.cmd') stop | Out-Null }
  if ($paseoStarted -and (Test-Path -LiteralPath $paseoPidFile)) {
    if (-not $cli) {
      $manifest = Join-Path $cliPackage 'package.json'
      if (Test-Path -LiteralPath $manifest) {
        $cli = Join-Path $cliPackage ([IO.File]::ReadAllText($manifest) | ConvertFrom-Json).bin.paseo
      }
    }
    if ($cli) { Invoke-PaseoLifecycle stop | Out-Null }
  }
  if ($fixture -and -not $fixture.HasExited) { $fixture.Kill(); [void]$fixture.WaitForExit(5000) }
  Pop-Location
  & $node -e 'require(''node:fs'').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 3 })' -- $root
  Assert-Folio ($LASTEXITCODE -eq 0) 'Could not remove the disposable fixture.'
}
