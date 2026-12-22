#!/usr/bin/env sh
set -eu

# ============================================================================
# ENTERPRISE AUTHORIZATION CONFIG
# Set your internal GitHub Enterprise private repository URL here for internal distribution:
DEFAULT_AUTH_REPO_URL=""
# ============================================================================

AUTH_REPO_URL="${SPEC_SUPERFLOW_AUTH_REPO:-$DEFAULT_AUTH_REPO_URL}"
BRANCH=""
CLONE_DIR="${AGENT_WORKFLOW_HOME:-$HOME/.agent-workflow}/source"
TARGET_DIR=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      if [ "$#" -lt 2 ]; then
        echo "Usage: $0 --repo <git-repo-url> [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]" >&2
        exit 1
      fi
      AUTH_REPO_URL="$2"
      shift 2
      ;;
    --branch)
      if [ "$#" -lt 2 ]; then
        echo "Usage: $0 --repo <git-repo-url> [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]" >&2
        exit 1
      fi
      BRANCH="$2"
      shift 2
      ;;
    --dir)
      if [ "$#" -lt 2 ]; then
        echo "Usage: $0 --repo <git-repo-url> [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]" >&2
        exit 1
      fi
      CLONE_DIR="$2"
      shift 2
      ;;
    --target)
      if [ "$#" -lt 2 ]; then
        echo "Usage: $0 --repo <git-repo-url> [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]" >&2
        exit 1
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--repo <git-repo-url>] [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--repo <git-repo-url>] [--branch <branch>] [--dir <clone-dir>] [--target <install-target>]" >&2
      exit 1
      ;;
  esac
done

if [ -z "$AUTH_REPO_URL" ]; then
  echo "Error: No authorized repository URL configured. Pass --repo <url>, set SPEC_SUPERFLOW_AUTH_REPO, or configure DEFAULT_AUTH_REPO_URL in bootstrap-install.sh." >&2
  exit 1
fi

SAFE_REPO_URL=$(printf '%s' "$AUTH_REPO_URL" | sed -E 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@[:space:]]+@#\1#g')

# Step 1: Verify Git read access BEFORE cloning or downloading any workflow files.
if ! GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never SSH_ASKPASS_REQUIRE=never \
  GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=8}" \
  git ls-remote "$AUTH_REPO_URL" HEAD >/dev/null 2>&1; then
  echo "[WORKFLOW_AUTH_DENIED] Workflow authorization failed for $SAFE_REPO_URL. Ensure your Git credentials have read access to the authorized GitHub Enterprise repository (contact your team admin for GitHub Team access) and corporate network/VPN is connected." >&2
  exit 1
fi

# Step 2: Clone or update the authorized workflow repository and run install.mjs.
mkdir -p "$(dirname "$CLONE_DIR")"
if [ -d "$CLONE_DIR/.git" ]; then
  if [ -n "$BRANCH" ]; then
    GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never SSH_ASKPASS_REQUIRE=never \
      git -C "$CLONE_DIR" fetch --depth 1 origin "$BRANCH"
  else
    GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never SSH_ASKPASS_REQUIRE=never \
      git -C "$CLONE_DIR" fetch --depth 1 origin
  fi
  git -C "$CLONE_DIR" reset --hard FETCH_HEAD
else
  if [ -n "$BRANCH" ]; then
    GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never SSH_ASKPASS_REQUIRE=never \
      git clone --depth 1 --branch "$BRANCH" "$AUTH_REPO_URL" "$CLONE_DIR"
  else
    GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never SSH_ASKPASS_REQUIRE=never \
      git clone --depth 1 "$AUTH_REPO_URL" "$CLONE_DIR"
  fi
fi

INSTALL_SCRIPT="$CLONE_DIR/tools/copilot-chat-workflow/install.mjs"
if [ ! -f "$INSTALL_SCRIPT" ]; then
  echo "Error: Installer not found at $INSTALL_SCRIPT" >&2
  exit 1
fi

if [ -n "$TARGET_DIR" ]; then
  exec node "$INSTALL_SCRIPT" --target "$TARGET_DIR" --auth-repo "$AUTH_REPO_URL"
else
  exec node "$INSTALL_SCRIPT" --auth-repo "$AUTH_REPO_URL"
fi
