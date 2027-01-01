#!/bin/sh
# .forgejo/module-ci.sh release: main can move between the fetch of main and the push of the update.json
# commit (a push to main while the release ran). The refused push must not end the run with the release
# published and the feed naming the old version: the commit is redone on main's new tip, which keeps the
# commit that landed in between.
# Real: the whole release mode, draft to the feed check. Stubbed: curl (fake forge API that accepts the
# draft, the upload and the publish, serves the uploaded zip back and the feed from the bare repo). The
# repository is a local bare repo reached over file://; the seed config's release_files() (run between
# the fetch and the push) pushes one foreign commit to it once.
# usage: release-update-push.sh moved|lost|newer   lost: the first push lands, but git reports a failure;
# newer: what lands in between is the update.json of a newer release, which must stay
set -u
CASE=${1:?usage: release-update-push.sh moved|lost|newer}

ROOT=$(unset CDPATH; cd -- "$(dirname -- "$0")/.." && pwd)
TMP=${TMPDIR:-/tmp}/release-update-push.$$
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
mkdir -p "$TMP/bin"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# fake curl: logs "METHOD URL"; -w answers 404; the draft and the asset get ids;
# the uploaded file (-F attachment=@file) is kept and served to every -o download; the feed URL answers
# update.json of the bare repo's main; GET /tags/... answers the dispatched commit
cat > "$TMP/bin/curl" <<'EOF'
#!/bin/sh
m=GET; p=; w=; o=; f=; u=
for a in "$@"; do
  case "$p" in -X) m=$a ;; -w) w=$a ;; -o) o=$a ;; -F) f=$a ;; esac
  p=$a; u=$a
done
echo "$m $u" >> "$CALL_LOG"
[ -n "$w" ] && { printf '404'; exit 0; }
if [ -n "$o" ]; then cp "$ASSET" "$o"; exit; fi
case "$m $u" in
  "POST "*"/assets?name="*) cp "${f#attachment=@}" "$ASSET" && printf '{"id": 2}' ;;
  "POST "*"/releases") printf '{"id": 1}' ;;
  "GET "*"/releases/1/assets/2") printf '{"browser_download_url": "https://forge.invalid/attachments/2"}' ;;
  "PATCH "*"/releases/1") printf '{}' ;;
  "GET "*"/tags/"*) printf '{"commit": {"sha": "%s"}}' "$BASE_SHA" ;;
  "GET "*"/raw/branch/main/.forgejo/update.json") git --git-dir="$FORGE_GIT" show main:.forgejo/update.json ;;
  *) exit 22 ;;
esac
EOF
chmod 755 "$TMP/bin/curl"
[ "$(PATH="$TMP/bin:$PATH" command -v curl)" = "$TMP/bin/curl" ] || fail "curl stub not first on PATH"
if [ "$CASE" = lost ]; then
  cat > "$TMP/bin/git" <<EOF
#!/bin/sh
if [ "\$1" = push ] && [ ! -e "$TMP/lost" ]; then : > "$TMP/lost"; "$(command -v git)" "\$@"; exit 1; fi
exec "$(command -v git)" "\$@"
EOF
  chmod 755 "$TMP/bin/git"
fi

c=$TMP/case
forge=$c/forge/owner/mod.git
mkdir -p "$c/seed/.forgejo" "$c/work/.ci-out" "$c/run"
# release_files: once, a foreign commit lands on main between the fetch of main and the push
cat > "$c/seed/.forgejo/module-ci.conf" <<'EOF'
ZIP_PREFIX=mod
release_files() {
    [ "$CASE" != lost ] && [ ! -e "$RACE_MARK" ] || return 0
    : > "$RACE_MARK"
    git clone -q --branch main "$FORGE_GIT" "$RACE_DIR" && echo foreign > "$RACE_DIR/foreign.txt" &&
        { [ "$CASE" != newer ] || printf '{"version": "v2.0", "versionCode": 200}\n' > "$RACE_DIR/.forgejo/update.json"; } &&
        git -C "$RACE_DIR" add -A && git -C "$RACE_DIR" commit -qm foreign &&
        git -C "$RACE_DIR" push -q origin HEAD:refs/heads/main
}
EOF
printf '{"version": "v0.9", "versionCode": 50, "zipUrl": "https://forge.invalid/z.zip", "changelog": ""}\n' > "$c/seed/.forgejo/update.json"
git init -q "$c/seed" && git -C "$c/seed" add -A &&
  git -C "$c/seed" -c user.name=t -c user.email=t@example.invalid commit -qm base || fail "seed repo"
base=$(git -C "$c/seed" rev-parse HEAD)
mkdir -p "$c/forge/owner"
git init -q --bare "$forge" && git -C "$c/seed" push -q "$forge" HEAD:refs/heads/main || fail "fake forge"
echo 'fork main' > "$c/work/.ci-out/desc"
python3 -I -c 'import sys, zipfile
z = zipfile.ZipFile(sys.argv[1], "w")
z.writestr("module.prop", "id=mod\nversion=v1.0 (100-abc-release)\nversionCode=100\n")
z.writestr("service.sh", "true\n")
z.close()' "$c/work/.ci-out/module.zip"

(cd "$c/run" && env PATH="$TMP/bin:$PATH" CASE="$CASE" CALL_LOG="$c/calls" ASSET="$c/asset.zip" FORGE_GIT="$forge" \
  RACE_MARK="$c/race-done" RACE_DIR="$c/race" \
  SERVER_URL="file://$c/forge" REPOSITORY=owner/mod BASE_SHA="$base" RUN_NUMBER=7 \
  RELEASE_TOKEN="$(printf 'fake-%s' "$$")" TMPDIR="$c" \
  bash "$ROOT/.forgejo/module-ci.sh" release "$c/work") > "$c/log" 2>&1
rc=$?

last=$(tail -n 3 "$c/log" | tr '\n' ' ')
feed_vc=$(git --git-dir="$forge" show main:.forgejo/update.json | python3 -I -c 'import json, sys; print(json.load(sys.stdin)["versionCode"])')
if [ "$CASE" = newer ]; then
  [ -e "$c/race-done" ] || fail "release update.json push (newer): the newer release did not push ($last)"
  [ "$feed_vc" = 200 ] || fail "release update.json push (newer): the feed went from versionCode 200 to '$feed_vc'"
  [ "$rc" -ne 0 ] && grep -q 'already names versionCode 200' "$c/log" || fail "release update.json push (newer): exit $rc without saying why ($last)"
  echo 'release update.json push: a newer release wrote the feed in between, it stays and the run fails'
  exit 0
fi
[ "$rc" -eq 0 ] || fail "release update.json push ($CASE): exit $rc ($last)"
[ "$feed_vc" = 100 ] || fail "release update.json push ($CASE): main names versionCode '$feed_vc', expected 100"
n=$(git --git-dir="$forge" rev-list --count main)
if [ "$CASE" = lost ]; then
  [ -e "$TMP/lost" ] || fail "release update.json push (lost): no push was made"
  [ "$n" = 2 ] || fail "release update.json push (lost): $n commits on main, expected base + update.json"
  echo 'release update.json push: the push landed but its reply was lost, no second commit'
  exit 0
fi
foreign=$(git -C "$c/race" rev-parse HEAD) || fail "release update.json push (moved): foreign commit not made ($last)"
git --git-dir="$forge" merge-base --is-ancestor "$foreign" main || fail "release update.json push (moved): the commit that landed in between was lost"
[ "$n" = 3 ] || fail "release update.json push (moved): $n commits on main, expected base + foreign + update.json"
echo 'release update.json push: main moved between the fetch and the push, the commit is redone on the new tip and the one in between kept'
