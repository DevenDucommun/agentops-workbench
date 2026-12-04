#!/usr/bin/env sh
# AgentOps Workbench installer: downloads the standalone `agentops` binary for
# your platform from the latest GitHub release and installs it. No Bun, no clone.
#
#   curl -fsSL https://raw.githubusercontent.com/DevenDucommun/agentops-workbench/main/install.sh | sh
#
# Env overrides:
#   AGENTOPS_INSTALL_DIR  install directory (default: /usr/local/bin)
#   AGENTOPS_VERSION      release tag to install (default: latest)
set -eu

REPO="DevenDucommun/agentops-workbench"
INSTALL_DIR="${AGENTOPS_INSTALL_DIR:-/usr/local/bin}"

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m)"
case "$arch" in
  x86_64 | amd64) arch="x64" ;;
  aarch64 | arm64) arch="arm64" ;;
  *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
esac
case "$os" in
  darwin | linux) ;;
  *) echo "Unsupported OS: $os (supported: macOS, Linux)" >&2; exit 1 ;;
esac
asset="agentops-${os}-${arch}"

tag="${AGENTOPS_VERSION:-}"
if [ -z "$tag" ]; then
  tag="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)"
fi
if [ -z "$tag" ]; then
  echo "Could not determine the latest release tag for ${REPO}." >&2
  exit 1
fi

url="https://github.com/${REPO}/releases/download/${tag}/${asset}"
if [ ! -d "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR" || sudo mkdir -p "$INSTALL_DIR"
fi
if [ -d "${INSTALL_DIR}/agentops" ]; then
  echo "Cannot install over a directory: ${INSTALL_DIR}/agentops" >&2
  exit 1
fi
# An explicit template: macOS mktemp ignores TMPDIR without one.
tmp="$(mktemp "${TMPDIR:-/tmp}/agentops-install.XXXXXX")"
trap 'rm -f "$tmp"' 0
echo "Downloading ${asset} (${tag})..."
curl -fSL "$url" -o "$tmp"
chmod +x "$tmp"

echo "Installing to ${INSTALL_DIR}/agentops"
if [ -w "$INSTALL_DIR" ]; then
  mv "$tmp" "${INSTALL_DIR}/agentops"
else
  sudo mv "$tmp" "${INSTALL_DIR}/agentops"
fi

echo "Installed. Run: agentops --help"

# Warn when PATH resolves `agentops` somewhere else: an older copy earlier on
# PATH would keep running, including in recorder hooks, which use PATH unless
# AGENTOPS_BIN is set.
# `-ef` compares the files themselves, so a symlink to the new binary, a
# trailing slash or a relative PATH entry (which dash reports as relative)
# does not count as another copy.
resolved="$(command -v agentops 2>/dev/null || true)"
if [ -n "$resolved" ] && [ -f "$resolved" ] && ! [ "$resolved" -ef "${INSTALL_DIR}/agentops" ]; then
  case "$resolved" in
    /*) ;;
    *) resolved="$(pwd -P)/${resolved}" ;;
  esac
  other_dir="$(dirname "$resolved")"
  # Shell-quote a path for the copy-paste commands below.
  quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
  # printf, not echo: dash's echo expands backslashes, so a path such as
  # team\tools would print with a tab and the commands would name the wrong place.
  {
    printf '\n'
    printf '%s\n' "Warning: \`agentops\` on your PATH is ${resolved}, not ${INSTALL_DIR}/agentops."
    printf '%s\n' "That copy runs instead of the one just installed, including in Claude Code recorder hooks"
    printf '%s\n' "(which use PATH unless AGENTOPS_BIN is set). To fix it, do one of:"
    printf '%s\n' "  - remove the other copy: rm $(quote "$resolved")"
    printf '%s\n' "  - put ${INSTALL_DIR} before ${other_dir} on your PATH"
    printf '%s\n' "  - reinstall there: curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | AGENTOPS_INSTALL_DIR=$(quote "$other_dir") sh"
  } >&2
fi
