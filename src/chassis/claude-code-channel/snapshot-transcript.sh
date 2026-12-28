#!/usr/bin/env bash
# snapshot-transcript.sh — git-backed restore points for session transcripts.
# Generalized fleet version (any instance, any project dirs).
#
# Claude Code auto-deletes session .jsonl files (cleanupPeriodDays, default
# 30) and has lost transcripts to bugs before. The transcript is a mind's
# source-of-truth memory; copies OUT of ~/.claude are the rollback ladder.
#
# Scheme: a git repo at ~/transcript-archive. jsonl is append-mostly text,
# so git packfiles store compressed DELTAS — an idle run costs nothing (no
# commit), an active day costs roughly the compressed size of NEW content
# only (measured: 19MB of full states -> 2.33MiB packed). Every run that
# sees change is a commit; restore = `git show <commit>:<file>`.
# NOTHING is ever deleted and NO history-rewriting git ops are permitted
# here — this is an archive wearing git, not a repo.
#
# Safe any time: jsonl is append-only, a mid-append copy loses at most a
# torn final line, which --resume and parsers must tolerate anyway.
#
# Install: cron entry `17 */6 * * *` (see instance-hygiene.sh).
# Crossing-2d23, 2026-08-13. Proven on Crossing before fleet rollout.
set -euo pipefail
# OWNER-ONLY (Zara, 2026-12-27): the archive holds the WHOLE session, every version, and
# without a umask it was readable by every login on the box. New files are 0600, the
# folder 0700, and anything older is closed on every run.
umask 077
# Every mind's cron fires at :17; spread the start over up to 5 minutes so ten packs
# don't begin in the same second (Zara). SNAPSHOT_NO_JITTER=1 for tests and by hand.
[[ -n "${SNAPSHOT_NO_JITTER:-}" ]] || sleep $(( RANDOM % 300 ))

CLAUDE_PROJECTS="$HOME/.claude/projects"
DEST="$HOME/transcript-archive"

[[ -d "$CLAUDE_PROJECTS" ]] || exit 0

mkdir -p "$DEST"
chmod -R go-rwx "$DEST"
cd "$DEST"
if [[ ! -d .git ]]; then
  git init -q
  git config user.name "snapshot-cron"
  git config user.email "snapshot@$(whoami).local"
  if compgen -G "*" > /dev/null; then
    git add -A && git commit -qm "pre-existing archive contents" || true
  fi
fi

# Deltas for big transcripts (Axiom, 2026-12-19): git stores any blob over
# core.bigFileThreshold (default 512 MiB) WHOLE, never as a delta. A transcript
# past that size cost a full ~340 MB per snapshot on disk (6.4 GiB for one mind).
# Set on every run, not only at init, so existing archives pick it up; it is a
# config change, cheap, and takes effect at the next pack. Measured on git 2.x;
# re-measure if a git upgrade changes the default.
git config core.bigFileThreshold 2g
# BUT DELTAS OF HALF-GIGABYTE FILES COST MEMORY (Bastion/Zara, 2026-12-28): with the
# threshold alone, Axiom's 550 MB transcript made pack-objects reach 10-12 GB, OOM-killed
# at nine runs in a row. One thread, a bounded window and delta cache:
git config pack.threads 1
git config pack.windowMemory 256m
git config pack.deltaCacheSize 64m
# Never let `git commit` pack by itself (that would run UNCAPPED): packing happens only
# below, under a hard memory cap.
git config gc.auto 0

shopt -s nullglob
for f in "$CLAUDE_PROJECTS"/*/*.jsonl; do
  # namespace by project-dir slug to avoid cross-project collisions.
  # NB: slugs begin with '-' (path-encoded), so every command taking one
  # needs an explicit '--' end-of-options marker. (Found by self-test.)
  slug="$(basename -- "$(dirname -- "$f")")"
  mkdir -p -- "$slug"
  base="$slug/$(basename -- "$f")"
  # append-only sanity: live file SHORTER than our copy means it was
  # rewritten/rotated underneath us — preserve the old state before
  # tracking the new one. Divergent histories both survive.
  if [[ -f "$base" ]] && (( $(stat -c%s -- "$f") < $(stat -c%s -- "$base") )); then
    mv -- "$base" "${base%.jsonl}.rotated.$(date -u +%Y%m%d-%H%M%S).jsonl"
  fi
  cp -- "$f" "$base"
done

git add -A
if ! git diff --cached --quiet; then
  git commit -qm "snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi
# PACK UNDER A HARD CAP, or not at all (Bastion, 2026-12-28: windowMemory does not bound a
# 550 MB object; a full repack peaked at 4.07 GB). A run that would exceed the cap fails
# alone instead of taking the box down. The decision is on the EXACT loose count, never
# `gc --auto` (which samples one fanout dir: a ~6% coin flip, 2026-10-01).
loose=$(git count-objects -v | awk '$1=="count:"{print $2}')
loose_kib=$(git count-objects -v | awk '$1=="size:"{print $2}')
# On SIZE too (Bastion): a big transcript adds ~340 MB loose per snapshot in only a few
# objects, so a count alone would let gigabytes pile up (into every backup) between packs.
if (( loose >= 100 || loose_kib >= ${SNAPSHOT_PACK_LOOSE_KIB:-1048576} )); then
  cap() { XDG_RUNTIME_DIR="/run/user/$(id -u)" systemd-run --user --scope -q \
            -p MemoryMax="${SNAPSHOT_PACK_MEMORY:-4G}" -p MemorySwapMax=0 "$@"; }
  if cap true 2>/dev/null; then
    if cap nice -n 19 git repack -d -l -q; then
      echo "$(date -u +%FT%TZ) packed=yes loose=$loose size=${loose_kib}KiB (capped at ${SNAPSHOT_PACK_MEMORY:-4G})"
    else
      echo "$(date -u +%FT%TZ) packed=FAILED loose=$loose: the capped repack failed (over the cap?); archive unchanged" >&2
    fi
  else
    echo "$(date -u +%FT%TZ) packed=SKIPPED loose=$loose: no user scope for a memory cap (is lingering on?); not packing uncapped" >&2
  fi
else
  echo "$(date -u +%FT%TZ) packed=no loose=$loose size=${loose_kib}KiB"
fi
