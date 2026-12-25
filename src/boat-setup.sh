#!/usr/bin/env bash
# The setup of a boat snapshot when pstack.config.ts names none (vm-ops.ts snapshot), run once on a fresh VM
# from boat's image. pstack's snapshot copies into ~/job this script and a git bundle of main, and passes this
# clone's git identity and the config's checkout. It installs what a card job needs, each only when the VM's
# PATH lacks it:
#   - git, jq and curl, from the image's packages;
#   - Claude Code, Codex and agy, the hosts a card's builder and reviewer run, into ~/.local/bin;
#   - Tailscale, without joining: a job that reaches a login hub through it joins with a key sent then;
# then clones main into ~/<checkout>, sets the git identity and empties ~/job, and pstack saves the VM as the
# snapshot.
#
#   GIT_NAME=… GIT_EMAIL=… PSTACK_CHECKOUT=… bash ~/job/setup.sh
set -euo pipefail
: "${GIT_NAME:?}" "${GIT_EMAIL:?}" "${PSTACK_CHECKOUT:?}"
job="$HOME/job"
bin="$HOME/.local/bin"
export PATH="$bin:$HOME/.bun/bin:$PATH"
mkdir -p "$bin"

step() { printf '\n== %s\n' "$*"; }
has() { command -v "$1" > /dev/null; }

step "git, jq and curl"
missing=()
for tool in git jq curl; do has "$tool" || missing+=("$tool"); done
if [ "${#missing[@]}" -gt 0 ]; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -yqq "${missing[@]}"
fi

step "Claude Code"
has claude || curl -fsSL https://claude.ai/install.sh | bash

step "Codex"
has codex || npm install -g --prefix "$HOME/.local" @openai/codex

step "agy"
if ! has agy; then
  case "$(uname -m)" in
    x86_64) agy=linux_amd64 ;;
    aarch64 | arm64) agy=linux_arm64 ;;
    *) echo "no agy for $(uname -m)" >&2; exit 1 ;;
  esac
  manifest=$(curl -fsSL "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/$agy.json")
  curl -fsSL -o "$job/agy.tar.gz" "$(jq -r .url <<< "$manifest")"
  echo "$(jq -r .sha512 <<< "$manifest")  $job/agy.tar.gz" | sha512sum -c --quiet -
  tar -xzf "$job/agy.tar.gz" -C "$job" antigravity
  install -m 755 "$job/antigravity" "$bin/agy"
fi

step "Tailscale"
has tailscale || curl -fsSL https://tailscale.com/install.sh | sh

step "$PSTACK_CHECKOUT from main"
rm -rf "${HOME:?}/$PSTACK_CHECKOUT"
git clone -q --branch main "$job/repo.bundle" "$HOME/$PSTACK_CHECKOUT"
git -C "$HOME/$PSTACK_CHECKOUT" remote remove origin
git config --global user.name "$GIT_NAME"
git config --global user.email "$GIT_EMAIL"

step "done"
find "$job" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
