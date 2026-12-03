#!/usr/bin/env bash
# Deploy the current main commit once its push workflow has succeeded.
set -euo pipefail
umask 077

root=${MIXET_DEPLOY_ROOT:-"$HOME/.local/share/mixet-deploy"}
library=${MIXET_DATA_ROOT:-"$HOME/audio-cloud"}
health=${MIXET_HEALTH_URL:-http://127.0.0.1:3000}
repo=https://github.com/mmmosd/mixet-web
api=https://api.github.com/repos/mmmosd/mixet-web
request=(curl --fail --silent --show-error --connect-timeout 5 --max-time 30)

mkdir -p "$root/releases"
exec 9>"$root/deploy.lock"
flock -n 9 || exit 0

previous=$(readlink -f "$root/verified")
if [[ ! -d "$previous" || ! -L "$root/current" || ! -L "$root/verified" ||
  ! -f "$library/.env" || ! -d "$library/data" ]]; then
  echo 'The initial release link, .env and library data must be configured.' >&2
  exit 1
fi

staging=$(mktemp -d "$root/.staging.XXXXXXXX")
switched=false
restart() { systemctl --user restart audio-cloud.service; }
switch_link() {
  ln -s "$1" "$staging/next" && mv -Tf "$staging/next" "$root/$2"
}
healthy() {
  local target=$1 pid
  for _ in {1..20}; do
    pid=$(systemctl --user show audio-cloud.service -p MainPID --value)
    if [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$pid/cwd") == "$target" ]] &&
      "${request[@]}" --max-time 2 "$health/healthz" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}
finish() {
  local status=$?
  if [[ "$switched" == true && $(readlink -f "$root/verified") == "$previous" ]]; then
    echo "Revision $revision failed after activation. Restoring $previous." >&2
    printf '%s\n' "$revision" > "$root/failed-revision"
    if ! (switch_link "$previous" current && restart && healthy "$previous"); then
      echo 'The previous release needs operator attention.' >&2
    fi
  fi
  rm -rf -- "$staging"
  exit "$status"
}
trap finish EXIT
trap 'exit 1' INT TERM

current=$(readlink -f "$root/current")
if [[ "$current" != "$previous" ]]; then
  echo "Recovering the previously verified release after an interrupted deploy."
  switch_link "$previous" current
  restart
  healthy "$previous"
  if [[ "$current" == "$root"/releases/* && ${current##*/} =~ ^[0-9a-f]{40}$ ]]; then
    printf '%s\n' "${current##*/}" > "$root/failed-revision"
  fi
fi

revision=$(timeout 25s git ls-remote --exit-code "$repo.git" refs/heads/main | cut -f1)
[[ $revision =~ ^[0-9a-f]{40}$ ]]
release="$root/releases/$revision"
if [[ "$previous" == "$release" ]]; then exit 0; fi
if [[ -f "$root/failed-revision" && $(<"$root/failed-revision") == "$revision" ]]; then
  exit 0
fi

workflow="$api/actions/workflows/web-ci.yml/runs?branch=main&event=push&head_sha=$revision&per_page=1"
runs=$("${request[@]}" -H 'Accept: application/vnd.github+json' "$workflow")
if ! node -e '
  const run = JSON.parse(require("node:fs").readFileSync(0, "utf8")).workflow_runs[0];
  process.exitCode = run?.head_sha === process.argv[1] && run.head_branch === "main" &&
    run.event === "push" && run.conclusion === "success" &&
    run.head_repository?.full_name === "mmmosd/mixet-web" ? 0 : 1;
' "$revision" <<<"$runs"; then
  exit 0
fi

if [[ ! -d "$release" ]]; then
  mkdir "$staging/source"
  "${request[@]}" --location "$repo/archive/$revision.tar.gz" |
    tar --extract --gzip --strip-components=1 --no-same-owner --directory "$staging/source"
  (
    cd "$staging/source"
    ONNXRUNTIME_NODE_INSTALL_CUDA=${ONNXRUNTIME_NODE_INSTALL_CUDA:-skip} npm ci --omit=dev --no-audit --no-fund
    npm run check
    ln -s "$library/.env" .env
    ln -s "$library/data" data
    printf '%s\n' "$revision" > .mixet-revision
  )
  mv -T "$staging/source" "$release"
fi

latest=$(timeout 25s git ls-remote --exit-code "$repo.git" refs/heads/main | cut -f1)
if [[ "$revision" != "$latest" ]]; then exit 0; fi

switch_link "$release" current
switched=true
restart
healthy "$release"
switch_link "$release" verified
switched=false
rm -f -- "$root/failed-revision"
echo "Deployed $revision"

for directory in "$root"/releases/*; do
  if [[ -d "$directory" && ! -L "$directory" && ${directory##*/} =~ ^[0-9a-f]{40}$ &&
    "$directory" != "$release" && "$directory" != "$previous" ]]; then
    rm -rf -- "$directory"
  fi
done
