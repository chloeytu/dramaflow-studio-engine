#!/bin/zsh

set -euo pipefail

task_port="$1"
npm_task="$2"
project_dir="/Users/chloey/.dramaflow-workspace"

# Let an already-running interactive development session finish naturally.
# Once its port is released, this LaunchAgent takes ownership of the service.
while /usr/sbin/lsof -nP -iTCP:"${task_port}" -sTCP:LISTEN >/dev/null 2>&1; do
  /bin/sleep 5
done

cd "${project_dir}"
exec /opt/homebrew/bin/npm run "${npm_task}"
