#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'Folio: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in Darwin|Linux) ;; *) fail 'Supported platforms: macOS and Linux (including WSL2).' ;; esac
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  fail 'Install Node.js and npm first.'
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 || major >= 26 || (major === 22 && minor >= 13) ? 0 : 1)' \
  || fail 'Use Node.js 22.13 or newer on the 22.x line, 24.x (recommended), or 26+.'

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
for name in folio folioctl; do
  target=$install_dir/app/cli/$name
  link=$bin_dir/$name
  if [[ -e "$link" || -L "$link" ]] && [[ ! -L "$link" || $(readlink "$link") != "$target" ]]; then
    fail "$link already exists and is not a link managed by this installation; use a different FOLIO_BIN_DIR."
  fi
done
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
activated=0
cleanup() {
  if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi
  if [[ "$activated" = 0 && $(readlink "$install_dir/app" 2>/dev/null || true) != "$release" ]]; then
    rm -rf -- "$release"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -d "$source_path" ]]; then
  # Copy only build/runtime inputs, not the checkout, untracked data or .env files.
  for item in package.json package-lock.json tsconfig.json vite.config.ts client server shared cli; do
    cp -R -- "$source_path/$item" "$release/"
  done
else
  if [[ -z "$source_path" ]]; then
    scratch=$(mktemp -d)
    source_path=$scratch/folio.tar.gz
    url=${FOLIO_ARCHIVE_URL:-https://github.com/${FOLIO_REPO:-AchanYao/folio}/archive/refs/heads/${FOLIO_REF:-main}.tar.gz}
    curl -fsSL "$url" -o "$source_path" || fail 'Could not download the Folio source archive.'
  fi
  tar -xzf "$source_path" --strip-components=1 -C "$release" || fail 'Could not extract the Folio source archive.'
fi

if ! (cd -- "$release" && npm ci --include=dev && npm run build && \
  node -e 'const db = new (require("better-sqlite3"))(":memory:"); db.close()'); then
  fail 'Build failed. If better-sqlite3 has no prebuilt binary, install Xcode Command Line Tools (macOS) or python3, make and g++ (Linux).'
fi
[[ -s "$release/dist/client/index.html" ]] || fail 'Build did not produce dist/client/index.html.'
chmod +x "$release/cli/folio" "$release/cli/folioctl"

# Do not overwrite unrelated CLI links. Existing managed links already point at app.
for name in folio folioctl; do
  target=$install_dir/app/cli/$name
  link=$bin_dir/$name
  if [[ ! -L "$link" && ! -e "$link" ]]; then ln -s -- "$target" "$link"; fi
  [[ -L "$link" && $(readlink "$link") = "$target" ]] || fail "$link changed during installation."
done
# rename(2) replaces the symlink itself on both platforms. Keep old releases:
# running processes may still need their assets and installed dependencies.
node -e 'const fs = require("node:fs"), [next, app] = process.argv.slice(1); const link = next + "/.app-link"; fs.symlinkSync(next, link); try { fs.renameSync(link, app); } finally { fs.rmSync(link, { force: true }); }' "$release" "$install_dir/app"
activated=1

printf 'Folio installed: %s/app\nCommands: %s/folio, %s/folioctl\n' "$install_dir" "$bin_dir" "$bin_dir"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) printf "Add this to your shell profile (e.g. ~/.zshrc or ~/.bashrc) and run it in this shell:\n  export PATH=%q:\$PATH\n" "$bin_dir" ;;
esac
printf 'Next: folio start\nReinstalling leaves user data intact. If running, use folio stop && folio start to load the new version.\n'
