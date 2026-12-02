# Run with pwsh -NoProfile -File tests/windows-command-conflicts.ps1 on any OS.
# Exercise the exact installer functions without touching registry/PATH or running the installer.
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'scripts/install.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($name in @('Get-FolioFullPath', 'Get-FolioPathExtensions', 'Get-FolioCommandExtensions', 'Assert-FolioCommandDirectory', 'Find-FolioPathCandidate', 'Find-FolioPathConflict')) {
  $definition = $ast.Find({ param($item) $item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq $name }, $true)
  if (-not $definition) { throw "Installer function not found: $name" }
  . ([scriptblock]::Create($definition.Extent.Text))
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('Folio commands #' + [guid]::NewGuid().ToString('N'))
$bin = Join-Path $root 'our bin'
$other = Join-Path $root 'other bin'
$earlier = Join-Path $root 'earlier bin'
foreach ($dir in @($bin, $other, $earlier)) { [void][IO.Directory]::CreateDirectory($dir) }
Push-Location -LiteralPath $root
try {
  $launcher = Join-Path $bin 'folio-launch.mjs'
  $binding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Join-Path $root 'install')))
  $launcherMarker = '// Folio-managed Windows launcher v1: ' + $binding
  $wrappers = @{ 'folio.cmd' = "@rem Folio fixture`r`n"; 'folioctl.cmd' = "@rem Folio compatibility fixture`r`n" }
  $pathExt = '.CUSTOM;.EXE;.CMD;.BAT;.COM'
  $extensions = @(Get-FolioCommandExtensions $pathExt)
  $managed = [IO.File]::ReadAllText((Join-Path $source 'cli/windows-launch.mjs')).Replace('__FOLIO_INSTALL_DIR_BASE64__', $binding)
  $launcherText = $launcherMarker + "`r`n" + $managed
  [IO.File]::WriteAllText($launcher, $launcherText)
  [IO.File]::WriteAllText((Join-Path $bin 'folio.cmd'), $wrappers['folio.cmd'])
  Assert-FolioCommandDirectory $bin $wrappers $binding $extensions
  $validLauncher = [IO.File]::ReadAllBytes($launcher)
  [IO.File]::WriteAllText($launcher, $launcherText, [Text.UTF8Encoding]::new($true))
  Assert-FolioCommandDirectory $bin $wrappers $binding $extensions
  [IO.File]::WriteAllText($launcher, $launcherText, [Text.Encoding]::Unicode)
  $invalidLauncherHash = (Get-FileHash -LiteralPath $launcher).Hash
  $failure = $null
  try { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } catch { $failure = $_.Exception.Message }
  if (-not $failure -or -not $failure.Contains($launcher) -or -not $failure.Contains('FOLIO_BIN_DIR')) { throw 'UTF-16LE launcher with a valid v1 body was not rejected.' }
  if ((Get-FileHash -LiteralPath $launcher).Hash -ne $invalidLauncherHash) { throw 'The UTF-16LE launcher was modified.' }
  [IO.File]::WriteAllBytes($launcher, $validLauncher)
  foreach ($name in @('folio', 'folio.exe', 'folio.bat', 'folio.ps1', 'folio.com', 'folioctl.custom', 'folio.cmd', 'folio-launch.mjs')) {
    $target = Join-Path $bin $name
    $original = if ([IO.File]::Exists($target)) { [IO.File]::ReadAllBytes($target) } else { $null }
    $unexpected = if ($name -eq 'folio-launch.mjs') { $launcherMarker + "`n" + 'throw new Error();' } else { 'not ours' }
    [IO.File]::WriteAllText($target, $unexpected)
    $failure = $null
    try { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions } catch { $failure = $_.Exception.Message }
    if (-not $failure -or -not $failure.Contains($target) -or -not $failure.Contains('FOLIO_BIN_DIR')) { throw "Conflict not reported: $name ($failure)" }
    if ([IO.File]::ReadAllText($target) -cne $unexpected) { throw "Conflict was modified: $name" }
    if ($null -ne $original) { [IO.File]::WriteAllBytes($target, $original) } else { [IO.File]::Delete($target) }
  }
  $dirConflict = Join-Path $bin 'folioctl.cmd'
  [void][IO.Directory]::CreateDirectory($dirConflict)
  try { Assert-FolioCommandDirectory $bin $wrappers $binding $extensions; throw 'Unexpected success' }
  catch { if (-not $_.Exception.Message.Contains($dirConflict)) { throw } }
  [IO.Directory]::Delete($dirConflict)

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
  Write-Output 'PASS: installer ownership, launcher byte encoding, and literal, ordered PowerShell/cmd PATH lookup.'
} finally {
  Pop-Location
  Remove-Item -LiteralPath $root -Recurse -Force
}
