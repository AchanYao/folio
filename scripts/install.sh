#!/usr/bin/env bash
set -euo pipefail
# Restored only around the optional global npm install. umask 077 would otherwise
# publish @getpaseo/cli as owner-only files.
caller_umask=$(umask)

fail() { printf 'Folio: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in Darwin|Linux) ;; *) fail 'Supported platforms: macOS and Linux (including WSL2).' ;; esac
cli_only=0
if [[ "${FOLIO_CLI_ONLY-}" == "1" ]]; then cli_only=1; fi
if [[ "$cli_only" = 1 ]]; then
  command -v node >/dev/null || fail 'Install Node.js first.'
elif ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  fail 'Install Node.js and npm first.'
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 || major >= 26 || (major === 22 && minor >= 14) ? 0 : 1)' \
  || fail 'Use Node.js 22.14 or newer on the 22.x line, 24.x (recommended), or 26+.'

install_dir=${FOLIO_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/folio}
bin_dir=${FOLIO_BIN_DIR:-$HOME/.local/bin}
source_path=${FOLIO_SOURCE_DIR:-}
if [[ ! -d "$source_path" ]]; then
  command -v tar >/dev/null || fail 'Install tar first.'
  if [[ -z "$source_path" ]]; then
    command -v curl >/dev/null || fail 'Install curl first.'
  elif [[ ! -f "$source_path" ]]; then
    fail 'FOLIO_SOURCE_DIR must point to a source directory or a .tar.gz file.'
  fi
fi

mkdir -p -- "$install_dir" "$bin_dir"
install_dir=$(cd -- "$install_dir" && pwd -P)
bin_dir=$(cd -- "$bin_dir" && pwd -P)
target=$install_dir/app/cli/folio
link=$bin_dir/folio
if [[ -e "$link" || -L "$link" ]] && [[ ! -L "$link" || $(readlink "$link") != "$target" ]]; then
  fail "$link already exists and is not a link managed by this installation; use a different FOLIO_BIN_DIR."
fi
if [[ -L "$install_dir/app" ]]; then
  case $(readlink "$install_dir/app") in
    "$install_dir"/release.*) ;;
    *) fail "$install_dir/app exists and is not a managed installation link." ;;
  esac
elif [[ -e "$install_dir/app" ]]; then
  fail "$install_dir/app exists and is not a managed installation link."
fi

# Build in a fresh release directory on the same filesystem as the app link.
umask 077
release=$(mktemp -d "$install_dir/release.XXXXXXXX")
scratch=
extract_dir=
activated=0
cleanup() {
  if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi
  if [[ -n "$extract_dir" ]]; then rm -rf -- "$extract_dir"; fi
  if [[ "$activated" = 0 && $(readlink "$install_dir/app" 2>/dev/null || true) != "$release" ]]; then
    rm -rf -- "$release"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

resolve_archive_url() {
  if [[ -n "${FOLIO_ARCHIVE_URL-}" ]]; then
    printf '%s\n' "$FOLIO_ARCHIVE_URL"
    return 0
  fi
  local repo github_base version tag latest_url effective_url
  repo=${FOLIO_REPO:-AchanYao/folio}
  github_base=${FOLIO_GITHUB_BASE_URL:-https://github.com}
  github_base=${github_base%/}
  if [[ -n "${FOLIO_VERSION-}" ]]; then
    version=$FOLIO_VERSION
    if [[ ! "$version" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]]; then
      fail "Invalid FOLIO_VERSION: $version. Use a semantic version such as 0.1.0 or v0.1.0."
    fi
    if [[ "$version" == v* ]]; then
      tag=$version
    else
      tag="v$version"
    fi
    printf '%s\n' "$github_base/$repo/archive/refs/tags/$tag.tar.gz"
    return 0
  fi
  if [[ -n "${FOLIO_REF-}" ]]; then
    printf '%s\n' "$github_base/$repo/archive/refs/heads/$FOLIO_REF.tar.gz"
    return 0
  fi
  latest_url=${FOLIO_RELEASES_LATEST_URL:-$github_base/$repo/releases/latest}
  effective_url=$(curl -fsSLI --connect-timeout 10 --max-time 15 -o /dev/null -w '%{url_effective}' "$latest_url" 2>/dev/null || true)
  if [[ "$effective_url" =~ /releases/tag/([^/?#]+)$ ]]; then
    tag=${BASH_REMATCH[1]}
    if [[ "$tag" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]]; then
      printf '%s\n' "$github_base/$repo/archive/refs/tags/$tag.tar.gz"
      return 0
    fi
  fi
  printf '%s\n' "$github_base/$repo/archive/refs/heads/main.tar.gz"
}

if [[ -d "$source_path" ]]; then
  if [[ "$cli_only" = 1 ]]; then
    [[ -f "$source_path/package.json" ]] || fail 'Missing package.json in FOLIO_SOURCE_DIR.'
    [[ -f "$source_path/cli/dist/folio-thin.mjs" ]] || fail 'Missing cli/dist/folio-thin.mjs in FOLIO_SOURCE_DIR. Run npm run build:cli first, or install without FOLIO_CLI_ONLY=1.'
    [[ -f "$source_path/cli/folio" ]] || fail 'Missing cli/folio in FOLIO_SOURCE_DIR.'
    mkdir -p -- "$release/cli"
    cp -- "$source_path/package.json" "$release/package.json"
    cp -- "$source_path/cli/dist/folio-thin.mjs" "$release/cli/folio.mjs"
    cp -- "$source_path/cli/folio" "$release/cli/folio"
  else
    # Copy only build/runtime inputs, not the checkout, untracked data or .env files.
    for item in package.json package-lock.json tsconfig.json vite.config.ts client server shared cli; do
      cp -R -- "$source_path/$item" "$release/"
    done
  fi
else
  if [[ -z "$source_path" ]]; then
    scratch=$(mktemp -d)
    source_path=$scratch/folio.tar.gz
    url=$(resolve_archive_url)
    if ! curl -fsSL "$url" -o "$source_path"; then
      if [[ -z "${FOLIO_ARCHIVE_URL-}" && -n "${FOLIO_VERSION-}" ]]; then
        fail "Could not download Folio release $FOLIO_VERSION ($url)."
      fi
      fail 'Could not download the Folio source archive.'
    fi
  fi
  if [[ "$cli_only" = 1 ]]; then
    tar_entries=$(tar -tzf "$source_path") || fail 'Could not read the Folio source archive.'
    strip=1
    case $'\n'$tar_entries$'\n' in
      *$'\npackage.json\n'*|*$'\n./package.json\n'*) strip=0 ;;
    esac
    extract_dir=$(mktemp -d "$install_dir/.extract.XXXXXXXX")
    tar -xzf "$source_path" --strip-components="$strip" -C "$extract_dir" || fail 'Could not extract the Folio source archive.'
    [[ -f "$extract_dir/package.json" ]] || fail 'Missing package.json in the Folio source archive.'
    [[ -f "$extract_dir/cli/dist/folio-thin.mjs" ]] || fail 'Missing cli/dist/folio-thin.mjs in the Folio source archive. Choose a revision that includes the prebuilt thin CLI or run a full install without FOLIO_CLI_ONLY=1.'
    [[ -f "$extract_dir/cli/folio" ]] || fail 'Missing cli/folio in the Folio source archive.'
    mkdir -p -- "$release/cli"
    cp -- "$extract_dir/package.json" "$release/package.json"
    cp -- "$extract_dir/cli/dist/folio-thin.mjs" "$release/cli/folio.mjs"
    cp -- "$extract_dir/cli/folio" "$release/cli/folio"
    rm -rf -- "$extract_dir"
    extract_dir=
  else
    tar -xzf "$source_path" --strip-components=1 -C "$release" || fail 'Could not extract the Folio source archive.'
  fi
fi

if [[ "$cli_only" = 1 ]]; then
  chmod +x "$release/cli/folio"
  node "$release/cli/folio.mjs" --version >/dev/null || fail 'Thin CLI smoke check failed.'
else
  if ! (cd -- "$release" && npm ci --include=dev && npm run build && \
    node -e 'const db = new (require("better-sqlite3"))(":memory:"); db.close()'); then
    fail 'Build failed. If better-sqlite3 has no prebuilt binary, install Xcode Command Line Tools (macOS) or python3, make and g++ (Linux).'
  fi
  [[ -s "$release/dist/client/index.html" ]] || fail 'Build did not produce dist/client/index.html.'
  chmod +x "$release/cli/folio"
fi

# Do not overwrite unrelated CLI links. Existing managed links already point at app.
if [[ ! -L "$link" && ! -e "$link" ]]; then ln -s -- "$target" "$link"; fi
[[ -L "$link" && $(readlink "$link") = "$target" ]] || fail "$link changed during installation."
# Keep old releases: running processes may still need their files. Publish
# the new app link before removing the legacy link, but undo publication if
# cleanup fails. Exit 2 means the new release was visible and must be kept.
publish_status=0
node - "$release" "$install_dir/app" "$bin_dir/folioctl" <<'NODE' || publish_status=$?
const fs = require("node:fs");
const [next, app, legacy] = process.argv.slice(2);
const pending = next + "/.app-link";

function appTarget() {
  try {
    return fs.readlinkSync(app);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function setApp(target) {
  fs.symlinkSync(target, pending);
  try { fs.renameSync(pending, app); }
  finally { fs.rmSync(pending, { force: true }); }
}

const previous = appTarget();
setApp(next);
try {
  // Compare exact link bytes, including any trailing newlines the shell
  // would strip. Never follow or remove a third-party file.
  if (fs.lstatSync(legacy).isSymbolicLink() && fs.readlinkSync(legacy) === app + "/cli/folioctl") fs.unlinkSync(legacy);
} catch (error) {
  if (error.code !== "ENOENT") {
    console.error(`Folio: could not retire the managed command: ${error.message}`);
    try {
      if (appTarget() !== next) throw new Error("app changed during installation; it was not overwritten.");
      if (previous === undefined) fs.unlinkSync(app);
      else setApp(previous);
    } catch (rollbackError) {
      console.error(`Folio: could not restore the previous app link: ${rollbackError.message}`);
    }
    process.exitCode = 2;
  }
}
NODE
if [[ "$publish_status" = 0 || "$publish_status" = 2 ]]; then activated=1; fi
if [[ "$publish_status" != 0 ]]; then exit 1; fi

# Use filesystem lookup only; a foreign `folio` must never be run to identify it.
remaining=${PATH-}:
first_folio=''
external_folio=''
bin_on_path=0
while [[ -n "$remaining" ]]; do
  dir=${remaining%%:*}
  remaining=${remaining#*:}
  # PATH entries are literal: `cd -- -` would consult OLDPWD, not ./-.
  case "$dir" in
    /*) ;;
    '') dir=$PWD ;;
    *) dir=$PWD/$dir ;;
  esac
  managed_dir=0
  if [[ "$dir" -ef "$bin_dir" ]]; then bin_on_path=1; managed_dir=1; fi
  candidate=${dir%/}/folio
  [[ -f "$candidate" && -x "$candidate" ]] || continue
  if [[ -z "$first_folio" ]]; then first_folio=$candidate; fi
  if [[ "$managed_dir" = 0 ]]; then external_folio=$candidate; break; fi
done

printf 'Folio installed: %s/app\nCommands: %s/folio\n' "$install_dir" "$bin_dir"
if [[ -n "$external_folio" ]]; then
  printf 'Folio: another folio is on PATH: %s\nFirst executable folio on this PATH: %s\nUse the full installed path, or choose another FOLIO_BIN_DIR on reinstall. PATH was not changed.\n' "$external_folio" "$first_folio" >&2
elif [[ "$bin_on_path" = 0 ]]; then
  printf 'To append this directory to PATH for the current shell:\n  export PATH="$PATH":%q\n' "$bin_dir"
fi
if [[ "$cli_only" = 1 ]]; then
  printf 'Next (CLI-only mode): %q --version, %q tool --help, %q attachment --help\nTo run a local Folio site, rerun the installer without FOLIO_CLI_ONLY.\n' "$bin_dir/folio" "$bin_dir/folio" "$bin_dir/folio"
else
  printf 'Next: %q start\nReinstalling leaves user data intact. To load the new version, stop and start it using the installed command above.\n' "$bin_dir/folio"
fi

# Folio is already active. Paseo detection never reads the installer pipe:
# curl | bash must not lose the rest of this script to npm or the prompt.
if [[ "$cli_only" = 1 ]]; then
  if [[ "${FOLIO_INSTALL_PASEO-}" == "1" ]]; then
    printf 'Paseo installation check was skipped (CLI-only mode ignores FOLIO_INSTALL_PASEO=1).\n'
  else
    printf 'Paseo installation check was skipped (CLI-only mode).\n'
  fi
elif [[ "${FOLIO_SKIP_PASEO_SETUP-}" == "1" ]]; then
  printf 'Paseo installation check was skipped.\n'
else
  umask "$caller_umask"
  paseo_status=0
  (cd -- "$release" && node --import tsx ./cli/paseo-install.ts) < /dev/null || paseo_status=$?
  umask 077
  if [[ "$paseo_status" != 0 ]]; then
    printf 'Folio: %s\n' 'Folio is ready. The Paseo installation check did not complete; follow the next step printed above.' >&2
    exit "$paseo_status"
  fi
fi
