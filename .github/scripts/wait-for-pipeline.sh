#!/usr/bin/env bash
# Wait until the site pipeline is idle: no Toast sync, Pages deploy or
# post-deploy verify run queued or in progress. Used by the daily audit after it
# dispatches a fix, so the re-check looks at the finished result.
#
# A sync dispatches the deploy, and the deploy dispatches the verify, each
# before it finishes, so the pipeline never looks idle between steps. Two idle
# reads in a row are required anyway, because the runs API can lag a dispatch
# by a few seconds.
#
# Needs GH_TOKEN and REPO. Gives up after MAX_WAIT_SECONDS (default 1500) and
# exits 0 either way: the re-audit that follows reports what it finds.
set -uo pipefail
MAX=${MAX_WAIT_SECONDS:-1500}
start=$(date +%s)
idle=0
sleep 20
while :; do
  busy=0
  for wf in toast-sync.yml pages.yml post-deploy-verify.yml; do
    for st in queued in_progress waiting requested pending; do
      n=$(gh api "repos/$REPO/actions/workflows/$wf/runs?status=$st&per_page=1" --jq .total_count 2>/dev/null || echo 0)
      busy=$((busy + n))
    done
  done
  if [ "$busy" -eq 0 ]; then
    idle=$((idle + 1))
    [ "$idle" -ge 2 ] && { echo "Pipeline idle."; exit 0; }
  else
    idle=0
    echo "Waiting on $busy run(s)..."
  fi
  if [ $(( $(date +%s) - start )) -ge "$MAX" ]; then
    echo "::warning::Pipeline still busy after ${MAX}s; re-auditing anyway."
    exit 0
  fi
  sleep 30
done
