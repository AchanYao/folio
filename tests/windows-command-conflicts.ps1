# Run with pwsh -NoProfile -File tests/windows-command-conflicts.ps1 on any OS.
# Exercise the exact installer functions without touching registry/PATH or running the installer.
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'scripts/install.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($name in @('Get-FolioFullPath', 'Get-FolioPathExtensions', 'Get-FolioCommandExtensions', 'Get-FolioLauncherDigest', 'Assert-FolioCommandDirectory', 'Find-FolioLegacyWrapper', 'Find-FolioPathCandidate', 'Find-FolioPathConflict')) {
  $definition = $ast.Find({ param($item) $item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $name }, $true)
  if (-not $definition) { throw "Installer function not found: $name" }
  . ([scriptblock]::Create($definition.Extent.Text))
}

# The extracted functions run outside the installer scope, which supplies the
# recognized launcher digests. Use the same frozen fixture values.
$launcherDigests = @{ v1 = 'fb6e56fde7f9a4c4ed99294ae73de254c02e424d31b268fe2acaf45f3debee5e'
  v2 = '0d8bc8e9909d0762d8dfcb549e12891930ce0715dd03e89c1ccb4ff4757d2836' }

function Get-Sha256([string]$text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '') }
  finally { $sha.Dispose() }
}

function New-LauncherText([string]$version, [string]$template, [string]$binding) {
  return '// Folio-managed Windows launcher ' + $version + ': ' + $binding + "`r`n" + $template.Replace('__FOLIO_INSTALL_DIR_BASE64__', $binding)
}

function New-WrapperBody([string]$name) {
  return @('@rem Folio-managed Windows command v1', '@echo off', 'setlocal DisableDelayedExpansion',
    ('node.exe "%~dp0folio-launch.mjs" ' + $name + ' %*'), 'exit /b %errorlevel%', '') -join "`r`n"
}

function Assert-Conflict([string]$what, [scriptblock]$action) {
  $failure = $null
  try { & $action } catch { $failure = $_.Exception.Message }
  if (-not $failure) { throw "$what was accepted." }
  if (-not $failure.Contains('FOLIO_BIN_DIR')) { throw "$what conflict did not mention FOLIO_BIN_DIR: $failure" }
  return $failure
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('Folio commands #' + [guid]::NewGuid().ToString('N'))
$bin = Join-Path $root 'our bin'
$other = Join-Path $root 'other bin'
$earlier = Join-Path $root 'earlier bin'
foreach ($dir in @($bin, $other, $earlier)) { [void][IO.Directory]::CreateDirectory($dir) }
Push-Location -LiteralPath $root
try {
  $launcher = Join-Path $bin 'folio-launch.mjs'
  $legacyWrapper = Join-Path $bin 'folioctl.cmd'
  $binding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Join-Path $root 'install')))
  $wrappers = @{ 'folio.cmd' = (New-WrapperBody 'folio') }
  $legacyBody = New-WrapperBody 'folioctl'
  $pathExt = '.CUSTOM;.EXE;.CMD;.BAT;.COM'
  $extensions = @(Get-FolioCommandExtensions $pathExt)

  # Launcher v2 only accepts the unified `folio` command. Reconstruct the frozen
  # v1 source by restoring the single retired command check and verify it is the
  # exact historical body the installer still recognizes during an upgrade.
  $v2Source = [IO.File]::ReadAllText((Join-Path $source 'cli/windows-launch.mjs'))
  $v2Check = 'if (command !== "folio") throw new Error();'
  $v1Check = 'if (command !== "folio" && command !== "folioctl") throw new Error();'
  if ($v2Source.Contains($v1Check)) { throw 'cli/windows-launch.mjs still accepts folioctl.' }
  if (-not $v2Source.Contains($v2Check)) { throw "cli/windows-launch.mjs is missing the single folio-only command check: $v2Check" }
  $v1Source = $v2Source.Replace($v2Check, $v1Check)
  if ((Get-Sha256 ($v2Source.Replace("`r`n", "`n"))) -ne $launcherDigests['v2']) {
    throw 'cli/windows-launch.mjs does not match the frozen v2 launcher digest.'
  }
  if ((Get-Sha256 ($v1Source.Replace("`r`n", "`n"))) -ne $launcherDigests['v1']) {
    throw 'The reconstructed v1 launcher does not match the historical baseline.'
  }
  $v1Text = New-LauncherText 'v1' $v1Source $binding
  $v2Text = New-LauncherText 'v2' $v2Source $binding

  if ($null -ne (Assert-FolioCommandDirectory $bin $wrappers $binding $extensions)) { throw 'An empty command directory reported a launcher version.' }

  # Only folio commands belong to the installation. A third-party folioctl of
  # any type is left alone and never blocks a fresh install.
  [IO.File]::WriteAllText($legacyWrapper, 'not ours')
  [IO.File]::WriteAllText((Join-Path $bin 'folioctl.exe'), 'not ours')
  [IO.File]::WriteAllText((Join-Path $bin 'folioctl.bat'), 'not ours')
  [IO.File]::WriteAllText((Join-Path $bin 'folioctl.ps1'), 'not ours')
  [IO.File]::WriteAllText((Join-Path $bin 'folioctl'), 'not ours')
  [void][IO.Directory]::CreateDirectory((Join-Path $bin 'folioctl.custom'))
  if ($null -ne (Assert-FolioCommandDirectory $bin $wrappers $binding $extensions)) { throw 'A third-party folioctl reported a launcher version.' }
  if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'A changed third-party wrapper looked managed.' }
  foreach ($name in @('folioctl.cmd', 'folioctl.exe', 'folioctl.bat', 'folioctl.ps1', 'folioctl')) { [IO.File]::Delete((Join-Path $bin $name)) }
  [IO.Directory]::Delete((Join-Path $bin 'folioctl.custom'))
  if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'A missing legacy wrapper was reported.' }

  [IO.File]::WriteAllText($launcher, $v1Text)
  $v1Hash = (Get-FileHash -LiteralPath $launcher).Hash
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v1') { throw 'The exact v1 launcher was not reported as v1.' }
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne $v1Hash) { throw 'The v1 launcher was modified by a successful check.' }
  [IO.File]::WriteAllText((Join-Path $bin 'folio.cmd'), $wrappers['folio.cmd'])
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v1') { throw 'The v1 launcher with its exact wrapper was not reported as v1.' }
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v1') { throw 'The v1 launcher with the historical folioctl wrapper was not reported as v1.' }
  [IO.File]::Delete($legacyWrapper)

  # UTF-8 BOM is Node-compatible and stays accepted; UTF-16 is not.
  [IO.File]::WriteAllText($launcher, $v1Text, [Text.UTF8Encoding]::new($true))
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v1') { throw 'A UTF-8 BOM v1 launcher was rejected.' }
  [IO.File]::WriteAllText($launcher, $v1Text, [Text.Encoding]::Unicode)
  $encodingHash = (Get-FileHash -LiteralPath $launcher).Hash
  $failure = Assert-Conflict 'A UTF-16LE v1 launcher' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions }
  if (-not $failure.Contains($launcher)) { throw 'The UTF-16LE launcher conflict did not name the launcher.' }
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne $encodingHash) { throw 'The rejected UTF-16LE launcher was modified.' }
  [IO.File]::WriteAllText($launcher, $v1Text + "`n")
  Assert-Conflict 'A v1 launcher with changed bytes' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::WriteAllText($launcher, ('// Folio-managed Windows launcher v1: ' + $binding + "`r`n" + 'throw new Error();'))
  Assert-Conflict 'A launcher carrying only the v1 marker' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null

  [IO.File]::WriteAllText($launcher, $v2Text)
  $v2Hash = (Get-FileHash -LiteralPath $launcher).Hash
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v2') { throw 'The exact v2 launcher was not reported as v2.' }
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne $v2Hash) { throw 'The v2 launcher was modified by a successful check.' }
  [IO.File]::Delete((Join-Path $bin 'folio.cmd'))
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v2') { throw 'The v2 launcher without a wrapper was not reported as v2.' }
  [IO.File]::WriteAllText((Join-Path $bin 'folio.cmd'), $wrappers['folio.cmd'])
  [IO.File]::WriteAllText($launcher, $v2Text, [Text.UTF8Encoding]::new($true))
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v2') { throw 'A UTF-8 BOM v2 launcher was rejected.' }
  [IO.File]::WriteAllText($launcher, $v2Text, [Text.Encoding]::Unicode)
  Assert-Conflict 'A UTF-16LE v2 launcher' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::WriteAllText($launcher, $v2Text + '// changed')
  Assert-Conflict 'A v2 launcher with changed bytes' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::WriteAllText($launcher, (New-LauncherText 'v2' $v1Source $binding))
  Assert-Conflict 'A v2 marker around the v1 body' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::WriteAllText($launcher, (New-LauncherText 'v1' $v2Source $binding))
  Assert-Conflict 'A v1 marker around the v2 body' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  $otherBinding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Join-Path $root 'someone else')))
  [IO.File]::WriteAllText($launcher, (New-LauncherText 'v2' $v2Source $otherBinding))
  Assert-Conflict 'A v2 launcher bound to another install directory' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::WriteAllText($launcher, $v2Source)
  Assert-Conflict 'A launcher without the managed marker' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::Delete($launcher)
  [void][IO.Directory]::CreateDirectory($launcher)
  Assert-Conflict 'A directory at the launcher path' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.Directory]::Delete($launcher)
  [IO.File]::WriteAllText($launcher, $v2Text)

  # Every folio executable name is owned; a missing launcher proves ownership.
  $folioWrapper = Join-Path $bin 'folio.cmd'
  $savedWrapper = [IO.File]::ReadAllBytes($folioWrapper)
  [IO.File]::Delete($folioWrapper)
  [IO.File]::WriteAllText($folioWrapper, $wrappers['folio.cmd'])
  Assert-Conflict 'An exact folio wrapper without a launcher' {
    [IO.File]::Delete($launcher)
    try { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions }
    finally { [IO.File]::WriteAllText($launcher, $v2Text) }
  } | Out-Null
  $launcherHash = (Get-FileHash -LiteralPath $launcher).Hash
  foreach ($name in @('folio', 'folio.exe', 'folio.bat', 'folio.ps1', 'folio.com', 'folio.custom')) {
    $target = Join-Path $bin $name
    [IO.File]::WriteAllText($target, 'not ours')
    $failure = Assert-Conflict "The folio name $name" { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions }
    if (-not $failure.Contains($target)) { throw "The conflict for $name did not name the file." }
    if ([IO.File]::ReadAllText($target) -cne 'not ours') { throw "The conflicting $name file was modified." }
    [IO.File]::Delete($target)
  }
  [IO.File]::Delete($folioWrapper)
  [IO.File]::WriteAllText($folioWrapper, 'not ours')
  Assert-Conflict 'A third-party folio.cmd' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.File]::Delete($folioWrapper)
  [void][IO.Directory]::CreateDirectory($folioWrapper)
  Assert-Conflict 'A directory at the folio.cmd path' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
  [IO.Directory]::Delete($folioWrapper)
  [IO.File]::WriteAllBytes($folioWrapper, $savedWrapper)
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne $launcherHash) { throw 'A rejected folio name modified the launcher.' }

  # Reparse points are never managed, and a directory at the legacy wrapper path
  # is ignored because the standalone command is retired.
  $linkTarget = Join-Path $other 'launcher-target.mjs'
  [IO.File]::WriteAllText($linkTarget, $v2Text)
  [IO.File]::Delete($launcher)
  try { [void][IO.File]::CreateSymbolicLink($launcher, $linkTarget); $linked = $true } catch { $linked = $false }
  if ($linked) {
    $failure = Assert-Conflict 'A symlinked launcher' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions }
    if (-not $failure.Contains($launcher)) { throw 'The symlinked launcher conflict did not name the launcher.' }
    [IO.File]::Delete($launcher)
  }
  [IO.File]::WriteAllText($launcher, $v2Text)
  [IO.File]::Delete($folioWrapper)
  $folioTarget = Join-Path $other 'folio-target.cmd'
  [IO.File]::WriteAllText($folioTarget, $wrappers['folio.cmd'])
  try { [void][IO.File]::CreateSymbolicLink($folioWrapper, $folioTarget); $folioLinked = $true } catch { $folioLinked = $false }
  if ($folioLinked) {
    Assert-Conflict 'A symlinked folio.cmd' { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } | Out-Null
    [IO.File]::Delete($folioWrapper)
  }
  [IO.File]::WriteAllBytes($folioWrapper, $savedWrapper)

  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  if (-not (Find-FolioLegacyWrapper $bin $legacyBody)) { throw 'The exact legacy wrapper was not recognized.' }
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody.Replace("`r`n", "`n"))
  if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'An LF-only legacy wrapper was recognized as the exact raw wrapper.' }
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  if (Find-FolioLegacyWrapper $bin ($legacyBody + "`r`n")) { throw 'A legacy wrapper with an extra newline was recognized.' }
  if (Find-FolioLegacyWrapper $bin $wrappers['folio.cmd']) { throw 'A wrapper for the unified command was recognized as legacy.' }
  [IO.File]::Delete($legacyWrapper)
  foreach ($name in @('folioctl.bat', 'folioctl.exe', 'folioctl.ps1', 'folioctl')) {
    $target = Join-Path $bin $name
    [IO.File]::WriteAllText($target, $legacyBody)
    if (Find-FolioLegacyWrapper $bin $legacyBody) { throw "The legacy wrapper was recognized at $name." }
    [IO.File]::Delete($target)
  }
  [void][IO.Directory]::CreateDirectory($legacyWrapper)
  if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'A directory at the legacy wrapper path was recognized.' }
  [IO.Directory]::Delete($legacyWrapper)
  try { [void][IO.File]::CreateSymbolicLink($legacyWrapper, $linkTarget); $legacyLinked = $true } catch { $legacyLinked = $false }
  if ($legacyLinked) {
    if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'A symlinked legacy wrapper was recognized.' }
    [IO.File]::Delete($legacyWrapper)
  }

  # A managed v2 launcher owns only the folio command. The retired name stays
  # third-party even when its bytes match the historical wrapper exactly.
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v2') { throw 'A managed v2 launcher with a third-party folioctl was not reported as v2.' }
  [IO.File]::WriteAllText($legacyWrapper, 'changed bytes')
  if (Find-FolioLegacyWrapper $bin $legacyBody) { throw 'Changed third-party bytes were recognized next to a managed launcher.' }
  [IO.File]::Delete($legacyWrapper)

  # Matching bytes alone do not prove ownership: without a managed launcher the
  # installer must not remove the third-party file (the guard is the v1 result).
  [IO.File]::Delete($launcher)
  [IO.File]::Delete($folioWrapper)
  [IO.File]::WriteAllText($legacyWrapper, $legacyBody)
  if (-not (Find-FolioLegacyWrapper $bin $legacyBody)) { throw 'The exact wrapper without a launcher was not recognized by the exact body check.' }
  if ($null -ne (Assert-FolioCommandDirectory $bin $wrappers $binding $extensions)) { throw 'A folioctl-only directory reported a launcher version.' }
  [IO.File]::Delete($legacyWrapper)
  [IO.File]::WriteAllText($launcher, $v2Text)
  [IO.File]::WriteAllBytes($folioWrapper, $savedWrapper)
  if ((Assert-FolioCommandDirectory $bin $wrappers $binding $extensions) -cne 'v2') { throw 'The v2 launcher was not restored.' }

  $ownOnly = Find-FolioPathConflict $bin "`"$bin`";missing" $pathExt
  if ($ownOnly) { throw 'Own bin was reported as an external conflict.' }
  $nonCommand = Join-Path $other 'folio.txt'
  [IO.File]::WriteAllText($nonCommand, 'not a command')
  if (Find-FolioPathConflict $bin "$bin;$other" $pathExt) { throw 'Unexpected command extension was considered executable.' }
  $first = Join-Path $earlier 'folio.CUSTOM'
  $fallback = Join-Path $other 'folio.ps1'
  [IO.File]::WriteAllText($first, 'not ours')
  [IO.File]::WriteAllText($fallback, 'throw "must not execute"')
  $found = Find-FolioPathConflict $bin "`"earlier bin`";$other;$bin" $pathExt
  if ($found.PowerShell.First -cne $first -or $found.Cmd.First -cne $first -or
      $found.PowerShell.Other -cne $first -or $found.Cmd.Other -cne $first) { throw 'Did not find relative, quoted PATHEXT candidate in PATH order.' }
  $found = Find-FolioPathConflict $bin "$bin;$other;$earlier" $pathExt
  $ownCommand = Join-Path $bin 'folio.cmd'
  if ($found.PowerShell.Other -cne $fallback -or $found.Cmd.Other -cne $first -or
      $found.PowerShell.First -ine $ownCommand -or $found.Cmd.First -ine $ownCommand) { throw 'Did not distinguish the managed command from later shell-specific candidates.' }
  $cmdCandidate = Join-Path $earlier 'folio.cmd'
  [IO.File]::WriteAllText($cmdCandidate, '@echo off')
  $found = Find-FolioPathConflict $bin "$other;$earlier;$bin" '.COM;.EXE;.BAT;.CMD'
  if ($found.PowerShell.First -ine $fallback -or $found.Cmd.First -ine $cmdCandidate -or
      $found.PowerShell.Other -ine $fallback -or $found.Cmd.Other -ine $cmdCandidate) { throw 'Split PATH did not report both the PowerShell and cmd candidates.' }

  $literalDir = Join-Path $root '%FOLIO_TEST_PATH_REF%'
  $expandedDir = Join-Path $root 'expanded decoy'
  $literalScript = Join-Path $literalDir 'folio.ps1'
  $expandedScript = Join-Path $expandedDir 'folio.ps1'
  foreach ($dir in @($literalDir, $expandedDir)) { [void][IO.Directory]::CreateDirectory($dir) }
  [IO.File]::WriteAllText($literalScript, 'throw "must not execute"')
  [IO.File]::WriteAllText($expandedScript, 'throw "must not execute"')
  $savedPathRef = $env:FOLIO_TEST_PATH_REF
  try {
    $env:FOLIO_TEST_PATH_REF = 'expanded decoy'
    $effectivePath = "$literalDir;$earlier;$bin"
    $found = Find-FolioPathConflict $bin $effectivePath '.COM;.EXE;.BAT;.CMD'
    if ($found.PowerShell.First -ine $literalScript -or $found.PowerShell.Other -ine $literalScript -or
        $found.Cmd.First -ine $cmdCandidate -or $found.Cmd.Other -ine $cmdCandidate) { throw 'Process PATH did not preserve the literal directory and independent shell candidates.' }
    [IO.File]::Delete($literalScript)
    $found = Find-FolioPathConflict $bin $effectivePath '.COM;.EXE;.BAT;.CMD'
    if ($found.PowerShell.First -ine $cmdCandidate -or $found.PowerShell.Other -ine $cmdCandidate) { throw 'Process PATH incorrectly reported an expanded decoy.' }
  } finally {
    $env:FOLIO_TEST_PATH_REF = $savedPathRef
  }
  Write-Output 'PASS: launcher v1/v2 ownership, retired folioctl wrapper, folio-only conflicts, and literal, ordered PowerShell/cmd PATH lookup.'
} finally {
  Pop-Location
  Remove-Item -LiteralPath $root -Recurse -Force
}