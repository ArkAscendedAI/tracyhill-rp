#!/usr/bin/env bash
# Installs one release of the coding-agent service into an instance folder and
# points the folder's `current` link at it. It does not restart the service.
#
#   release.sh <instance-folder> <package.tar> <release-name> [--no-install]
#
# <package.tar> holds the package's files at its root, for example
#   git archive -o /tmp/coding-agent.tar <commit>:tools/coding-agent-service
# <release-name> names the release folder (a commit hash is the usual name).
# --no-install skips `npm ci`: an instance that serves only the Codex panel
# needs no dependencies.
#
# Run it as the user the instance runs as. The instance folder, its data/ and
# certs/ are created owner-only when missing.
#
# Old releases are pruned. Kept: the three made current most recently (the order
# is recorded in <instance-folder>/release-order, oldest first), the release
# `current` named before this run (the rollback target), the new one, and every
# release a process of this user runs from (its working folder, read from /proc
# before the link moves). RUNNING_RELEASE may name more releases to keep,
# separated by spaces.
set -euo pipefail

usage() { echo "usage: release.sh <instance-folder> <package.tar> <release-name> [--no-install]" >&2; exit 2; }
[[ $# -ge 3 && $# -le 4 ]] || usage
root=$1 tarball=$2 name=$3 install=1
if [[ $# -eq 4 ]]; then [[ $4 == --no-install ]] || usage; install=0; fi
[[ $name =~ ^[A-Za-z0-9._-]+$ ]] || { echo "release.sh: release name must be letters, digits, dots, dashes or underscores" >&2; exit 2; }
[[ -r $tarball ]] || { echo "release.sh: cannot read $tarball" >&2; exit 1; }

# The release folders a process of this user runs from.
running_releases() {
  local releases_real link target
  releases_real=$(cd "$root/releases" && pwd -P) || return 0
  for link in /proc/[0-9]*/cwd; do
    target=$(readlink "$link" 2>/dev/null) || continue
    target=${target% (deleted)}
    case $target in
      "$releases_real"/*) target=${target#"$releases_real"/}; echo "${target%%/*}" ;;
    esac
  done | sort -u
}

# Moves the release to the end of release-order, seeding the file from the
# installed releases' install stamps the first time.
record_order() {
  local order=$root/release-order dir
  if [[ ! -f $order ]]; then
    for dir in "$root"/releases/*/; do
      dir=${dir%/}
      [[ -f $dir/.complete ]] && printf '%s %s\n' "$(head -n 1 "$dir/.complete")" "${dir##*/}"
    done | sort | awk '{ print $2 }' > "$order.next"
    mv "$order.next" "$order"
  fi
  { grep -vxF -- "$1" "$order" || true; echo "$1"; } > "$order.next"
  mv "$order.next" "$order"
}

# Removes every release folder outside the keep set (the arguments plus the
# three newest in release-order).
prune_releases() {
  local order=$root/release-order dir keep k
  local -a kept=("$@")
  mapfile -t -O "${#kept[@]}" kept < <(tail -n 3 "$order")
  for dir in "$root"/releases/*/; do
    dir=${dir%/}; dir=${dir##*/}
    keep=0
    for k in "${kept[@]}"; do [[ -n $k && $k == "$dir" ]] && { keep=1; break; }; done
    (( keep )) && continue
    rm -rf "${root:?}/releases/$dir"
    { grep -vxF -- "$dir" "$order" || true; } > "$order.next"
    mv "$order.next" "$order"
    echo "removed old release $dir"
  done
}

umask 077
shopt -s nullglob
mkdir -p "$root/releases" "$root/data" "$root/certs"
chmod 700 "$root" "$root/data" "$root/certs"
release="$root/releases/$name"

# What is in use, read before anything moves.
previous=""
[[ -L $root/current ]] && previous=$(basename "$(readlink "$root/current")")
mapfile -t running < <(running_releases)
read -r -a running_extra <<< "${RUNNING_RELEASE:-}"

if [[ -e $release/.complete ]]; then
  echo "release $name is already installed"
else
  rm -rf "$release"
  staging=$(mktemp -d "$root/releases/.incoming-XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -x -f "$tarball" -C "$staging"
  [[ -f $staging/server.js && -f $staging/package.json ]] || { echo "release.sh: $tarball does not hold the package (no server.js)" >&2; exit 1; }
  if (( install )); then
    (cd "$staging" && npm ci --omit=dev --no-audit --no-fund --no-update-notifier)
  fi
  chmod 755 "$staging/bin/"*.sh 2>/dev/null || true
  date -u +%Y-%m-%dT%H:%M:%SZ > "$staging/.complete"
  mv "$staging" "$release"
  trap - EXIT
fi

# Switch `current` atomically: a new link beside it, renamed over it.
ln -sfn "releases/$name" "$root/current.next"
mv -T "$root/current.next" "$root/current"
echo "current -> releases/$name"
record_order "$name"

prune_releases "$name" "$previous" "${running[@]}" "${running_extra[@]}"
