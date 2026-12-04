#!/bin/sh
# Create a fresh P6 fixture repository at $1 from ./files.
# Author, committer and dates are fixed, so the start commit SHA is the same on every machine and every run.
set -eu
dest="$1"
src="$(cd "$(dirname "$0")" && pwd)/files"
if [ -e "$dest" ]; then echo "refusing to overwrite $dest" >&2; exit 1; fi
mkdir -p "$dest"
cp -R "$src/." "$dest/"
cd "$dest"
git init -q -b main
git add -A
GIT_AUTHOR_NAME=p6-fixture GIT_AUTHOR_EMAIL=p6-fixture@example.invalid \
GIT_COMMITTER_NAME=p6-fixture GIT_COMMITTER_EMAIL=p6-fixture@example.invalid \
GIT_AUTHOR_DATE='2026-12-05T00:00:00+0000' GIT_COMMITTER_DATE='2026-12-05T00:00:00+0000' \
  git -c commit.gpgsign=false commit -q -m 'chore: p6 fixture start'
git rev-parse HEAD
