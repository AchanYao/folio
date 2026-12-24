# Run directly or with irm ... | iex, including in Windows PowerShell 5.1.
& {
  $ErrorActionPreference = 'Stop'
  & {
    if ($env:OS -ne 'Windows_NT' -or $PSVersionTable.PSVersion -lt [version]'5.1' -or
        [int](Get-ItemPropertyValue 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' CurrentBuildNumber) -lt 17763) {
      throw 'Use native Windows 10 1809 or later and PowerShell 5.1 or later.'
    }
    if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) { $PSNativeCommandUseErrorActionPreference = $false }
    $cliOnly = $env:FOLIO_CLI_ONLY -ceq '1'
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $npm = $null
    if (-not $cliOnly) {
      $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
    & $node -e 'const [major, minor] = process.versions.node.split(''.'').map(Number); process.exit((process.arch === ''x64'' || process.arch === ''arm64'') && process.platform === ''win32'' && (major === 24 || major >= 26 || (major === 22 && minor >= 14)) ? 0 : 1)'
    if ($LASTEXITCODE -ne 0) {
      if ($cliOnly) { throw 'Use Windows x64/arm64 Node.js 22.14+ on 22.x, 24.x (recommended), or 26+.' }
      throw 'Use Windows x64/arm64 Node.js 22.14+ on 22.x, 24.x (recommended), or 26+, with npm.'
    }

    function Get-FolioFullPath([string]$value) {
      return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value)
    }

    function Get-FolioPathExtensions([string]$pathExt) {
      $pathExt -split ';' | Where-Object { $_ -match '^\.[^\\/:*?"<>|;\s]+$' }
    }

    function Get-FolioCommandExtensions([string]$pathExt) {
      # Ownership checks are conservative even if the user customizes PATHEXT.
      @(Get-FolioPathExtensions $pathExt) + @('.com', '.exe', '.bat', '.cmd', '.ps1', '') | Select-Object -Unique
    }

    function Get-FolioLauncherDigest([string]$text) {
      $sha = [Security.Cryptography.SHA256]::Create()
      try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '') }
      finally { $sha.Dispose() }
    }

    function Assert-FolioCommandDirectory([string]$bin, [hashtable]$wrappers, [string]$binding, [string[]]$extensions) {
      $launcherName = 'folio-launch.mjs'
      $launcherPath = Join-Path $bin $launcherName
      $expected = @{}
      foreach ($extension in $extensions) { $expected['folio' + $extension] = $true }
      $entries = @{}
      $version = $null
      foreach ($item in (Get-ChildItem -LiteralPath $bin -Force)) { $entries[$item.Name] = $item }
      foreach ($name in $entries.Keys) {
        if ($name -ne $launcherName -and -not $expected.ContainsKey($name)) { continue }
        $item = $entries[$name]
        $conflict = "$($item.FullName) already exists and is not managed by this installation. Choose a different FOLIO_BIN_DIR."
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw $conflict }
        if ($wrappers.ContainsKey($name)) {
          if (-not $entries.ContainsKey($launcherName)) { throw $conflict }
          if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($item.FullName)) -cne
              [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($wrappers[$name]))) { throw $conflict }
        } elseif ($name -eq $launcherName) {
          # Verify the full bound body, not a marker. Decode as Node's UTF-8,
          # not ReadAllText's BOM-detected UTF-16/UTF-32.
          $utf8 = [Text.UTF8Encoding]::new($false, $true)
          try { $text = $utf8.GetString([IO.File]::ReadAllBytes($launcherPath)) }
          catch { throw $conflict }
          if ($text.StartsWith([string][char]0xFEFF, [StringComparison]::Ordinal)) { $text = $text.Substring(1) }
          $text = $text.Replace("`r`n", "`n")
          $boundLine = 'const installDir = Buffer.from("' + $binding + '", "base64").toString("utf8");'
          if (-not $text.Contains($boundLine)) { throw $conflict }
          foreach ($candidate in @('v1', 'v2')) {
            $prefix = "// Folio-managed Windows launcher ${candidate}: $binding`n"
            if (-not $text.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
            $template = $text.Substring($prefix.Length).Replace($boundLine, $boundLine.Replace($binding, '__FOLIO_INSTALL_DIR_BASE64__'))
            if ((Get-FolioLauncherDigest $template) -eq $launcherDigests[$candidate]) { $version = $candidate }
            break
          }
          if (-not $version) { throw $conflict }
        } else { throw $conflict }
      }
      return $version
    }

    function Find-FolioLegacyWrapper([string]$bin, [string]$legacyBody) {
      $item = Get-Item -LiteralPath (Join-Path $bin 'folioctl.cmd') -Force -ErrorAction SilentlyContinue
      if (-not $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
      $expected = [Text.Encoding]::ASCII.GetBytes($legacyBody)
      if ($item.Length -ne $expected.Length) { return $false }
      try {
        return [Convert]::ToBase64String([IO.File]::ReadAllBytes($item.FullName)) -ceq [Convert]::ToBase64String($expected)
      } catch { return $false }
    }

    function Find-FolioPathCandidate([string]$bin, [string]$searchPath, [string[]]$extensions) {
      $first = $null
      foreach ($entry in ($searchPath -split ';')) {
        # A shell's effective PATH can contain literal percent signs.
        $entry = $entry.Trim().Trim('"')
        if (-not $entry) { continue }
        try { $dir = Get-FolioFullPath $entry } catch { continue }
        $managedDir = $dir.TrimEnd('\', '/') -eq $bin.TrimEnd('\', '/')
        foreach ($extension in $extensions) {
          $candidate = [IO.Path]::Combine($dir, ('folio' + $extension))
          if (-not [IO.File]::Exists($candidate)) { continue }
          if (-not $first) { $first = $candidate }
          if (-not $managedDir) { return @{ First = $first; Other = $candidate } }
          break
        }
      }
    }

    function Resolve-FolioArchiveUrl {
      if ($env:FOLIO_ARCHIVE_URL) { return $env:FOLIO_ARCHIVE_URL }
      $repo = if ($env:FOLIO_REPO) { $env:FOLIO_REPO } else { 'AchanYao/folio' }
      $githubBase = if ($env:FOLIO_GITHUB_BASE_URL) { $env:FOLIO_GITHUB_BASE_URL.TrimEnd('/') } else { 'https://github.com' }
      $versionPattern = '^v?[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$'
      if ($env:FOLIO_VERSION) {
        if ($env:FOLIO_VERSION -cnotmatch $versionPattern) {
          throw "Invalid FOLIO_VERSION: $($env:FOLIO_VERSION). Use a semantic version such as 0.1.0 or v0.1.0."
        }
        $tag = if ($env:FOLIO_VERSION.StartsWith('v', [StringComparison]::Ordinal)) { $env:FOLIO_VERSION } else { 'v' + $env:FOLIO_VERSION }
        return "$githubBase/$repo/archive/refs/tags/$tag.tar.gz"
      }
      if ($env:FOLIO_REF) {
        return "$githubBase/$repo/archive/refs/heads/$($env:FOLIO_REF).tar.gz"
      }
      $latestUrl = if ($env:FOLIO_RELEASES_LATEST_URL) { $env:FOLIO_RELEASES_LATEST_URL } else { "$githubBase/$repo/releases/latest" }
      try {
        $currentUrl = $latestUrl
        for ($hop = 0; $hop -lt 5; $hop++) {
          $request = [Net.HttpWebRequest][Net.WebRequest]::Create($currentUrl)
          $request.Method = 'HEAD'
          $request.AllowAutoRedirect = $false
          $request.Timeout = 15000
          $response = $request.GetResponse()
          try {
            $status = [int]$response.StatusCode
            $location = $response.Headers['Location']
            if ($status -notin @(301, 302, 303, 307, 308) -or -not $location) { break }
            $resolved = [Uri]::new([Uri]$currentUrl, $location).AbsoluteUri
            if ($resolved -cmatch '/releases/tag/([^/?#]+)$') {
              $tag = $Matches[1]
              if ($tag -cmatch $versionPattern) {
                return "$githubBase/$repo/archive/refs/tags/$tag.tar.gz"
              }
            }
            $currentUrl = $resolved
          } finally { $response.Close() }
        }
      } catch {
        # No published release yet or latest lookup unavailable; fall back to main.
      }
      return "$githubBase/$repo/archive/refs/heads/main.tar.gz"
    }

    function Find-FolioPathConflict([string]$bin, [string]$searchPath, [string]$pathExt) {
      $cmdExtensions = @(Get-FolioPathExtensions $pathExt)
      if (-not $pathExt) { $cmdExtensions = @('.com', '.exe', '.bat', '.cmd') }
      # PowerShell adds .ps1 before PATHEXT. Do not let a PowerShell-only
      # candidate stop the independent cmd search further down PATH.
      $powershell = Find-FolioPathCandidate $bin $searchPath (@('.ps1') + $cmdExtensions)
      $cmd = Find-FolioPathCandidate $bin $searchPath $cmdExtensions
      $other = if (-not $powershell -and -not $cmd) {
        Find-FolioPathCandidate $bin $searchPath @(Get-FolioCommandExtensions $pathExt)
      }
      if ($powershell -or $cmd -or $other) { return @{ PowerShell = $powershell; Cmd = $cmd; Other = $other } }
    }

    $installDir = if ($env:FOLIO_INSTALL_DIR) { Get-FolioFullPath $env:FOLIO_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Folio' }
    $bin = if ($env:FOLIO_BIN_DIR) { Get-FolioFullPath $env:FOLIO_BIN_DIR } else { Join-Path $env:LOCALAPPDATA 'Folio\bin' }
    $releases = Join-Path $installDir 'releases'
    [void][IO.Directory]::CreateDirectory($releases)
    [void][IO.Directory]::CreateDirectory($bin)
    $installLock = [IO.File]::Open((Join-Path $installDir 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $releaseName = 'release.' + [guid]::NewGuid().ToString('N')
    $release = Join-Path $releases $releaseName
    $current = Join-Path $installDir 'current'
    $next = Join-Path $installDir ('.current.' + $releaseName)
    $currentBackup = $next + '.previous'
    $launcher = Join-Path $bin 'folio-launch.mjs'
    $nextLauncher = Join-Path $bin ('.launcher.' + $releaseName)
    $launcherBackup = $nextLauncher + '.previous'
    # SHA-256 of the known cli/windows-launch.mjs bodies (LF newlines).
    $launcherDigests = @{
      v1 = 'fb6e56fde7f9a4c4ed99294ae73de254c02e424d31b268fe2acaf45f3debee5e'
      v2 = '0d8bc8e9909d0762d8dfcb549e12891930ce0715dd03e89c1ccb4ff4757d2836'
    }
    $archive = $null
    $extractDir = $null
    $binLock = $null
    $created = @()
    $active = $false
    $launcherReplaced = $false
    $retired = $false
    try {
      # Different release roots may share FOLIO_BIN_DIR. Hold the command
      # directory lock across the ownership check and pointer publication.
      try { $binLock = [IO.File]::Open((Join-Path $bin '.folio-bin.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
      catch { throw 'Cannot lock the Folio command directory. Wait for any other installer, check permissions, or choose another FOLIO_BIN_DIR.' }
      $wrapperMarker = '@rem Folio-managed Windows command v1'
      $binding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($installDir))
      $launcherMarker = '// Folio-managed Windows launcher v2: ' + $binding
      $extensions = @(Get-FolioCommandExtensions $env:PATHEXT)
      $wrappers = @{ 'folio.cmd' = @($wrapperMarker, '@echo off', 'setlocal DisableDelayedExpansion', 'node.exe "%~dp0folio-launch.mjs" folio %*', 'exit /b %errorlevel%', '') -join "`r`n" }
      $legacyBody = $wrappers['folio.cmd'].Replace('folio %*', 'folioctl %*')
      $before = Assert-FolioCommandDirectory $bin $wrappers $binding $extensions
      # v2 never wrote folioctl.cmd. Do not claim a previously unowned
      # byte-identical wrapper on a later reinstall just because v2 is present.
      $ownsLegacy = $before -eq 'v1' -and (Find-FolioLegacyWrapper $bin $legacyBody)
      if ((Test-Path -LiteralPath $current) -and [IO.File]::ReadAllText($current).Trim() -cnotmatch '^release\.[0-9a-f]{32}$') {
        throw 'The install directory has an unmanaged current pointer. Choose a different FOLIO_INSTALL_DIR.'
      }

      [void][IO.Directory]::CreateDirectory($release)
      if ($env:FOLIO_SOURCE_DIR -and (Test-Path -LiteralPath $env:FOLIO_SOURCE_DIR -PathType Container)) {
        if ($cliOnly) {
          $pkgSrc = Join-Path $env:FOLIO_SOURCE_DIR 'package.json'
          $thinSrc = Join-Path $env:FOLIO_SOURCE_DIR 'cli\dist\folio-thin.mjs'
          $launchSrc = Join-Path $env:FOLIO_SOURCE_DIR 'cli\windows-launch.mjs'
          if (-not (Test-Path -LiteralPath $pkgSrc -PathType Leaf)) { throw 'Missing package.json in FOLIO_SOURCE_DIR.' }
          if (-not (Test-Path -LiteralPath $thinSrc -PathType Leaf)) { throw 'Missing cli/dist/folio-thin.mjs in FOLIO_SOURCE_DIR. Run npm run build:cli first, or install without FOLIO_CLI_ONLY=1.' }
          if (-not (Test-Path -LiteralPath $launchSrc -PathType Leaf)) { throw 'This source revision does not support the Windows installer.' }
          [void][IO.Directory]::CreateDirectory((Join-Path $release 'cli'))
          Copy-Item -LiteralPath $pkgSrc -Destination (Join-Path $release 'package.json')
          Copy-Item -LiteralPath $thinSrc -Destination (Join-Path $release 'cli\folio.mjs')
          Copy-Item -LiteralPath $launchSrc -Destination (Join-Path $release 'cli\windows-launch.mjs')
        } else {
          foreach ($item in @('package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'client', 'server', 'shared', 'cli')) {
            Copy-Item -LiteralPath (Join-Path $env:FOLIO_SOURCE_DIR $item) -Destination $release -Recurse
          }
        }
      } else {
        $tar = (Get-Command tar.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $source = $env:FOLIO_SOURCE_DIR
        if (-not $source) {
          $archive = Join-Path $installDir ('.download.' + $releaseName)
          $url = Resolve-FolioArchiveUrl
          try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
          } catch {
            if (-not $env:FOLIO_ARCHIVE_URL -and $env:FOLIO_VERSION) { throw "Could not download Folio release $($env:FOLIO_VERSION) ($url)." }
            throw
          }
          $source = $archive
        } elseif (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
          throw 'FOLIO_SOURCE_DIR must point to a source directory or a .zip/.tar.gz archive.'
        }
        $source = Get-FolioFullPath $source
        $files = & $tar -tf $source
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the Folio source archive.' }
        $strip = if ($files -contains 'package.json' -or $files -contains './package.json') { 0 } else { 1 }
        if ($cliOnly) {
          $extractDir = Join-Path $installDir ('.extract.' + $releaseName)
          [void][IO.Directory]::CreateDirectory($extractDir)
          & $tar -xf $source "--strip-components=$strip" -C $extractDir
          if ($LASTEXITCODE -ne 0) { throw 'Could not extract the Folio source archive.' }
          $pkgSrc = Join-Path $extractDir 'package.json'
          $thinSrc = Join-Path $extractDir 'cli\dist\folio-thin.mjs'
          $launchSrc = Join-Path $extractDir 'cli\windows-launch.mjs'
          if (-not (Test-Path -LiteralPath $pkgSrc -PathType Leaf)) { throw 'Missing package.json in the Folio source archive.' }
          if (-not (Test-Path -LiteralPath $thinSrc -PathType Leaf)) { throw 'Missing cli/dist/folio-thin.mjs in the Folio source archive. Choose a revision that includes the prebuilt thin CLI or run a full install without FOLIO_CLI_ONLY=1.' }
          if (-not (Test-Path -LiteralPath $launchSrc -PathType Leaf)) { throw 'This source revision does not support the Windows installer.' }
          [void][IO.Directory]::CreateDirectory((Join-Path $release 'cli'))
          Copy-Item -LiteralPath $pkgSrc -Destination (Join-Path $release 'package.json')
          Copy-Item -LiteralPath $thinSrc -Destination (Join-Path $release 'cli\folio.mjs')
          Copy-Item -LiteralPath $launchSrc -Destination (Join-Path $release 'cli\windows-launch.mjs')
        } else {
          & $tar -xf $source "--strip-components=$strip" -C $release
          if ($LASTEXITCODE -ne 0) { throw 'Could not extract the Folio source archive.' }
        }
      }

      if ($cliOnly) {
        $ErrorActionPreference = 'Continue'
        & $node (Join-Path $release 'cli\folio.mjs') --version | Out-Null
        $smokeExit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($smokeExit -ne 0) { throw 'Thin CLI smoke check failed.' }
      } else {
        Push-Location -LiteralPath $release
        try {
          # Windows PowerShell 5.1 can turn captured native stderr (for example,
          # a Vite warning inside Start-Job) into a terminating error. Keep it
          # visible, but use each native command's exit code to decide success.
          $ErrorActionPreference = 'Continue'
          # npm can synthesize `node-gyp rebuild` from the lock even for the
          # prebuilt-only SQLite package. Vite/tsx use bundled platform binaries.
          & $npm ci --include=dev --include=optional --ignore-scripts
          if ($LASTEXITCODE -ne 0) { throw 'npm ci failed. Check npm access and retry.' }
          # Invoke the same Vite build as `npm run build` without npm's cmd shim,
          # which can parse legal metacharacters from the working directory.
          & $node (Join-Path $release 'node_modules\vite\bin\vite.js') build
          if ($LASTEXITCODE -ne 0) { throw 'Folio build failed.' }
          & $node -e 'const db = new (require(''better-sqlite3''))('':memory:''); db.close()'
          if ($LASTEXITCODE -ne 0) { throw 'SQLite could not load its prebuild. Try matching-architecture Node.js 24. The one-line installer does not compile SQLite; see the README for a manual source build.' }
          & $node -e 'const native = require(''@koromix/koffi-win32-'' + process.arch); if (typeof native.load !== ''function'') process.exit(1)'
          if ($LASTEXITCODE -ne 0) { throw 'The packaged Windows security module could not load. Check npm access and matching-architecture Node.js, then retry.' }
        } finally {
          $ErrorActionPreference = 'Stop'
          Pop-Location
        }
        if ((Get-Item -LiteralPath (Join-Path $release 'dist\client\index.html')).Length -le 0) { throw 'Build did not produce dist/client/index.html.' }
      }
      $launcherSource = Join-Path $release 'cli\windows-launch.mjs'
      if (-not (Test-Path -LiteralPath $launcherSource -PathType Leaf)) { throw 'This source revision does not support the Windows installer.' }
      $template = [IO.File]::ReadAllText($launcherSource).Replace("`r`n", "`n")
      if ((Get-FolioLauncherDigest $template) -ne $launcherDigests['v2']) { throw 'The source does not contain the expected Windows launcher.' }
      $launcherVersion = Assert-FolioCommandDirectory $bin $wrappers $binding $extensions
      if ($launcherVersion -ne $before) { throw 'The Windows launcher changed during installation.' }
      $body = $launcherMarker + "`n" + $template.Replace('__FOLIO_INSTALL_DIR_BASE64__', $binding)
      if (-not $launcherVersion) {
        $file = [IO.File]::Open($launcher, 'CreateNew', 'Write', 'None')
        $created += $launcher
        try {
          $bytes = [Text.Encoding]::UTF8.GetBytes($body)
          $file.Write($bytes, 0, $bytes.Length)
        } finally { $file.Dispose() }
      }
      foreach ($name in $wrappers.Keys) {
        $wrapper = Join-Path $bin $name
        if (-not (Test-Path -LiteralPath $wrapper)) {
          $bytes = [Text.Encoding]::ASCII.GetBytes($wrappers[$name])
          $file = [IO.File]::Open($wrapper, 'CreateNew', 'Write', 'None')
          $created += $wrapper
          try { $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
        }
      }
      # Atomic same-volume commit, without an admin/developer-mode symlink or
      # deleting old releases that an already-running server still uses.
      [IO.File]::WriteAllText($next, $releaseName)
      if ($launcherVersion -eq 'v1') {
        # Both launchers understand the same current pointer and cli/folio.mjs.
        # Retain v1 for rollback if publishing the release pointer fails.
        [IO.File]::WriteAllText($nextLauncher, $body)
        [IO.File]::Replace($nextLauncher, $launcher, $launcherBackup)
        $launcherReplaced = $true
      }
      if ([IO.File]::Exists($current)) {
        if ($ownsLegacy) { [IO.File]::Replace($next, $current, $currentBackup) }
        else { [IO.File]::Replace($next, $current, [NullString]::Value) }
      }
      else { [IO.File]::Move($next, $current) }
      $active = $true
      if ($ownsLegacy -and (Find-FolioLegacyWrapper $bin $legacyBody)) {
        [IO.File]::Delete((Join-Path $bin 'folioctl.cmd'))
      }
      $retired = $true
    } finally {
      try {
        if ($launcherReplaced -and -not $retired) {
          # A locked legacy wrapper can fail cleanup even after current was
          # published. Restore the old pair, but keep the release if it was
          # ever visible: a process may already be using its files.
          try {
            if ($active) {
              if ([IO.File]::Exists($currentBackup)) { [IO.File]::Replace($currentBackup, $current, [NullString]::Value) }
              else { [IO.File]::Delete($current) }
            }
          } finally { [IO.File]::Replace($launcherBackup, $launcher, [NullString]::Value) }
        }
        if ($archive) { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
        if ($extractDir) {
          & $node -e 'require(''node:fs'').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 3 })' -- $extractDir
        }
        Remove-Item -LiteralPath $next, $currentBackup, $nextLauncher, $launcherBackup -Force -ErrorAction SilentlyContinue
        if (-not $active) {
          foreach ($file in $created) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
          # Windows PowerShell 5.1's filesystem provider cannot recursively
          # delete every path created by npm (deep dependencies exceed MAX_PATH).
          & $node -e 'require(''node:fs'').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 3 })' -- $release
        }
      } finally {
        if ($binLock) { $binLock.Dispose() }
        $installLock.Dispose()
      }
    }

    $installedCommand = Join-Path $bin 'folio.cmd'
    Write-Host "Folio is installed. Commands: $installedCommand"
    if ($cliOnly) {
      $quotedCmd = $installedCommand.Replace("'", "''")
      Write-Host ("Next (PowerShell, CLI-only mode): & '$quotedCmd' --version; & '$quotedCmd' tool --help; & '$quotedCmd' attachment --help")
      Write-Host 'To run a local Folio site, rerun the installer without FOLIO_CLI_ONLY.'
    } else {
      Write-Host ('Next (PowerShell): & ''' + $installedCommand.Replace("'", "''") + ''' start')
      Write-Host 'Reinstalling preserves your data. To load the new version, stop and start it using the installed command above.'
    }
    $processConflict = Find-FolioPathConflict $bin $env:Path $env:PATHEXT
    # These reads already expand REG_EXPAND_SZ values, but not REG_SZ values.
    $newTerminalPath = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $newTerminalConflict = Find-FolioPathConflict $bin $newTerminalPath $env:PATHEXT
    foreach ($shell in @('PowerShell', 'Cmd', 'Other')) {
      $processMatch = if ($processConflict) { $processConflict[$shell] }
      $newTerminalMatch = if ($newTerminalConflict) { $newTerminalConflict[$shell] }
      $label = if ($shell -eq 'Other') { 'same-name file outside the active shell extensions' } else { "$shell filesystem search" }
      if ($processMatch) { Write-Warning "Another folio is on this terminal's PATH ($label): $($processMatch.Other). First candidate: $($processMatch.First)." }
      if ($newTerminalMatch -and (-not $processMatch -or $newTerminalMatch.Other -ne $processMatch.Other -or $newTerminalMatch.First -ne $processMatch.First)) {
        Write-Warning "Another folio is on the combined machine/user PATH ($label): $($newTerminalMatch.Other). First candidate: $($newTerminalMatch.First)."
      }
    }
    if ($processConflict -or $newTerminalConflict) {
      Write-Warning "Invoke Folio by its full path ($installedCommand), or choose another FOLIO_BIN_DIR on reinstall. Existing PATH entries keep their order."
    }
    try {
      if ($env:FOLIO_SKIP_USER_PATH -ne '1') {
        # Serialize this installer's HKCU read/modify/write across different
        # install directories and sessions of the same Windows account.
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $pathMutex = [Threading.Mutex]::new($false, ('Global\Folio.UserPath.' + $sid))
        $ownsPathMutex = $false
        $changed = $false
        try {
          try { $ownsPathMutex = $pathMutex.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $ownsPathMutex = $true }
          if (-not $ownsPathMutex) { throw 'Another installer is updating user PATH.' }
          $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
          try {
            $userPath = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $entries = $userPath -split ';' | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"')).TrimEnd('\', '/') }
            if ($bin.TrimEnd('\', '/') -notin $entries) {
              $kind = if ('Path' -in $key.GetValueNames()) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
              $separator = if ($userPath -and -not $userPath.EndsWith(';')) { ';' } else { '' }
              $key.SetValue('Path', $userPath + $separator + $bin, $kind)
              $changed = $true
            }
          } finally { $key.Dispose() }
        } finally {
          if ($ownsPathMutex) { $pathMutex.ReleaseMutex() }
          $pathMutex.Dispose()
        }
        if ($changed) {
          # Notify Explorer/new terminals, without touching process or machine PATH.
          if (-not ('FolioEnvironmentBroadcast' -as [type])) {
            Add-Type 'using System; using System.Runtime.InteropServices; public static class FolioEnvironmentBroadcast { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, string l, uint f, uint t, out IntPtr r); }'
          }
          $result = [IntPtr]::Zero
          [void][FolioEnvironmentBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [IntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
        }
        Write-Host 'Open a new terminal from Start to pick up your user PATH.'
      } else {
        Write-Host 'User PATH was not changed. Use the full path above.'
      }
    } catch { Write-Warning 'Could not update or broadcast user PATH. Use the full path above.' }
    if (-not $processConflict -and -not $newTerminalConflict) {
      Write-Host ('PowerShell (this session): $env:Path += '';' + $bin.Replace("'", "''") + '''')
      if ($bin -notmatch '[%!]') { Write-Host ('cmd (this session): set "PATH=%PATH%;' + $bin + '"') }
    }

    if ($cliOnly) {
      if ($env:FOLIO_INSTALL_PASEO -eq '1') {
        Write-Host 'Paseo installation check was skipped (CLI-only mode ignores FOLIO_INSTALL_PASEO=1).'
      } else {
        Write-Host 'Paseo installation check was skipped (CLI-only mode).'
      }
      return
    }
    if ($env:FOLIO_SKIP_PASEO_SETUP -eq '1') { Write-Host 'Paseo installation check was skipped.'; return }
    # Close stdin so irm | iex or `echo y |` cannot be consumed or treated as consent.
    # The question is read from the real console (CONIN$/CONOUT$), not this pipe.
    $ErrorActionPreference = 'Continue'
    $paseoScript = Join-Path $release 'cli\paseo-install.ts'
    $paseo = New-Object System.Diagnostics.Process
    $paseo.StartInfo.FileName = $node
    $paseo.StartInfo.WorkingDirectory = $release
    $paseo.StartInfo.UseShellExecute = $false
    $paseo.StartInfo.RedirectStandardInput = $true
    $paseo.StartInfo.Arguments = '--import tsx "' + $paseoScript.Replace('"','\"') + '" "' + $npm.Replace('"','\"') + '"'
    if (-not $paseo.Start()) { throw 'Folio is ready. The Paseo installation check did not complete; follow the next step printed above.' }
    $paseo.StandardInput.Close()
    $paseo.WaitForExit()
    if ($paseo.ExitCode -ne 0) { throw 'Folio is ready. The Paseo installation check did not complete; follow the next step printed above.' }
  }
}
