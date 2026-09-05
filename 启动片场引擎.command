#!/bin/zsh
set -e
WORKFLOW_ROOT="${0:A:h}"
cd "$WORKFLOW_ROOT"

export DRAMAFLOW_WORKFLOW_ROOT="$WORKFLOW_ROOT"
export DRAMAFLOW_TASKBOARD_EMBEDDED="${DRAMAFLOW_TASKBOARD_EMBEDDED:-readonly}"

if [[ -f "$WORKFLOW_ROOT/.migration/USE_PORTABLE_DATA" ]]; then
  export DRAMAFLOW_DATA_DIR="$WORKFLOW_ROOT/_迁移数据包/app-data/DramaFlow"
  export DRAMAFLOW_RESOURCE_ROOT="$WORKFLOW_ROOT/_迁移数据包/资源库"
fi

if [[ -f "$WORKFLOW_ROOT/.migration/SAFE_MODE" ]]; then
  export DRAMAFLOW_MIGRATION_SAFE_MODE=1
  print "片场引擎正以【迁移安全模式】启动：可以检查资源和登录，但不会提交或轮询生成任务。"
  print "完成登录后，请双击“新电脑-完成登录并解锁片场.command”。"
fi

npm run dev
