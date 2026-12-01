# Run directly or with irm ... | iex, including in Windows PowerShell 5.1.
& {
  $ErrorActionPreference = 'Stop'
  & {
    if ($env:OS -ne 'Windows_NT' -or $PSVersionTable.PSVersion -lt [version]'5.1' -or
        [int](Get-ItemPropertyValue 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' CurrentBuildNumber) -lt 17763) {
      throw 'Use native Windows 10 1809 or later and PowerShell 5.1 or later.'
    }
    if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) { $PSNativeCommandUseErrorActionPreference = $false }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    & $node -e 'const [major, minor] = process.versions.node.split(''.'').map(Number); process.exit((process.arch === ''x64'' || process.arch === ''arm64'') && process.platform === ''win32'' && (major === 24 || major >= 26 || (major === 22 && minor >= 13)) ? 0 : 1)'
    if ($LASTEXITCODE -ne 0) { throw 'Use Windows x64/arm64 Node.js 22.13+ on 22.x, 24.x (recommended), or 26+, with npm.' }

    function Get-FolioFullPath([string]$value) {
      return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value)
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
    $launcher = Join-Path $bin 'folio-launch.mjs'
    $archive = $null
    $binLock = $null
    $created = @()
    $active = $false
    try {
      # Different release roots may share FOLIO_BIN_DIR. Hold the command
      # directory lock across the ownership check and pointer publication.
      try { $binLock = [IO.File]::Open((Join-Path $bin '.folio-bin.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
      catch { throw 'Cannot lock the Folio command directory. Wait for any other installer, check permissions, or choose another FOLIO_BIN_DIR.' }
      $wrapperMarker = '@rem Folio-managed Windows command v1'
      $binding = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($installDir))
      $launcherMarker = '// Folio-managed Windows launcher v1: ' + $binding
      $wrappers = @{}
      foreach ($name in @('folio', 'folioctl')) {
        $wrapper = Join-Path $bin "$name.cmd"
        $body = @($wrapperMarker, '@echo off', 'setlocal DisableDelayedExpansion', ('node.exe "%~dp0folio-launch.mjs" ' + $name + ' %*'), 'exit /b %errorlevel%', '') -join "`r`n"
        if (Test-Path -LiteralPath $wrapper) {
          # Match the whole managed wrapper, not just a marker from another installation.
          if ([IO.File]::ReadAllText($wrapper) -cne $body) { throw 'A command with that name already exists. Choose a different FOLIO_BIN_DIR.' }
        }
        $wrappers[$wrapper] = $body
      }
      if ((Test-Path -LiteralPath $launcher) -and (Get-Content -LiteralPath $launcher -TotalCount 1) -cne $launcherMarker) {
        throw 'The command directory has a launcher belonging to another installation. Choose a different FOLIO_BIN_DIR.'
      }
      if ((Test-Path -LiteralPath $current) -and [IO.File]::ReadAllText($current).Trim() -cnotmatch '^release\.[0-9a-f]{32}$') {
        throw 'The install directory has an unmanaged current pointer. Choose a different FOLIO_INSTALL_DIR.'
      }

      [void][IO.Directory]::CreateDirectory($release)
      if ($env:FOLIO_SOURCE_DIR -and (Test-Path -LiteralPath $env:FOLIO_SOURCE_DIR -PathType Container)) {
        foreach ($item in @('package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'client', 'server', 'shared', 'cli')) {
          Copy-Item -LiteralPath (Join-Path $env:FOLIO_SOURCE_DIR $item) -Destination $release -Recurse
        }
      } else {
        $tar = (Get-Command tar.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $source = $env:FOLIO_SOURCE_DIR
        if (-not $source) {
          $archive = Join-Path $installDir ('.download.' + $releaseName)
          $repo = if ($env:FOLIO_REPO) { $env:FOLIO_REPO } else { 'AchanYao/folio' }
          $ref = if ($env:FOLIO_REF) { $env:FOLIO_REF } else { 'main' }
          $url = if ($env:FOLIO_ARCHIVE_URL) { $env:FOLIO_ARCHIVE_URL } else { "https://github.com/$repo/archive/refs/heads/$ref.tar.gz" }
          Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
          $source = $archive
        } elseif (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
          throw 'FOLIO_SOURCE_DIR must point to a source directory or a .zip/.tar.gz archive.'
        }
        $source = Get-FolioFullPath $source
        $files = & $tar -tf $source
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the Folio source archive.' }
        $strip = if ($files -contains 'package.json' -or $files -contains './package.json') { 0 } else { 1 }
        & $tar -xf $source "--strip-components=$strip" -C $release
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract the Folio source archive.' }
      }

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
      $launcherSource = Join-Path $release 'cli\windows-launch.mjs'
      if (-not (Test-Path -LiteralPath $launcherSource -PathType Leaf)) { throw 'This source revision does not support the Windows installer.' }
      # Launcher v1 persists across upgrades: keep the `current` pointer format
      # and release-relative cli/*.mjs entry points compatible with old launchers.
      if (-not (Test-Path -LiteralPath $launcher)) {
        $body = $launcherMarker + "`r`n" + [IO.File]::ReadAllText($launcherSource).Replace('__FOLIO_INSTALL_DIR_BASE64__', $binding)
        $file = [IO.File]::Open($launcher, 'CreateNew', 'Write', 'None')
        $created += $launcher
        try {
          $bytes = [Text.Encoding]::UTF8.GetBytes($body)
          $file.Write($bytes, 0, $bytes.Length)
        } finally { $file.Dispose() }
      }
      foreach ($wrapper in $wrappers.Keys) {
        if (-not (Test-Path -LiteralPath $wrapper)) {
          $bytes = [Text.Encoding]::ASCII.GetBytes($wrappers[$wrapper])
          $file = [IO.File]::Open($wrapper, 'CreateNew', 'Write', 'None')
          $created += $wrapper
          try { $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
        }
      }
      # Atomic same-volume commit, without an admin/developer-mode symlink or
      # deleting old releases that an already-running server still uses.
      [IO.File]::WriteAllText($next, $releaseName)
      if ([IO.File]::Exists($current)) { [IO.File]::Replace($next, $current, [NullString]::Value) }
      else { [IO.File]::Move($next, $current) }
      $active = $true
    } finally {
      if ($archive) { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
      Remove-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue
      if (-not $active) {
        foreach ($file in $created) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
        # Windows PowerShell 5.1's filesystem provider cannot recursively
        # delete every path created by npm (deep dependencies exceed MAX_PATH).
        & $node -e 'require(''node:fs'').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 3 })' -- $release
      }
      if ($binLock) { $binLock.Dispose() }
      $installLock.Dispose()
    }

    Write-Host "Folio is installed. Commands: $bin. Next: folio start"
    Write-Host 'Reinstalling preserves your data. To switch a running site to the new version, run folio stop, then folio start.'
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
        Write-Host 'User PATH was not changed. Use the commands below in each new terminal or add the directory to your user PATH manually.'
      }
    } catch { Write-Warning 'Could not update or broadcast user PATH. Use the commands below or add the directory to your user PATH manually.' }
    Write-Host ('PowerShell (this session): $env:Path = ''' + $bin.Replace("'", "''") + ';'' + $env:Path')
    Write-Host ('cmd (this session): set "PATH=' + $bin + ';%PATH%"')

    if ($env:FOLIO_SKIP_PASEO_SETUP -eq '1') { Write-Host 'Paseo installation check was skipped.'; return }
    Push-Location -LiteralPath $release
    try {
      # Use the release's tsx loader even when the installer ran outside the source tree.
      $ErrorActionPreference = 'Continue'
      & $node --import tsx (Join-Path $release 'cli\paseo-install.ts') $npm
      if ($LASTEXITCODE -ne 0) { throw 'Folio is ready. The Paseo installation check did not complete; follow the next step printed above.' }
    } finally { Pop-Location }
  }
}
