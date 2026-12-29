#!/usr/bin/env bash
set -euo pipefail

# Compile shared VS Code output and/or assemble the target REH web package.

# MINIFY controls whether a minified version of vscode is built.
MINIFY=${MINIFY-true}

fix-bin-script() {
  local script="lib/vscode-reh-web-$VSCODE_TARGET/bin/$1"
  sed -i.bak "s/@@VERSION@@/$(vscode_version)/g" "$script"
  sed -i.bak "s/@@COMMIT@@/$BUILD_SOURCEVERSION/g" "$script"
  sed -i.bak "s/@@APPNAME@@/code-server/g" "$script"

  # Fix Node path on Darwin and Linux.
  # We do not want expansion here; this text should make it to the file as-is.
  # shellcheck disable=SC2016
  sed -i.bak 's/^ROOT=\(.*\)$/VSROOT=\1\nROOT="$(dirname "$(dirname "$VSROOT")")"/g' "$script"
  sed -i.bak 's/ROOT\/out/VSROOT\/out/g' "$script"
  # We do not want expansion here; this text should make it to the file as-is.
  # shellcheck disable=SC2016
  sed -i.bak 's/$ROOT\/node/${NODE_EXEC_PATH:-$ROOT\/lib\/node}/g' "$script"

  # Fix Node path on Windows.
  sed -i.bak 's/^set ROOT_DIR=\(.*\)$/set ROOT_DIR=%~dp0..\\..\\..\\..\r\nset VSROOT_DIR=\1/g' "$script"
  sed -i.bak 's/%ROOT_DIR%\\out/%VSROOT_DIR%\\out/g' "$script"
  sed -i.bak 's/%ROOT_DIR%\\node.exe/%ROOT_DIR%\\lib\\node.exe/g' "$script"

  chmod +x "$script"
  rm "$script.bak"
}

copy-bin-script() {
  cp "lib/vscode/resources/server/bin/$1" "lib/vscode-reh-web-$VSCODE_TARGET/bin/$1"
  fix-bin-script "$1"
}

patch-product-json() {
  # Modify the product.json:
  # - Set the code-server name.
  # - Add our links
  # - Enable telemetry (this just makes telemetry available; telemetry can still
  #   be disabled by flag or setting)
  # - Configure trusted extensions (since some, like github.copilot-chat, never
  #   ask to be trusted and this is the only way to get auth working).
  # - Make Typescript server plugins run in the workspace.  We build the remote
  #   server version, so there is no browser distribution, and this key is not
  #   added automatically.
  # - Make the PDF preview run in the workspace.  It is marked as a "ui"
  #   extension, so in the browser Code tries to run it in the web worker, but
  #   its browser build is missing for the same reason as above.
  #
  # Both core compilation and platform packaging read this file.
  git checkout -- product.json # Reset in case a previous build exited early.
  jq --slurp '.[0] * .[1]' product.json <(
    cat << EOF
  {
    "enableTelemetry": true,
    "quality": "stable",
    "codeServerVersion": "$VERSION",
    "nameShort": "code-server",
    "nameLong": "code-server",
    "applicationName": "code-server",
    "dataFolderName": ".code-server",
    "win32MutexName": "codeserver",
    "licenseUrl": "https://github.com/coder/code-server/blob/main/LICENSE",
    "win32DirName": "code-server",
    "win32NameVersion": "code-server",
    "win32AppUserModelId": "coder.code-server",
    "win32ShellNameShort": "c&ode-server",
    "darwinBundleIdentifier": "com.coder.code.server",
    "linuxIconName": "com.coder.code.server",
    "reportIssueUrl": "https://github.com/coder/code-server/issues/new",
    "documentationUrl": "https://go.microsoft.com/fwlink/?LinkID=533484#vscode",
    "keyboardShortcutsUrlMac": "https://go.microsoft.com/fwlink/?linkid=832143",
    "keyboardShortcutsUrlLinux": "https://go.microsoft.com/fwlink/?linkid=832144",
    "keyboardShortcutsUrlWin": "https://go.microsoft.com/fwlink/?linkid=832145",
    "introductoryVideosUrl": "https://go.microsoft.com/fwlink/?linkid=832146",
    "tipsAndTricksUrl": "https://go.microsoft.com/fwlink/?linkid=852118",
    "newsletterSignupUrl": "https://www.research.net/r/vsc-newsletter",
    "linkProtectionTrustedDomains": [
      "https://open-vsx.org"
    ],
    "trustedExtensionAuthAccess": [
      "vscode.git", "vscode.github",
      "github.vscode-pull-request-github",
      "github.copilot", "github.copilot-chat"
    ],
    "aiConfig": {
      "ariaKey": "code-server"
    },
    "extensionPointExtensionKind": {
      "typescriptServerPlugins": ["workspace"]
    },
    "extensionKind": {
      "vscode.pdf-preview": ["ui", "workspace"]
    }
  }
EOF
  ) > product.patched.json
  mv product.patched.json product.json
}

with-patched-product() (
  cd lib/vscode
  # Restore the original product so the dev client and server agree on the commit.
  trap 'rm -f product.patched.json; git checkout -- product.json' EXIT
  patch-product-json
  "$@"
)

package-vscode() {
  pnpm run gulp "vscode-reh-web-$VSCODE_TARGET${MINIFY:+-min}-ci"

  # The source build must keep the editor extensions and must not ship the
  # built-in Copilot extension or its dedicated packaging output.
  # shellcheck disable=SC2016
  node --input-type=module -e '
    import fs from "node:fs";
    const root = `../vscode-reh-web-${process.env.VSCODE_TARGET}`;
    const required = ["git", "typescript-language-features", "json-language-features", "markdown-language-features", "terminal-suggest"];
    const missing = required.filter((name) => !fs.existsSync(`${root}/extensions/${name}/package.json`));
    if (missing.length) {
      console.error(`missing required extensions: ${missing.join(", ")}`);
      process.exit(1);
    }
    if (fs.existsSync(`${root}/extensions/copilot`) || fs.existsSync(".build/extensions/copilot")) {
      console.error("built-in Copilot extension was packaged");
      process.exit(1);
    }
  '
}

fix-packaged-vscode() {
  pushd "lib/vscode-reh-web-$VSCODE_TARGET"
  # Make sure Code took the version we set in the environment variable.  Not
  # having a version will break display languages.
  if ! jq -e .commit product.json; then
    echo "'commit' is missing from product.json"
    exit 1
  fi
  popd

  # Set vars and fix paths.
  case $OS in
    windows)
      fix-bin-script remote-cli/code-server.cmd
      fix-bin-script helpers/browser.cmd
      ;;
    *)
      fix-bin-script remote-cli/code-server
      fix-bin-script helpers/browser.sh
      ;;
  esac

  # Include bin scripts for other platforms so we can use the right one in the
  # NPM post-install.

  # These provide a `code-server` command in the integrated terminal to open
  # files in the current instance.
  copy-bin-script remote-cli/code-darwin.sh
  copy-bin-script remote-cli/code-linux.sh
  copy-bin-script remote-cli/code.cmd

  # These provide a way for terminal applications to open browser windows.
  copy-bin-script helpers/browser-darwin.sh
  copy-bin-script helpers/browser-linux.sh
  copy-bin-script helpers/browser.cmd
}

main() {
  cd "$(dirname "${0}")/../.."
  source ./ci/lib.sh

  # Embed the code-server commit so that patch-only changes invalidate the
  # browser cache too.
  export BUILD_SOURCEVERSION
  BUILD_SOURCEVERSION=$(git rev-parse HEAD)

  if [[ ! ${VERSION-} ]]; then
    echo "VERSION not set. Please set before running this script:"
    echo "VERSION='0.0.0' pnpm run build:vscode"
    exit 1
  fi

  local mode=${1-}
  if (( $# > 1 )) || [[ -n "$mode" && "$mode" != compile && "$mode" != package ]]; then
    echo "Usage: $0 [compile|package]" >&2
    exit 1
  fi
  if [[ "$mode" != package ]]; then
    with-patched-product pnpm run gulp core-ci
  fi
  if [[ "$mode" != compile ]]; then
    with-patched-product package-vscode
    fix-packaged-vscode
  fi
}

main "$@"
