#!/bin/bash
set -euo pipefail

DEFAULT_TRANSLATOR=codex # Local subscription CLI used for translation and review.
CODEX_MODEL=gpt-6-luna # Codex translate pass, mechanical tier.
CLAUDE_MODEL=sonnet # Default model for Claude.
CODEX_REVIEW_MODEL=gpt-6-luna # Default model for Codex review pass.
CLAUDE_REVIEW_MODEL=sonnet # Default model for Claude review pass.
DEFAULT_EFFORT=medium # Codex reasoning effort.
MAX_PER_CALL=100 # Maximum summed packet items per call; larger locale packets are split into parts. gpt-6-luna returns nothing for ~200-item chunks (#410, #420).
CALL_TIMEOUT=1800 # Seconds allowed for each translation or review call.
RETRY_AFTER=86400 # Seconds before retrying work that an earlier run made no progress on.

log() { printf '[translate-local] %s\n' "$*"; }
TRANSLATOR=${TRANSLATE_TRANSLATOR:-$DEFAULT_TRANSLATOR}
MODEL=${TRANSLATE_MODEL:-}
REVIEW_MODEL=${TRANSLATE_REVIEW_MODEL:-}
EFFORT=${TRANSLATE_EFFORT:-$DEFAULT_EFFORT}
BASE=main
DRY_RUN=0
RETRY=0
REVIEW=1
WORKLIST_ARGS=(--out .translate/work)
ORIGINAL_ARGS=("$@")
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --retry) RETRY=1; shift ;;
    --no-review) REVIEW=0; shift ;;
    --base) BASE=$2; shift 2 ;;
    --locale) WORKLIST_ARGS+=(--locale "$2"); shift 2 ;;
    --translator) TRANSLATOR=$2; shift 2 ;;
    --model) MODEL=$2; shift 2 ;;
    --review-model) REVIEW_MODEL=$2; shift 2 ;;
    --effort) EFFORT=$2; shift 2 ;;
    --max-per-call) MAX_PER_CALL=$2; shift 2 ;;
    *) log "unknown argument: $1"; exit 1 ;;
  esac
done
case "$TRANSLATOR" in
  codex) MODEL=${MODEL:-$CODEX_MODEL}; REVIEW_MODEL=${REVIEW_MODEL:-$CODEX_REVIEW_MODEL} ;;
  claude) MODEL=${MODEL:-$CLAUDE_MODEL}; REVIEW_MODEL=${REVIEW_MODEL:-$CLAUDE_REVIEW_MODEL} ;;
  *) log "unknown translator: $TRANSLATOR"; exit 1 ;;
esac
case "$MAX_PER_CALL" in
  ''|*[!0-9]*) log "max-per-call must be a positive integer"; exit 1 ;;
esac
if [ "$MAX_PER_CALL" -eq 0 ]; then log "max-per-call must be positive"; exit 1; fi
# Append, not prepend: wrappers earlier on the caller's PATH (the machine's gh App wrapper) must win over Homebrew.
PATH=$PATH:/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=${TRANSLATE_REPO_ROOT:-}
if [ -z "$REPO_ROOT" ]; then
  REPO_ROOT=$(dirname "$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir)")
fi
git -C "$REPO_ROOT" fetch --quiet --prune origin
if [ -z "${TRANSLATE_LOCAL_REEXEC+x}" ]; then
  UPDATE=$(mktemp)
  if git -C "$REPO_ROOT" show "origin/$BASE:scripts/translate-local.sh" >"$UPDATE" 2>/dev/null &&
      ! cmp -s "$0" "$UPDATE"; then
    TRANSLATE_LOCAL_REEXEC=1 TRANSLATE_REPO_ROOT="$REPO_ROOT" exec /bin/bash "$UPDATE" ${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"}
  fi
  rm -f "$UPDATE"
fi
mkdir -p "$REPO_ROOT/.claude"
LOCK="$REPO_ROOT/.claude/auto-translate.lock"
STATE="$REPO_ROOT/.claude/auto-translate.state"
if [ "$BASE" != main ]; then STATE="$REPO_ROOT/.claude/auto-translate.${BASE//\//-}.state"; fi
exec 9>"$LOCK"
if ! /usr/bin/lockf -s -t 0 9; then log "already running"; exit 0; fi

WT="$REPO_ROOT/.claude/worktrees/auto-translate"
if ! git -C "$REPO_ROOT" worktree list --porcelain | grep -Fxq "worktree $WT"; then
  git -C "$REPO_ROOT" worktree add --detach "$WT" "origin/$BASE"
fi
cd "$WT"
git reset --hard --quiet
git clean -fdq
rm -rf .translate
PR=$(gh pr list -R wcpos/translations --state open --base "$BASE" --label auto-translate --json number,headRefName,url --jq '.[0] // empty')
if [ -n "$PR" ]; then
  BRANCH=$(printf '%s' "$PR" | jq -r .headRefName)
  PR_NUMBER=$(printf '%s' "$PR" | jq -r .number)
  PR_URL=$(printf '%s' "$PR" | jq -r .url)
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
  if ! git merge -q --no-edit "origin/$BASE"; then
    CONFLICTS=$(git diff --name-only --diff-filter=U)
    if [ -z "$CONFLICTS" ] || printf '%s\n' "$CONFLICTS" | grep -v '\.mo$' > /dev/null; then
      git merge --abort
      log "merge failed for PR $PR_NUMBER ($PR_URL)"
      exit 1
    fi
    # .mo files are generated from .po, so their conflicts are safe to rebuild.
    MO_FILES=()
    while IFS= read -r FILE; do MO_FILES+=("$FILE"); done <<< "$CONFLICTS"
    git checkout --theirs -- "${MO_FILES[@]}"
    node scripts/generate-mo-files.js > /dev/null
    git add -- 'translations/php/*.mo'
    git commit -q --no-edit
    log "rebuilt ${#MO_FILES[@]} conflicted .mo files from the merged .po for PR $PR_NUMBER"
    if [ "$DRY_RUN" -eq 0 ]; then
      if [ "$BRANCH" = main ] || [ "$BRANCH" = "$BASE" ]; then log "refusing to push to $BRANCH"; exit 1; fi
      git push --quiet origin "$BRANCH"
    fi
  fi
else
  BRANCH="auto-translate/$(date -u +%Y%m%d-%H%M%S)"
  if [ "$BASE" != main ]; then BRANCH="auto-translate/$BASE/${BRANCH#auto-translate/}"; fi
  git checkout -q -B "$BRANCH" "origin/$BASE"
fi
if [ "$DRY_RUN" -eq 0 ]; then
  # Each run cuts a local branch; drop the ones already on the base and not checked out (both lanes share this checkout and its lock).
  PRUNED=0
  while IFS=$'\t' read -r NAME WORKTREE; do
    if [ -n "$NAME" ] && [ -z "$WORKTREE" ]; then git branch -D -q "$NAME"; PRUNED=$((PRUNED + 1)); fi
  done < <(git for-each-ref --merged "origin/$BASE" --format='%(refname:short)%09%(worktreepath)' refs/heads/auto-translate/)
  if [ "$PRUNED" -gt 0 ]; then log "pruned $PRUNED merged local branches"; fi
fi
pnpm install --frozen-lockfile --prefer-offline --silent
# A lane can lag main's scripts until sync-next merges them.
if [ -f scripts/source-hashes.js ]; then
  log "source hashes: $(node scripts/source-hashes.js)" >&2
fi
SUMMARY=$(node scripts/translation-worklist.js "${WORKLIST_ARGS[@]}")
TOTAL=$(printf '%s' "$SUMMARY" | jq -r .total)
if [ "$TOTAL" -eq 0 ]; then log "nothing to translate"; exit 0; fi
# Promote next's identical-source translations so the lanes agree and sync-next does not conflict on them.
PROMOTED=0
if [ "$BASE" = main ] && [ "$DRY_RUN" -eq 0 ]; then
  SEED_SUMMARY=$(node scripts/seed-from-lane.js --work .translate/work --ref origin/next --base "origin/$BASE" --out .translate/promote)
  if [ "$(printf '%s' "$SEED_SUMMARY" | jq -r .seeded)" -gt 0 ]; then
    node scripts/apply-translations.js --work .translate/promote/work --results .translate/promote/results --report .translate/promote-report.json > /dev/null
    PROMOTED=$(jq -r .applied .translate/promote-report.json)
    log "promoted $PROMOTED strings from next"
    SUMMARY=$(node scripts/translation-worklist.js "${WORKLIST_ARGS[@]}")
    TOTAL=$(printf '%s' "$SUMMARY" | jq -r .total)
  fi
fi
SKIP_MODEL=0
if [ "$TOTAL" -eq 0 ]; then SKIP_MODEL=1; fi
WORK_HASH=
if [ "$TOTAL" -gt 0 ]; then WORK_HASH=$(cat .translate/work/*.json | shasum -a 256 | cut -d' ' -f1); fi
if [ "$DRY_RUN" -eq 1 ]; then printf '%s\n' "$SUMMARY"; exit 0; fi
if [ "$RETRY" -eq 0 ] && [ -f "$STATE" ]; then
  read -r RECORDED < "$STATE"
  if [ "$(( $(date +%s) - RECORDED ))" -lt "$RETRY_AFTER" ] && tail -n +2 "$STATE" | grep -Fxq "$WORK_HASH"; then
    log "same work as an unsuccessful run at $(date -u -r "$RECORDED" +%Y-%m-%dT%H:%M:%SZ); skipping the model until $(date -u -r "$((RECORDED + RETRY_AFTER))" +%Y-%m-%dT%H:%M:%SZ) (pass --retry to override)"
    if [ "$PROMOTED" -eq 0 ]; then exit 0; fi
    SKIP_MODEL=1
  fi
fi

run_with_timeout() {
  local pid watchdog status=0
  set -m
  "$@" &
  pid=$!
  ( sleep "$CALL_TIMEOUT"; kill -KILL -- "-$pid" 2>/dev/null || true ) &
  watchdog=$!
  set +m
  wait "$pid" || status=$?
  kill -KILL -- "-$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  return "$status"
}
if [ "$TRANSLATOR" = codex ]; then
  COMMAND=(codex exec -m "$MODEL" -c "model_reasoning_effort=\"$EFFORT\"" -c 'approval_policy="never"' -s workspace-write -C "$WT" -o "$WT/.translate/last-message" -)
  REVIEW_COMMAND=(codex exec -m "$REVIEW_MODEL" -c "model_reasoning_effort=\"$EFFORT\"" -c 'approval_policy="never"' -s workspace-write -C "$WT" -)
else
  COMMAND=(claude -p --model "$MODEL" --permission-mode acceptEdits --allowedTools "Read,Write,Glob,Grep")
  REVIEW_COMMAND=(claude -p --model "$REVIEW_MODEL" --permission-mode acceptEdits --allowedTools "Read,Write,Glob,Grep")
fi
mkdir -p .translate/results .translate/logs
if [ "$SKIP_MODEL" -eq 0 ]; then
  node scripts/translate-chunks.js plan .translate/work .translate/parts "$MAX_PER_CALL" > .translate/chunks
else
  : > .translate/chunks
fi
CHUNK=0
REVIEW_OK=0
REVIEW_FAILED=0
while IFS= read -r PACKETS; do
  CHUNK=$((CHUNK + 1))
  cat scripts/translate-prompt.md > .translate/prompt
  for PACKET in $PACKETS; do
    NAME=$(basename "$PACKET" .json)
    printf '\n- %s -> .translate/results/%s.json\n' "$PACKET" "$NAME" >> .translate/prompt
  done
  rm -f .translate/last-message
  if ! run_with_timeout "${COMMAND[@]}" < .translate/prompt > ".translate/logs/chunk-$CHUNK.log" 2>&1; then
    log "chunk $CHUNK failed or timed out; continuing"
  fi
  # The translator sometimes prints its results without writing them; recover those before the check and review.
  if [ "$TRANSLATOR" = codex ]; then MESSAGE=.translate/last-message; else MESSAGE=".translate/logs/chunk-$CHUNK.log"; fi
  if RECOVERED=$(node scripts/recover-results.js "$MESSAGE" .translate/results $PACKETS); then
    while IFS= read -r LINE; do
      if [ -n "$LINE" ]; then log "$LINE"; fi
    done <<< "$RECOVERED"
  else
    log "result recovery failed for chunk $CHUNK; continuing"
  fi
  HAS_RESULTS=0
  for PACKET in $PACKETS; do
    NAME=$(basename "$PACKET" .json)
    if [ -f ".translate/results/$NAME.json" ]; then HAS_RESULTS=1; else log "chunk $CHUNK returned no results for $NAME"; fi
  done
  if [ "$REVIEW" -eq 1 ] && [ "$HAS_RESULTS" -eq 1 ]; then
    cat scripts/review-prompt.md > .translate/prompt
    for PACKET in $PACKETS; do
      NAME=$(basename "$PACKET" .json)
      printf '\n- %s -> .translate/results/%s.json\n' "$PACKET" "$NAME" >> .translate/prompt
    done
    if run_with_timeout "${REVIEW_COMMAND[@]}" < .translate/prompt > ".translate/logs/review-$CHUNK.log" 2>&1; then
      REVIEW_OK=$((REVIEW_OK + 1))
    else
      REVIEW_FAILED=$((REVIEW_FAILED + 1))
      log "review $CHUNK failed or timed out; continuing"
    fi
  fi
done < .translate/chunks
REVIEW_TOTAL=$((REVIEW_OK + REVIEW_FAILED))
if [ "$REVIEW_TOTAL" -eq 0 ]; then
  REVIEW_USED=skipped
elif [ "$REVIEW_OK" -eq 0 ]; then
  REVIEW_USED="skipped ($REVIEW_MODEL failed on $REVIEW_FAILED chunks)"
elif [ "$REVIEW_FAILED" -eq 0 ]; then
  REVIEW_USED=$REVIEW_MODEL
else
  REVIEW_USED="$REVIEW_MODEL on $REVIEW_OK of $REVIEW_TOTAL chunks ($REVIEW_FAILED failed)"
fi
# Keep this model run's chunk logs outside the worktree: the next poll wipes .translate before its skip check.
if [ "$SKIP_MODEL" -eq 0 ]; then
  LOG_KEEP="$REPO_ROOT/.claude/translate-logs/${BASE//\//-}"
  rm -rf "$LOG_KEEP"
  mkdir -p "$(dirname "$LOG_KEEP")"
  cp -R .translate/logs "$LOG_KEEP"
fi
APPLY_SUMMARY=$(node scripts/apply-translations.js --work .translate/work --results .translate/results --parts .translate/parts --report .translate/report.json --report-md .translate/report.md)
log "$APPLY_SUMMARY"
if [ "$SKIP_MODEL" -eq 0 ] || [ "$TOTAL" -eq 0 ]; then
  REMAINING_SUMMARY=$(node scripts/translation-worklist.js "${WORKLIST_ARGS[@]}" --out .translate/remaining)
  REMAINING_HASH=
  if [ "$(printf '%s' "$REMAINING_SUMMARY" | jq -r .total)" -gt 0 ]; then
    REMAINING_HASH=$(cat .translate/remaining/*.json | shasum -a 256 | cut -d' ' -f1)
  fi
  # Back off only when nothing changed; a run that made progress clears the state so its leftover gets one retry on the next poll.
  if [ -n "$REMAINING_HASH" ] && [ "$REMAINING_HASH" = "$WORK_HASH" ]; then
    printf '%s\n' "$(date +%s)" "$WORK_HASH" > "$STATE"
  else
    rm -f "$STATE"
  fi
fi
if [ -z "$(git status --porcelain -- translations)" ]; then log "no translations accepted"; exit 1; fi
node scripts/cleanup-stale-keys.js > .translate/cleanup.log
log "$(tail -n 1 .translate/cleanup.log)"
if ! node scripts/validate-translations.js; then
  log "validation failed; worktree left at $WT"
  exit 1
fi
APPLIED=$(jq -r .applied .translate/report.json)
APPLIED=$((APPLIED + PROMOTED))
REPORTS=(.translate/report.json)
if [ -f .translate/promote-report.json ]; then REPORTS+=(.translate/promote-report.json); fi
LOCALES=$(jq -sr '[.[].files_written[] | split("/")[2]] | unique | join(", ")' "${REPORTS[@]}")
N_LOCALES=$(jq -s '[.[].files_written[] | split("/")[2]] | unique | length' "${REPORTS[@]}")
{
  if [ "$PROMOTED" -gt 0 ]; then printf 'Promoted %s strings from next (identical English source).\n\n' "$PROMOTED"; fi
  printf 'Applied %s strings for %s locales (%s); translator: %s (%s); review: %s.\n\n' "$APPLIED" "$N_LOCALES" "$LOCALES" "$TRANSLATOR" "$MODEL" "$REVIEW_USED"
  cat .translate/report.md
  printf '\n'
  node scripts/check-translation-quality.js --changed-since "origin/$BASE" --markdown
  printf '\n~~~\n'
  node scripts/check-completeness.js --warn-only | grep -E '^(Errors:|Warnings:)'
  printf '~~~\n\nGenerated by scripts/translate-local.sh on %s at %s.\n' "$(hostname)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > .translate/pr-body.md
# The PR can merge while the model runs: GitHub then deletes its branch, and a push would recreate it and strand this pass (#503, #504).
if [ -n "$PR" ]; then
  PR_STATE=$(gh pr view "$PR_NUMBER" -R wcpos/translations --json state --jq .state)
  if [ "$PR_STATE" != OPEN ]; then
    log "PR $PR_NUMBER is $PR_STATE; dropping this pass, the next poll starts from origin/$BASE"
    rm -f "$STATE"
    exit 0
  fi
fi
git add translations source
git commit -m "chore(i18n): translate $APPLIED strings for $N_LOCALES locales"
if [ "$BRANCH" = main ] || [ "$BRANCH" = "$BASE" ]; then log "refusing to push to $BRANCH"; exit 1; fi
git push --quiet -u origin "$BRANCH"
if [ -n "$PR" ]; then
  gh pr comment "$PR_NUMBER" --body-file .translate/pr-body.md > /dev/null
else
  gh label create auto-translate --color 1d76db --description "Automated local translation run" 2>/dev/null || true
  TITLE="chore(i18n): automated translations $(date -u +%Y-%m-%d)"
  if [ "$BASE" != main ]; then TITLE="$TITLE ($BASE)"; fi
  PR_URL=$(gh pr create -R wcpos/translations --base "$BASE" --head "$BRANCH" --label auto-translate --title "$TITLE" --body-file .translate/pr-body.md)
fi
log "$PR_URL"
exit 0
