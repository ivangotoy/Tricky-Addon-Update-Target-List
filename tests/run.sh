#!/bin/sh
# Dependency-free checks for the module scripts, the WebUI sources and the release patch.
# Usage: TMPDIR=<scratch dir> sh tests/run.sh   (POSIX sh or busybox ash)
# Checks that need python3/bash/node print SKIP when the tool is absent (the node cases also when
# node cannot load TypeScript); TA_REQUIRE_TOOLS=1
# turns every SKIP into a failure.
# Module scripts run from copies whose absolute device paths (/data/adb, /storage/emulated/0)
# are rewritten into a throwaway root under TMPDIR, with stub commands first in PATH.

ROOT=$(cd "$(dirname "$0")/.." && pwd)
: "${TMPDIR:?set TMPDIR to a scratch directory}"
W=$(mktemp -d "$TMPDIR/ta-tests.XXXXXX") || exit 1
trap 'rm -rf "$W"' EXIT
trap 'exit 130' INT TERM

pass=0 fail=0 skip=0
ok() { pass=$((pass + 1)); echo "ok   $*"; }
ko() { fail=$((fail + 1)); echo "FAIL $*"; }
sk() {
    if [ "${TA_REQUIRE_TOOLS:-0}" = 1 ]; then ko "$* (tool missing, TA_REQUIRE_TOOLS=1)"
    else skip=$((skip + 1)); echo "SKIP $*"; fi
}
have() { command -v "$1" >/dev/null 2>&1; }
check() { desc=$1; shift; if "$@"; then ok "$desc"; else ko "$desc"; fi; }

# ---------------------------------------------------------------- syntax
for f in $(cd "$ROOT" && find module lite-script_only -name '*.sh' -not -path 'module/webui/*' | sort); do
    check "sh -n $f" sh -n "$ROOT/$f"
done
if have bash; then check "bash -n .forgejo/module-ci.sh" bash -n "$ROOT/.forgejo/module-ci.sh"
else sk "bash -n .forgejo/module-ci.sh (no bash)"; fi

JSON_FILES=$(cd "$ROOT" && find . \( -name node_modules -o -name .git -o -path ./module/webui \) -prune -o -name '*.json' -print | sort)
if have python3; then
    for f in $JSON_FILES; do
        # webui/tsconfig.json is JSONC (comments), read by tsc only
        [ "$f" = ./webui/tsconfig.json ] && continue
        check "json $f" python3 -I -c 'import json,sys; json.load(open(sys.argv[1]))' "$ROOT/$f"
    done
else
    sk "json parse (no python3)"
fi
if have python3 && python3 -I -c 'import yaml' 2>/dev/null; then
    for f in $(cd "$ROOT" && find .forgejo .github -name '*.yml' | sort); do
        check "yaml $f" python3 -I -c 'import yaml,sys; yaml.safe_load(open(sys.argv[1]))' "$ROOT/$f"
    done
else
    sk "yaml parse (no python3 yaml)"
fi

# ---------------------------------------------------------------- release patch
# .forgejo/module-ci.conf build() replaces these update.ts strings and exits when one of them
# does not occur exactly once (python str.count, newline included for those marked 1).
count_lit() { # literal eol(0/1) file -> occurrences
    awk -v s="$1" -v eol="$2" '{
        l = $0; off = 0
        while ((i = index(l, s)) > 0) {
            if (eol == 0 || off + i + length(s) - 1 == length($0)) n++
            off += i; l = substr(l, i + 1)
        }
    } END { print n + 0 }' "$3"
}
while IFS= read -r eol && IFS= read -r lit; do
    n=$(count_lit "$lit" "$eol" "$ROOT/webui/src/update.ts")
    check "update.ts patch string occurs once ($n): $lit" [ "$n" = 1 ]
    c=$(count_lit "$lit" 0 "$ROOT/.forgejo/module-ci.conf")
    check "module-ci.conf still patches: $lit" [ "$c" -ge 1 ]
done <<'EOF'
1
import { GITHUB_REPO } from './constant'
1
const RAW_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}`
0
const UPDATE_JSON_URL = `${RAW_URL}/main/update.json`
0
const NIGHTLY_LINK = `https://nightly.link/${GITHUB_REPO}/workflows/build/main?preview`
1
    if (channel === 'stable') return this.#checkStableUpdate()
1
    if (channel === 'stable') return this.#performStableUpdate()
EOF
# the build step runs upstream code (pnpm install lifecycle scripts): no signing secrets there
check "module-release.yml passes no SIGN_* secrets" [ "$(grep -c 'SIGN_' "$ROOT/.forgejo/workflows/module-release.yml")" = 0 ]
check "module-release.yml still builds via module-ci.sh build" grep -qF 'bash src/.forgejo/module-ci.sh build src' "$ROOT/.forgejo/workflows/module-release.yml"
# the release build runs this suite first, so a red check publishes nothing
check "module-ci.conf build() runs tests/run.sh before the build" awk '
    /^build\(\) \{/ { b = 1; next }
    b && /sh tests\/run\.sh/ { t = NR }
    b && /pnpm build/ { p = NR }
    b && /^}/ { b = 0 }
    END { exit !(t && p && t < p) }' "$ROOT/.forgejo/module-ci.conf"
check "module-ci.conf patches exactly 6 strings" [ "$(grep -c '^    ("' "$ROOT/.forgejo/module-ci.conf")" = 6 ]
# the offline Deselect Unnecessary list (app_list.ts reads ./more-exclude.json) is the repo's more-exclude.json,
# put into webui/public before the WebUI build
check "module-ci.conf build() copies more-exclude.json into webui/public before the build" awk '
    /^build\(\) \{/ { b = 1; next }
    b && $0 == "    cp more-exclude.json webui/public/more-exclude.json" { c = NR }
    b && /pnpm build/ { p = NR }
    b && /^}/ { b = 0 }
    END { exit !(c && p && c < p) }' "$ROOT/.forgejo/module-ci.conf"
# the release build runs tsc on the patched update.ts (noUnusedLocals): every top-level const and imported name
# must still be read there
if have python3; then
    sed -n "/^    python3 -I - webui\/src\/update.ts /,/^PY\$/p" "$ROOT/.forgejo/module-ci.conf" | sed '1d;$d' > "$W/patch.py"
    cp "$ROOT/webui/src/update.ts" "$W/update.ts"
    check "patched update.ts: every top-level const and imported name is still read (tsc noUnusedLocals)" sh -c '
        [ -s "$1" ] && python3 -I "$1" "$2" https://forge.example.invalid/owner/repo/raw/branch/main/.forgejo/update.json >/dev/null &&
        python3 -I -c "
import re, sys
s = open(sys.argv[1]).read()
names = re.findall(r\"^(?:export )?const (\\w+)\", s, re.M)
for m in re.findall(r\"^import (?:type )?\\{([^}]*)\\}\", s, re.M):
    names += [n.split(\" as \")[-1].strip() for n in m.split(\",\") if n.strip()]
names += re.findall(r\"^import (\\w+) from\", s, re.M)
dead = [n for n in names if len(re.findall(r\"\\b%s\\b\" % n, s)) < 2]
sys.exit(\"unread: %s\" % dead if dead or not names else 0)" "$2"' sh "$W/patch.py" "$W/update.ts"
else
    sk "patched update.ts names (no python3)"
fi

# ---------------------------------------------------------------- release_files (zip sha256 into update.json, release notes)
# Replays module-ci.sh's update.json step (load_conf and the block from the update.json mkdir to the release_files fi,
# both cut verbatim from the script by content, not line numbers)
# plus its commit, in a scratch repo, with a made-up release and fixture zip.
CI="$ROOT/.forgejo/module-ci.sh"
sed -n '/^    mkdir -p "\$(dirname "\$UPDATE_JSON_PATH")"$/,/^    fi$/p' "$CI" > "$W/release-step.sh"
check "module-ci.sh update.json step found (writes update.json, runs release_files, stages RELEASE_FILES)" \
    sh -c 'grep -qF "\"zipUrl\": zip_url" "$1" && grep -qx "        release_files" "$1" && grep -qF "for f in \$RELEASE_FILES; do git add -- \"\$f\"; done" "$1" && tail -n1 "$1" | grep -qx "    fi"' sh "$W/release-step.sh"
if have bash && have python3 && have git; then
    RT="$W/release"; mkdir -p "$RT/repo"
    printf 'fixture zip bytes\n' > "$RT/Mod-v1.0-ci7.zip"
    fx_git() {
        export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
            GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@example.invalid GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.invalid
    }
    # rel <version> <source sha>: in the current repo, tag the source (the publish step) and run the step on HEAD
    # (the newest main, which may be past the source), then commit like module-ci.sh
    rel() {
        git tag "$1" "$2" && bash -c 'set -euo pipefail
            REPOSITORY=owner/repo SERVER_URL=https://forge.example.invalid SRC_SHA="$6"
            eval "$(sed -n "/^load_conf() {\$/,/^}\$/p" "$1")"
            load_conf "$2"
            VERSION="$5" VC=123 ZIP="$3" ZIP_NAME="Mod-$5.zip" TAG="$5" BUILT_VERSION=v1.0
            ZIP_URL="https://forge.example.invalid/owner/repo/releases/download/$5/Mod-$5.zip"
            CHANGELOG_URL=https://forge.example.invalid/owner/repo/raw/commit/0000000000000000000000000000000000000000/changelog.md
            UPDATE_URL=https://forge.example.invalid/owner/repo/raw/branch/main/.forgejo/update.json BODY=body
            ZIP_SHA="$(sha256sum "$ZIP" | cut -d" " -f1)"
            eval "$(cat "$4")"
            git commit -q -m "update.json: $VERSION (versionCode $VC)"' sh "$CI" "$ROOT/.forgejo/module-ci.conf" "$RT/Mod-v1.0-ci7.zip" "$W/release-step.sh" "$1" "$2"
    }
    (
        cd "$RT/repo" && fx_git
        git init -q -b main . && git commit -q --allow-empty -m init &&
        mkdir .forgejo && printf '{}\n' > .forgejo/update.json && printf '### v1.0-ci6\n\n- old change\n' > .forgejo/changelog.md &&
        git add .forgejo && git commit -q -m 'update.json: v1.0-ci6 (versionCode 120)' &&
        git commit -q --allow-empty -m 'feat: one' && git checkout -q -b side && git commit -q --allow-empty -m 'fix: two' &&
        git checkout -q main && git merge -q --no-ff -m 'Merge side' side &&
        rel v1.0-ci7 "$(git rev-parse HEAD)" &&
        git show HEAD:.forgejo/changelog.md > "$RT/notes.md" && git show HEAD:.forgejo/update.json
    ) > "$RT/update.json" 2> "$RT/err"
    check "release step commits a valid update.json with the 4 fields, zipSha256 of the zip and the fork release notes URL" python3 -I -c '
import hashlib, json, sys
d = json.load(open(sys.argv[1]))
want = {"version": "v1.0-ci7", "versionCode": 123,
        "zipUrl": "https://forge.example.invalid/owner/repo/releases/download/v1.0-ci7/Mod-v1.0-ci7.zip",
        "changelog": "https://forge.example.invalid/owner/repo/raw/branch/main/.forgejo/changelog.md",
        "zipSha256": hashlib.sha256(open(sys.argv[2], "rb").read()).hexdigest()}
sys.exit(0 if d == want else "got %r" % d)' "$RT/update.json" "$RT/Mod-v1.0-ci7.zip"
    # the update dialog (webui/src/update.ts) shows the sections from the line "### <remote version>" down to "### <installed version>"
    check "release step commits .forgejo/changelog.md: this release's section (non-merge commits since the last update.json commit) above the older ones" \
        sh -c '[ "$(cat "$1")" = "$(printf "### v1.0-ci7\n\n- fix: two\n- feat: one\n\n### v1.0-ci6\n\n- old change")" ]' sh "$RT/notes.md"
    # ci8 is built from s8 while a fix lands on main, so its update.json commit sits above the fix; ci9 must
    # still list the fix (it starts at ci8's tag) without the update.json commit; ci10 is dispatched on ci9's
    # update.json commit, with nothing new
    (
        cd "$RT/repo" && fx_git
        git commit -q --allow-empty -m 'feat: s8' && s8=$(git rev-parse HEAD) &&
        git commit -q --allow-empty -m 'fix: pushed while v1.0-ci8 runs' && rel v1.0-ci8 "$s8" &&
        git commit -q --allow-empty -m 'feat: after' && rel v1.0-ci9 "$(git rev-parse HEAD)" &&
        rel v1.0-ci10 "$(git rev-parse HEAD)" && git show HEAD:.forgejo/changelog.md
    ) > "$RT/notes-race.md" 2>> "$RT/err"
    check "release notes start at the previous release's tag: a commit pushed while a release runs is in the next section, update.json commits are not, nothing new is \"- no new commits\"" \
        sh -c '[ "$(cat "$1")" = "$(printf "### v1.0-ci10\n\n- no new commits\n\n### v1.0-ci9\n\n- feat: after\n- fix: pushed while v1.0-ci8 runs\n\n### v1.0-ci8\n\n- feat: s8\n\n### v1.0-ci7\n\n- fix: two\n- feat: one\n\n### v1.0-ci6\n\n- old change")" ]' sh "$RT/notes-race.md"
    mkdir "$RT/first"
    (
        cd "$RT/first" && fx_git
        git init -q -b main . && git commit -q --allow-empty -m init && git commit -q --allow-empty -m 'feat: a' &&
        rel v1.0-ci1 "$(git rev-parse HEAD)" && git show HEAD:.forgejo/changelog.md
    ) > "$RT/notes-first.md" 2>> "$RT/err"
    check "first release (no update.json, no changelog.md yet): the section lists every commit" \
        sh -c '[ "$(cat "$1")" = "$(printf "### v1.0-ci1\n\n- feat: a\n- init")" ]' sh "$RT/notes-first.md"
    # the previous release's tag moved to a commit outside the released history: the last update.json commit is the start
    (
        cd "$RT/first" && fx_git
        git tag -d v1.0-ci1 > /dev/null && git checkout -q --orphan stray && git commit -q --allow-empty -m stray && git tag v1.0-ci1 &&
        git checkout -q main && git commit -q --allow-empty -m 'feat: b' && rel v1.0-ci2 "$(git rev-parse HEAD)" && git show HEAD:.forgejo/changelog.md
    ) > "$RT/notes-moved.md" 2>> "$RT/err"
    check "release notes: a previous tag outside the released history is not the start" \
        sh -c '[ "$(cat "$1")" = "$(printf "### v1.0-ci2\n\n- feat: b\n\n### v1.0-ci1\n\n- feat: a\n- init")" ]' sh "$RT/notes-moved.md"
else
    sk "release_files replay (needs bash, python3, git)"
fi

# ---------------------------------------------------------------- module scripts
STUBS="$W/bin"
mkdir -p "$STUBS"
LOG="$W/stub.log"
for c in resetprop pm am ksud apd magisk curl wget ping chcon; do
    printf '#!/bin/sh\necho "%s $*" >> "%s"\nexit 0\n' "$c" "$LOG" > "$STUBS/$c"
done
printf '#!/bin/sh\n[ "$1" = sys.boot_completed ] && echo 1\nexit 0\n' > "$STUBS/getprop"
printf '#!/bin/sh\necho "busybox $*" >> "%s"\nexit 0\n' "$LOG" > "$STUBS/busybox"
chmod +x "$STUBS"/*

# copy of a module script with device paths moved under $FAKE; fails when nothing was rewritten
FAKE="$W/root"
rewrite() { # src dst
    grep -q '/data/adb\|/storage/emulated/0' "$1" || { echo "rewrite: no device path in $1"; return 1; }
    sed -e "s|/data/adb|$FAKE/data/adb|g" -e "s|/storage/emulated/0|$FAKE/storage/emulated/0|g" "$1" > "$2"
}
reset_root() {
    rm -rf "$FAKE" "$LOG"
    mkdir -p "$FAKE/data/adb/modules" "$FAKE/data/adb/tricky_store" "$FAKE/storage/emulated/0"
    : > "$LOG"
}
# install-time copy of module/ (no webui build needed)
fake_module() { # dir
    rm -rf "$1"; mkdir -p "$1"
    cp -R "$ROOT/module/." "$1/" && rm -rf "$1/webui"
    for s in $(cd "$ROOT/module" && find . -name '*.sh' -not -path './webui/*'); do
        grep -q '/data/adb\|/storage/emulated/0' "$ROOT/module/$s" || continue
        rewrite "$ROOT/module/$s" "$1/$s" || return 1
    done
    ! find "$1" -name '*.sh' -exec grep -q '^[^#]*[^A-Za-z0-9_./-]/data/adb' {} \; -print | grep -q . \
        || { echo "fake_module: unrewritten device path"; return 1; }
}
run_t() { # seconds cmd...
    if have timeout; then timeout "$@"; else shift; "$@"; fi
}

# customize.sh is sourced by the root manager installer, which provides these helpers
customize() { # manager-vars...
    inst="$W/inst"; mod="$W/inst-mod"
    rm -rf "$inst"; mkdir -p "$inst"; cp "$ROOT/module/module.prop" "$inst/"
    fake_module "$mod" || return 1
    (
        PATH="$STUBS:$PATH"; TMPDIR="$inst"; MODPATH="$mod"
        ui_print() { echo "$*"; }
        abort() { echo "abort: $*"; exit 1; }
        grep_prop() { sed -n "s/^$1=//p" "$2" | head -n1; }
        set_perm() { :; }
        for v in "$@"; do eval "$v"; done
        . "$mod/customize.sh"
    ) > "$W/customize.out" 2>&1
}

reset_root
mkdir -p "$FAKE/data/adb/modules/tricky_store"
customize KSU=true KSU_VER_CODE=40000 KSU_KERNEL_VER_CODE=40000
r=$?
check "customize.sh KSU: exit 0" [ "$r" = 0 ]
check "customize.sh KSU: common/update/module.prop installed" cmp -s "$ROOT/module/module.prop" "$W/inst-mod/common/update/module.prop"
# the uninstall remnant (common/update + uninstall.sh + .default) is Magisk-only
check "customize.sh KSU: no Magisk remnant copies" [ ! -e "$W/inst-mod/common/update/uninstall.sh" -a ! -e "$W/inst-mod/common/update/common/.default" ]
customize MAGISK_VER_CODE=28000 MAGISK_VER=28.0
r=$?
check "customize.sh Magisk: exit 0" [ "$r" = 0 ]
check "customize.sh Magisk: remnant gets uninstall.sh and .default" \
    sh -c 'cmp -s "$1" "$2/uninstall.sh" && cmp -s "$3" "$2/common/.default"' sh \
    "$W/inst-mod/uninstall.sh" "$W/inst-mod/common/update" "$ROOT/module/common/.default"
check "customize.sh Magisk: no test syntax error" [ "$(grep -c 'missing' "$W/customize.out")" = 0 ]
# KernelSU below the minimum: eol_setup points every index*.js of the old TA_utl WebUI at keybox/.extra
reset_root
old="$FAKE/data/adb/modules/TA_utl"
mkdir -p "$old/common/update" "$old/webui/a" "$old/webui/b"
printf 'versionCode=1\n' > "$old/common/update/module.prop"
printf 'u="main/.extra"\n' > "$old/webui/a/index-a.js"; printf 'u="main/.extra"\n' > "$old/webui/b/index-b.js"
customize KSU=true KSU_VER_CODE=1 KSU_KERNEL_VER_CODE=1
check "customize.sh EOL: both index*.js of the old WebUI point at keybox/.extra, no sed error" \
    sh -c 'grep -q keybox/.extra "$1/a/index-a.js" && grep -q keybox/.extra "$1/b/index-b.js" && ! grep -rq main/.extra "$1" && ! grep -q "^sed:" "$2"' sh "$old/webui" "$W/customize.out"
rm -rf "$old/webui"
customize KSU=true KSU_VER_CODE=1 KSU_KERNEL_VER_CODE=1
check "customize.sh EOL: an old module without index*.js gets no sed error and still aborts with the EOL message" \
    sh -c '! grep -q "^sed:" "$1" && grep -q "^abort: - EOL setup" "$1"' sh "$W/customize.out"

# post-fs-data.sh: manager detection, stale symlink cleanup
reset_root
M="$FAKE/data/adb/modules/TA_utl"; TS="$FAKE/data/adb/modules/tricky_store"
mkdir -p "$TS"
fake_module "$M"
ln -s "$M/webui" "$TS/webroot"
(export PATH="$STUBS:$PATH" KSU=true; run_t 20 sh "$M/post-fs-data.sh") > "$W/pfd.out" 2>&1
check "post-fs-data.sh KSU: manager.sh says KSU" grep -qx 'MANAGER=KSU' "$M/common/manager.sh"
check "post-fs-data.sh: stale TS webroot symlink removed" [ ! -L "$TS/webroot" ]
# KSU/APatch steady state (service.sh renamed action.sh): no runtime module -> flag self for removal
reset_root
fake_module "$M"
mv "$M/action.sh" "$M/action.sh.old"
(export PATH="$STUBS:$PATH" KSU=true; run_t 20 sh "$M/post-fs-data.sh") > "$W/pfd.out" 2>&1
check "post-fs-data.sh KSU without TrickyStore: module flagged for removal" [ -e "$M/remove" ]

# no runtime module: never delete the directory the script runs from
# KSU/APatch fresh install (action.sh not yet renamed): flag own dir for removal
reset_root
fake_module "$M"
(export PATH="$STUBS:$PATH" KSU=true; run_t 20 sh "$M/post-fs-data.sh") > "$W/pfd.out" 2>&1
check "post-fs-data.sh KSU fresh install without TrickyStore: own dir kept, flagged for removal" [ -f "$M/post-fs-data.sh" -a -e "$M/remove" ]
# Magisk running from the hidden copy: TA_utl remnant (common/update) flagged for removal
reset_root
H="$FAKE/data/adb/modules/.TA_utl"
fake_module "$H"
(export PATH="$STUBS:$PATH"; unset KSU APATCH; run_t 20 sh "$H/post-fs-data.sh") > "$W/pfd.out" 2>&1
check "post-fs-data.sh Magisk hidden copy without TrickyStore: TA_utl remnant flagged for removal" \
    [ -f "$M/service.sh" -a -e "$M/remove" -a -f "$H/post-fs-data.sh" ]
# Magisk running from TA_utl itself: flag own dir
reset_root
fake_module "$M"
(export PATH="$STUBS:$PATH"; unset KSU APATCH; run_t 20 sh "$M/post-fs-data.sh") > "$W/pfd.out" 2>&1
check "post-fs-data.sh Magisk TA_utl without TrickyStore: own dir kept, flagged for removal" [ -f "$M/post-fs-data.sh" -a -e "$M/remove" ]

# uninstall.sh: residue and symlinks of the module it was attached to
reset_root
M="$FAKE/data/adb/modules/TA_utl"; TS="$FAKE/data/adb/modules/tricky_store"
mkdir -p "$TS" "$FAKE/data/adb/modules/.TA_utl"
fake_module "$M"
ln -s "$M/webui" "$TS/webroot"; ln -s "$M/action.sh" "$TS/action.sh"
echo deadbeef > "$FAKE/data/adb/boot_hash"
: > "$FAKE/storage/emulated/0/stop-tspa-auto-target"
(export PATH="$STUBS:$PATH"; run_t 20 sh "$M/uninstall.sh") > "$W/un.out" 2>&1
check "uninstall.sh: TS webroot/action.sh symlinks removed" [ ! -L "$TS/webroot" -a ! -L "$TS/action.sh" ]
check "uninstall.sh: boot_hash, hidden dir, sdcard flag removed" \
    [ ! -e "$FAKE/data/adb/boot_hash" -a ! -e "$FAKE/data/adb/modules/.TA_utl" -a ! -e "$FAKE/storage/emulated/0/stop-tspa-auto-target" ]
# service.sh links webroot into TEESimulator's module too
reset_root
TEES="$FAKE/data/adb/modules/teesim"
mkdir -p "$TEES"
fake_module "$M"
ln -s "$M/webui" "$TEES/webroot"; ln -s "$M/action.sh" "$TEES/action.sh"
(export PATH="$STUBS:$PATH"; run_t 20 sh "$M/uninstall.sh") > "$W/un.out" 2>&1
check "uninstall.sh: TEESimulator webroot/action.sh symlinks removed" [ ! -L "$TEES/webroot" -a ! -L "$TEES/action.sh" ]

# the module hides itself (module.prop removed; Magisk: hidden copy, TA_utl removed) unless the runtime ships its own
# WebUI; the webroot link service.sh itself puts into a runtime without one is not a built-in WebUI
boot() { # manager-env... : post-fs-data.sh then service.sh, as the manager runs them
    (export PATH="$STUBS:$PATH"; unset KSU APATCH; for v in "$@"; do export "$v"; done
     run_t 20 sh "$M/post-fs-data.sh" && run_t 30 sh "$M/service.sh") > "$W/boot.out" 2>&1
}
reset_root
mkdir -p "$TS"; fake_module "$M"; mkdir -p "$M/webui"
boot KSU=true
check "service.sh KSU, runtime without its own WebUI: webroot linked, module.prop removed" [ -L "$TS/webroot" -a ! -e "$M/module.prop" ]
reset_root
mkdir -p "$TS/webroot"; fake_module "$M"; mkdir -p "$M/webui"
boot KSU=true
check "service.sh KSU, runtime with its own WebUI: module.prop kept, module's own webroot linked" [ -f "$M/module.prop" -a -L "$M/webroot" ]
reset_root
mkdir -p "$TS"; fake_module "$M"; mkdir -p "$M/webui"
boot
check "service.sh Magisk, runtime without its own WebUI: hidden copy without module.prop, TA_utl removed" \
    [ -d "$H" -a ! -e "$H/module.prop" -a ! -e "$M" -a -L "$TS/webroot" ]
# hotinstall.sh's own check (service.sh replaced by a stub that only makes its webroot link)
reset_root
mkdir -p "$TS"; fake_module "$M"; mkdir -p "$M/webui"
printf 'ln -s "%s/webui" "%s/webroot"\n' "$M" "$TS" > "$M/service.sh"
(export PATH="$STUBS:$PATH" KSU=true; run_t 20 sh "$M/hotinstall.sh") > "$W/hot.out" 2>&1
n=0; while [ -e "$M/module.prop" ] && [ "$n" -lt 10 ]; do sleep 1; n=$((n + 1)); done
check "hotinstall.sh, runtime without its own WebUI: module.prop removed after the installer exits" [ ! -e "$M/module.prop" ]
# Magisk action button: the WebUI app gets the module id whose webroot is this WebUI (the runtime's link while TA_utl is
# hidden, TA_utl itself next to a runtime with its own WebUI)
TEES="$FAKE/data/adb/modules/teesim"
for c in link own; do
    reset_root
    mkdir -p "$TEES"; [ "$c" = own ] && mkdir -p "$TEES/webroot"
    fake_module "$M"; mkdir -p "$M/webui"
    boot
    [ -d "$M" ] && A="$M/action.sh" || A="$H/action.sh"
    : > "$LOG"
    (export PATH="$STUBS:$PATH"; run_t 20 sh "$A") > "$W/action.out" 2>&1
    [ "$c" = link ] && want=teesim || want=TA_utl
    check "action.sh Magisk, TEESimulator ($c webroot): WebUI opened with id $want, that module has the webroot" sh -c '
        grep -qxF "am start -n io.github.a13e300.ksuwebui/.WebUIActivity -e id $2" "$1" && [ -d "$3/$2/webroot" ]' sh "$LOG" "$want" "$FAKE/data/adb/modules"
done
# a disabled tricky_store next to an enabled runtime is not the runtime: the WebUI gets the id service.sh linked into
# (OhMyKeymint ships no webroot of its own, so the link goes there and TA_utl is hidden)
reset_root
mkdir -p "$TS" "$FAKE/data/adb/modules/oh_my_keymint"; : > "$TS/disable"
fake_module "$M"; mkdir -p "$M/webui"
boot
[ -d "$M" ] && A="$M/action.sh" || A="$H/action.sh"
: > "$LOG"
(export PATH="$STUBS:$PATH"; run_t 20 sh "$A") > "$W/action.out" 2>&1
check "action.sh Magisk, tricky_store disabled next to OhMyKeymint: WebUI opened with id oh_my_keymint, that module has the webroot" sh -c '
    grep -qxF "am start -n io.github.a13e300.ksuwebui/.WebUIActivity -e id oh_my_keymint" "$1" && [ -d "$2/oh_my_keymint/webroot" ]' sh "$LOG" "$FAKE/data/adb/modules"

# downloads fail on HTTP errors and are bounded in time
check "get_extra.sh has no download entry (nothing called it; its wget fallback skipped certificate checks)" \
    sh -c '! grep -qF -e --download -e no-check-certificate "$1"' sh "$ROOT/module/common/get_extra.sh"
# the case download-limits runs the lines; this one also holds where node cannot load TypeScript (the release job)
check "cli.ts downloadFile: curl and the wget fallback have their limits of time and size" \
    sh -c 'grep "spawn(.\${SIZE_LIMIT} curl" "$1" | grep -qF -e "--max-time'"'"', '"'"'300'"'"'," && grep -qF "spawn(\`\${SIZE_LIMIT} busybox\`, ['"'"'timeout'"'"', '"'"'300'"'"', '"'"'busybox'"'"', '"'"'wget'"'"'," "$1" && grep -qF "SIZE_LIMIT = '"'"'ulimit -f 131072 &&'"'"'" "$1"' sh "$ROOT/webui/src/cli.ts"

# action.sh (Magisk): without a WebUI app it opens the releases page, never pm-installs a downloaded APK
AB="$W/actbin"; mkdir -p "$AB"
for c in pm am curl wget busybox ping sleep; do
    printf '#!/bin/sh\necho "%s $*" >> "%s"\n[ "%s" = pm ] && exit 1\nexit 0\n' "$c" "$LOG" "$c" > "$AB/$c"
done
chmod +x "$AB"/*
reset_root
mkdir -p "$FAKE/data/adb/modules/tricky_store"
fake_module "$M"
(export PATH="$AB:$PATH"; run_t 20 sh "$M/action.sh") > "$W/action.out" 2>&1
check "action.sh no WebUI app: opens the KSUWebUIStandalone releases page" \
    grep -qF 'am start -a android.intent.action.VIEW -d https://github.com/KOWX712/KsuWebUIStandalone/releases' "$LOG"
check "action.sh no WebUI app: no download, no pm install" [ "$(grep -c '^curl\|^wget\|^busybox wget\|^pm install' "$LOG")" = 0 ]

# action.sh (Magisk) with WebUI X only: the activity it has is started, with the module id extra it reads
# (v648+: ui.webui.activity.NewProcessWebUIActivity, MODULE_ID; before v571: ui.activity.webui.WebUIActivity, MOD_ID)
WX="$W/wxbin"; mkdir -p "$WX"
printf '#!/bin/sh\necho "pm $*" >> "%s"\n[ "$2" = com.dergoogler.mmrl.wx ]\n' "$LOG" > "$WX/pm"
printf '#!/bin/sh\necho "am $*" >> "%s"\ncase " $* " in *" -n com.dergoogler.mmrl.wx/$WX_HAS "*) exit 0;; esac\necho "Error type 3"; echo "Error: Activity class {$3} does not exist."\n' "$LOG" > "$WX/am"
printf '#!/bin/sh\nexit 0\n' > "$WX/sleep"
chmod +x "$WX"/*
for has in .ui.webui.activity.NewProcessWebUIActivity .ui.activity.webui.WebUIActivity; do
    reset_root
    mkdir -p "$FAKE/data/adb/modules/tricky_store"
    fake_module "$M"
    : > "$LOG"
    (export PATH="$WX:$PATH" WX_HAS="$has"; run_t 20 sh "$M/action.sh") > "$W/action.out" 2>&1
    check "action.sh WebUI X with $has: that activity started with MODULE_ID and MOD_ID, nothing after it" sh -c '
        [ "$(grep "^am start -n com.dergoogler.mmrl.wx/" "$1" | tail -n 1)" = "am start -n com.dergoogler.mmrl.wx/$2 -e MODULE_ID TA_utl -e MOD_ID TA_utl" ]' sh "$LOG" "$has"
done
# none of the known activities exists (am prints Error for each): no success line, exit 1
reset_root
mkdir -p "$FAKE/data/adb/modules/tricky_store"
fake_module "$M"
: > "$LOG"
(export PATH="$WX:$PATH" WX_HAS=.ui.example.MissingActivity; run_t 20 sh "$M/action.sh") > "$W/action.out" 2>&1
r=$?
check "action.sh WebUI X without a known activity: all three tried, exit 1, no success line" \
    [ "$r" != 0 -a "$(grep -c '^am start -n com.dergoogler.mmrl.wx/' "$LOG")" = 3 -a "$(grep -c 'launched successfully' "$W/action.out")" = 0 ]

# lite script: target.txt is replaced only when pm list packages succeeded
LB="$W/litebin"; mkdir -p "$LB"
printf '#!/bin/sh\n[ "$1" = -c ] && shift\nexec "$@"\n' > "$LB/su"
printf '#!/bin/sh\n[ -n "$PM_FAIL" ] && { echo "Error: pm down" >&2; exit 1; }\n[ -n "$PM_EMPTY" ] && exit 0\nprintf "package:com.example.one\\npackage:com.miui.example\\npackage:com.example.two\\n"\n' > "$LB/pm"
chmod +x "$LB/su" "$LB/pm"
reset_root
rewrite "$ROOT/lite-script_only/UpdateTargetList.sh" "$W/lite.sh"
TT="$FAKE/data/adb/tricky_store/target.txt"
printf 'com.example.keep\n' > "$TT"
(export PATH="$LB:$PATH" PM_FAIL=1; run_t 20 sh "$W/lite.sh") > "$W/lite.out" 2>&1
check "lite script: pm failure leaves target.txt unchanged" [ "$(cat "$TT")" = com.example.keep ]
check "lite script: no temp file left after pm failure" [ ! -e "$TT.tmp" ]
(export PATH="$LB:$PATH"; run_t 20 sh "$W/lite.sh") > "$W/lite.out" 2>&1
check "lite script: target.txt = user apps minus excludes plus additions" \
    [ "$(tr '\n' ' ' < "$TT")" = "com.example.one com.example.two com.google.android.gms com.google.android.gsf com.android.vending io.github.vvb2060.keyattestation io.github.vvb2060.mahoshojo icu.nullptr.nativetest " ]
check "lite script: no temp file left" [ ! -e "$TT.tmp" ]
(export PATH="$LB:$PATH" PM_EMPTY=1; run_t 20 sh "$W/lite.sh") > "$W/lite.out" 2>&1
check "lite script: no user apps -> additions only, no blank line" [ "$(grep -c '^$' "$TT")" = 0 -a "$(wc -l < "$TT")" -eq 6 ]
# a package name is no pattern: an app named com.google.androidxgms must not stand for com.google.android.gms
printf '#!/bin/sh\n[ "$1" = -c ] && shift\necho package:com.google.androidxgms\n' > "$W/litesu"; chmod +x "$W/litesu"
mkdir -p "$W/litebin2"; mv "$W/litesu" "$W/litebin2/su"
(export PATH="$W/litebin2:$LB:$PATH"; run_t 20 sh "$W/lite.sh") > "$W/lite.out" 2>&1
check "lite script: an app whose name only matches an addition as a pattern does not keep it out" \
    sh -c 'grep -qxF com.google.androidxgms "$1" && grep -qxF com.google.android.gms "$1"' sh "$TT"
rm -rf "$FAKE/data/adb/tricky_store"
(export PATH="$LB:$PATH"; run_t 20 sh "$W/lite.sh") > "$W/lite.out" 2>&1
r=$?
check "lite script: target.txt cannot be written -> exit 1, no 'All done'" [ "$r" != 0 -a "$(grep -c 'All done' "$W/lite.out")" = 0 ]

# ---------------------------------------------------------------- WebUI sources
SRC="$ROOT/webui/src"
# no keybox.xml.bak copies (owner: no backup files on the device)
check "keybox.ts writes keybox.xml via file.write" grep -qF 'await file.write(this.keyboxPath, content, true)' "$SRC/keybox/keybox.ts"
check "keybox writers make no .bak copy" [ "$(cat "$SRC/keybox/keybox.ts" "$SRC/keybox/custom.ts" | grep -c '\.bak')" = 0 ]
# ShellFile.write: data must not be able to end the here-doc (a data line equal to the delimiter
# would run the following lines as root shell commands)
check "shellFile.ts picks a here-doc delimiter absent from the data" grep -qF "while (data.includes(eof)) eof += '_'" "$SRC/file/shellFile.ts"
# ShellFile.write: tmp file in the target's directory, mv onto the target only when the write succeeded
check "shellFile.ts writes a tmp file and mv's it onto the target only on success" \
    grep -qF '> "${tmp}" && mv -f "${tmp}" "${path}" || { rm -f "${tmp}"; false; }' "$SRC/file/shellFile.ts"
check "shellFile.ts tmp file sits next to the target" grep -qF 'const tmp = `${path}.tmp.${Date.now()}`' "$SRC/file/shellFile.ts"
check "shellFile.ts has no fixed FileEOF delimiter" [ "$(grep -c "<< 'FileEOF'" "$SRC/file/shellFile.ts")" = 0 ]
# KsuIo.write: the tmp file replaces the target only after write, flush and close succeeded
check "ksuIo.ts write() renames tmp onto the target" grep -qF 'tmpFile.renameTo(path)' "$SRC/file/ksuIo.ts"
check "ksuIo.ts write() renames only a complete tmp file" grep -qF 'if (complete && !tmpFile.renameTo(path))' "$SRC/file/ksuIo.ts"
# custom keybox script: the shell redirect must not truncate keybox.xml before the script ran
check "custom.ts transforms into a tmp output" grep -qF 'transformFile(input, output, script)' "$SRC/keybox/custom.ts"
check "custom.ts never redirects a script into keybox.xml" [ "$(grep -c 'transformFile([^)]*keyboxPath' "$SRC/keybox/custom.ts")" = 0 ]
# app labels are chosen by whoever ships the app: never raw HTML in the root WebUI
check "app_list.ts has no raw label in HTML" [ "$(grep -c '\${entry.appName}\|`\${appName}' "$SRC/app_list/app_list.ts")" = 0 ]
# file selector: names under /storage/emulated/0 are chosen by any app with storage access
FS="$SRC/file_selector/file_selector.ts"
check "file_selector.ts single-quotes paths in exec (cd, cat)" \
    [ "$(grep -c 'cd \${shellQuote(path)}' "$FS")" = 1 -a "$(grep -c 'cat \${shellQuote(path)}' "$FS")" = 1 ]
check "file_selector.ts has no double-quoted path in exec" [ "$(grep -c '"\${path}"' "$FS")" = 0 ]
check "file_selector.ts escapes names in the list and the path bar" \
    [ "$(grep -c '<span>\${escapeHtml(item.name)}</span>' "$FS")" = 1 -a "$(grep -c 'data-path="\${escapeHtml(fullPath)}">\${escapeHtml(segment)}<' "$FS")" = 1 ]
# WebUI uninstall restores module.prop / the Magisk remnant from common/update (customize.sh, update.ts)
check "cli.ts uninstall copies from common/update (KSU/APatch, Magisk)" [ "$(grep -c '\${basePath}/common/update' "$SRC/cli.ts")" = 2 ]
check "cli.ts uninstall awaits both copies before spawning the manager" \
    [ "$(grep -c 'await file.copy(`\${basePath}/common/update' "$SRC/cli.ts")" = 2 -a "$(grep -c "if (option == 'uninstall') file.copy(" "$SRC/cli.ts")" = 0 ]
check "cli.ts has no \${basePath}/update path" [ "$(grep -c '\${basePath}/update' "$SRC/cli.ts")" = 0 ]
check "file_selector.ts escapes path segments on back navigation and on open" \
    [ "$(grep -c "filter(Boolean).map(escapeHtml).join('<span" "$FS")" = 2 -a "$(grep -c "filter(Boolean).join('<span" "$FS")" = 0 ]
# keybox data (private keys) only in files that are mode 600 before the data is written
check "file.ts write() takes ownerOnly" grep -qF 'abstract write(path: string, data: string, ownerOnly?: boolean): Promise<void>' "$SRC/file/file.ts"
check "shellFile.ts creates the tmp file under umask 077 for ownerOnly" \
    grep -qF "\${ownerOnly ? 'umask 077; ' : ''}cat << '\${eof}' > \"\${tmp}\"" "$SRC/file/shellFile.ts"
check "ksuIo.ts creates the tmp file mode 600 before writing for ownerOnly" grep -qF "umask 077 && : > '\${tmpPath}'" "$SRC/file/ksuIo.ts"
check "keybox.ts writes keybox.xml ownerOnly" grep -qF 'file.write(this.keyboxPath, content, true)' "$SRC/keybox/keybox.ts"
check "custom.ts writes the downloaded keybox input ownerOnly" grep -qF 'file.write(input, data, true)' "$SRC/keybox/custom.ts"
check "cli.ts transformFile output created under umask 077" grep -qF 'exec(`umask 077; (${command}) < ${quote(src)} > ${quote(dst)}`)' "$SRC/cli.ts"
# ksu.spawn hosts (KernelSU, KernelSU Next, WebUI X) join args into one root shell line unquoted:
# cli.ts only passes args made of characters that arrive unchanged (probe: shell metachars, globs, braces)
RE=$(sed -n 's|^const SPAWN_ARG = /\(.*\)/$|\1|p' "$SRC/cli.ts")
check "cli.ts defines SPAWN_ARG" [ -n "$RE" ]
spawn_ok() { [ -n "$RE" ] && printf '%s\n' "$1" | grep -Eq "$RE"; }
ZIPURL=$(sed -n 's/^ *"zipUrl": "\(.*\)",*$/\1/p' "$ROOT/.forgejo/update.json")
for a in "$ZIPURL" "https://gh.sevencdn.com/$ZIPURL" /data/adb/modules/.TA_utl/common/tmp/module.zip \
         /data/adb/modules/TA_utl/common/get_extra.sh TA_utl https://forge.example.invalid/owner/repo/releases/download/v1.0-ci1/Mod-v1.0-ci1.zip; do
    check "SPAWN_ARG accepts $a" spawn_ok "$a"
done
for c in '&' ';' '$' '`' "'" '"' '(' ')' '<' '>' '|' ' ' '\' '*' '?' '[' ']' '{' '}'; do
    check "SPAWN_ARG rejects [$c]" sh -c '! printf "%s\n" "$2" | grep -Eq "$1"' sh "$RE" "https://x.invalid/a${c}b"
done
check "SPAWN_ARG rejects a leading ~, # or -" sh -c '! printf "~/x\n#x\n-x\n" | grep -Eq "$1"' sh "$RE"
check "cli.ts checks spawn args in downloadFile, manageModule and getXposedList" \
    [ "$(grep -c 'assertSpawnArgs(\[' "$SRC/cli.ts")" = 3 ]
# remote markdown (the changelog) and locale strings never become live HTML in the root WebUI
check "no locale hot-update: update.ts downloads no locales.zip, cli.ts has no unzip" \
    sh -c '! grep -qF -e updateLocales -e locales.zip "$1/update.ts" && ! grep -qF "async unzip(" "$1/cli.ts"' sh "$SRC"
check "markdown.ts escapes raw HTML in marked output" grep -qF 'marked.use({ renderer: { html: ({ text }) => escapeHtml(text) } })' "$SRC/dialog/markdown.ts"
check "markdown.ts strips non-http(s) link targets" grep -qF "a.removeAttribute('href')" "$SRC/dialog/markdown.ts"
check "cli.ts linkRedirect: http(s) only, single-quoted for the shell" \
    [ "$(grep -c 'if (!/^https?:\\/\\//.test(url)) return' "$SRC/cli.ts")" = 1 -a "$(grep -cF -e '-d ${quote(url)}`' "$SRC/cli.ts")" = 1 ]
# window.open in a manager WebView without a navigation guard loads the page in that WebView, next to the
# root bridge: the am start fallbacks open a window only on the dev server
check "window.open only behind import.meta.env.DEV (cli.ts linkRedirect, bootstrap.ts)" sh -c '
    [ "$(grep -rn "window\.open(" "$1" | grep -cv "errno !== 0 && import\.meta\.env\.DEV) window\.open(")" = 0 ] &&
    [ "$(grep -c "errno !== 0 && import\.meta\.env\.DEV) window\.open(" "$1/cli.ts" "$1/bootstrap.ts" | grep -c ":1\$")" = 2 ]' sh "$SRC"
# remote fetches (update.json, changelog, exclude list, custom keybox providers) end after 30 s instead of
# leaving a spinner or a dialog waiting forever; bundled ./locales and ./more-exclude.json reads are not network
check "every live remote fetch() has AbortSignal.timeout (7 in update.ts, app_list.ts, custom.ts; dialog/i18n.ts reads the bundled guide)" sh -c '
    cd "$1" && L=$(grep -n "await fetch(" update.ts app_list/app_list.ts dialog/i18n.ts keybox/custom.ts | grep -vF -e "fetch('"'"'./locales/" -e "fetch('"'"'./more-exclude.json'"'"')")
    [ "$(printf "%s\n" "$L" | grep -c "AbortSignal\.timeout(30000) })")" = 7 ] && [ "$(printf "%s\n" "$L" | grep -cv "AbortSignal\.timeout(")" = 0 ]' sh "$SRC"
# target.txt entries may carry a mode suffix (pkg! / pkg?): select-from-denylist must not add a second plain line
check "app_list.ts fetchDenyList skips packages already targeted with a suffix" \
    sh -c 'grep -A6 "async fetchDenyList(): Promise<void> {" "$1" | grep -qF "if (!target.some(t => stripSuffix(t) === pkg)) this.#config.push('"'"'target'"'"', pkg)"' sh "$SRC/app_list/app_list.ts"
# Ctrl+A/D/F/S in the search box or a policy field must edit the text, not select/deselect every app
check "keybind.ts leaves Ctrl shortcuts to text fields (Escape still handled)" sh -c '
    grep -qF "const editing = e.composedPath().some(t => t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && t.type !== '"'"'checkbox'"'"' && t.type !== '"'"'radio'"'"'))" "$1" &&
    grep -qF "if (key && !(editing && key !== '"'"'keybind-esc'"'"')) {" "$1"' sh "$SRC/keybind.ts"
# policy saves (per-app dialog, default policy dialog) report a failed config write instead of an unhandled rejection
check "policy dialogs show prompt_save_error when config.write() fails" sh -c '
    [ "$(cat "$1/app_list/app_list.ts" "$1/dialog/policy.ts" | grep -cF "this.#config.write().catch(() => this.#snackbar.show(i18n.t('"'"'prompt_save_error'"'"'), false))")" = 2 ]' sh "$SRC"
check "no un-awaited, uncaught config.write() left in webui/src" [ "$(grep -rn '^ *this\.#config\.write()$' "$SRC" | wc -l)" = 0 ]
# switching the update channel to "disable" hides an update card that is already shown (its Install would do nothing)
check "main.ts hides the update card when the channel is disabled" \
    sh -c 'grep -A3 "  if (channel === '"'"'disable'"'"') {" "$1" | grep -qF "updateCard.classList.add('"'"'hide'"'"')"' sh "$SRC/main.ts"
# policy text fields: isValid() checks them (text fields leave type unset) and marks the failing field; TEESimulator
# fields keep their case and inner spaces; an invalid form never reaches #applyProfilePolicy; dev fixtures pass the validators
PE="$SRC/app_list/policy.ts"; TEE="$SRC/conifg/teesimulator/config_teesimulator.ts"
check "policy.ts isValid() validates text fields (type unset) and marks the failing field" sh -c '
    grep -qF "if (meta.type !== undefined && meta.type !== '"'"'text'"'"') continue" "$1" &&
    grep -qF "const result = val ? (meta as TextFieldMeta).validate(val) : true" "$1" && grep -qF "field.error = true" "$1" &&
    [ "$(grep -c "if (meta.type !== '"'"'text'"'"') continue" "$1")" = 0 ]' sh "$PE"
check "policy.ts lower-cases and rewrites only fields without caseSensitive" \
    grep -qF 'if (!textMeta.caseSensitive) field.value = val' "$PE"
check "TEESimulator text fields are caseSensitive (profile name, 3 patch levels, OS version, 9 identity fields)" \
    [ "$(grep -c 'caseSensitive: true' "$TEE")" = 14 ]
check "TEESimulator profile switch applies the form only when it is valid" grep -qF 'if (form) this.#applyProfilePolicy(' "$TEE"
check "dev fixtures carry no YYYYMM05 (rejected by the ini/legacy YYYYMMDD validator)" \
    [ "$(cat "$SRC/conifg/official/config_ini.ts" "$SRC/app_list/app_list.ts" | grep -c YYYYMM05)" = 0 ]
# TEESimulator profiles: a switch saves the form into the profile shown before it (not the new one), delete removes the
# profile the dialog shows, per-app selection does not move the global profile, names are own properties only
check "policy.ts hands onSelect the value the select showed before the change" sh -c '
    grep -qF "const replacement = meta.onSelect!(field.value, this, this.#context, this.#selectValues.get(key))" "$1" &&
    [ "$(grep -c "this.#selectValues.set(key, " "$1")" = 3 ]' sh "$PE"
check "TEESimulator switch applies the form to the previously shown profile; only the global dialog moves #activeProfile" sh -c '
    grep -qF "const shown = previous !== undefined && this.#hasProfile(previous) ? previous : this.#activeProfile" "$1" &&
    grep -qF "if (form) this.#applyProfilePolicy(shown, form)" "$1" &&
    grep -B3 "^            this.#activeProfile = value$" "$1" | grep -qF "if (form) this.#applyProfilePolicy(shown, form)"' sh "$TEE"
check "TEESimulator delete removes the profile the dialog shows" sh -c '
    grep -qF "if (!this.#deleteProfile(shown)) return" "$1" && grep -qF "delete this.#teeConfig.profiles[name]" "$1"' sh "$TEE"
check "TEESimulator profile lookups use own properties (no \`in this.#teeConfig.profiles\`)" sh -c '
    [ "$(grep -c "in this\.#teeConfig\.profiles" "$1")" = 0 ] && grep -qF "return Object.hasOwn(this.#teeConfig.profiles, name)" "$1"' sh "$TEE"
# per-app dialog for a TEESimulator app without a section shows its profile's values: saving it untouched must not apply
# an empty form to the profile (write() applies a section that differs from its baseline)
check "per-app dialog shows config.perAppDefault() for an app without a section; TEESimulator returns the profile's values" sh -c '
    grep -qF "this.#policyEditor.setPolicy(hasPolicy ? section : this.#config.perAppDefault())" "$1/app_list/app_list.ts" &&
    grep -A3 "  perAppDefault(): Policy | null {" "$1/conifg/config.ts" | grep -qx "    return null" &&
    grep -A3 "  override perAppDefault(): Policy {" "$1/conifg/teesimulator/config_teesimulator.ts" | grep -qF "return this.#profileWithMeta(name)"' sh "$SRC"
check "TEESimulator write() recreates the default profile only for apps in no profile" \
    sh -c 'grep -A1 "^    if (remainingApps.size > 0) {" "$1" | grep -qF "const defaultProfile = this.#defaultProfile()"' sh "$TEE"
# a config file that exists but cannot be read or parsed is never replaced by defaults: every backend records the failure
# (missing or empty file = defaults), clears it on each read, and write() refuses while it is set
CF="$SRC/conifg"
check "config.ts: readFailed() treats missing/empty as defaults, assertWritable() refuses after a failed read" sh -c '
    grep -qF "if ((await file.read(path)).trim() === '"'"''"'"') return" "$1" &&
    grep -qF "if (!(await file.exist(path).catch(() => true))) return" "$1" &&
    grep -qF "if (this.#unreadable) throw new Error(" "$1"' sh "$CF/config.ts"
for b in official/config_ini official/config_legacy teesimulator/config_teesimulator ohmykeymint/config_ohmykeymint; do
    case $b in */config_legacy|*/config_ohmykeymint) nf=2 ;; *) nf=1 ;; esac
    check "$b: read() clears and records read failures ($nf), write() starts with assertWritable()" sh -c '
        [ "$(grep -c "^    this.clearReadFailure()$" "$1")" = 1 ] && [ "$(grep -c "await this.readFailed(this\.[A-Z_]*_FILE)" "$1")" = "$2" ] &&
        grep -A1 "^  override async write(): Promise<void> {$" "$1" | grep -qx "    this.assertWritable()"' sh "$CF/$b.ts" "$nf"
done
check "TEESimulator global delete shows and activates the first profile, as the refreshed select does" \
    grep -qF "if (context === 'global') this.#activeProfile = Object.keys(this.#teeConfig.profiles)[0]" "$TEE"
check "search_bar.ts show() pushes no second 'search' history entry while the search is open" sh -c '
    grep -A3 "^  show(): void {" "$1" | grep -qF "if (!this.#searchBar.classList.contains('"'"'hide'"'"')) {"' sh "$SRC/search_bar/search_bar.ts"
check "main_menu.ts keeps one open flag per submenu" sh -c '
    grep -A2 "fragment.querySelectorAll('"'"'.sub-menu-entry'"'"').forEach(entry => {" "$1" | grep -qx "      let menuOpen = false" &&
    [ "$(grep -c "^    let menuOpen = false$" "$1")" = 0 ]' sh "$SRC/main_menu/main_menu.ts"
# legacy security_patch.txt validators accept the values TrickyStore readers document (dashed dates, YYYY/MM/DD
# placeholders, device_default): with isValid() enforced, the digits-only checks refused saving such files
LEG="$SRC/conifg/official/config_legacy.ts"
check "config_legacy.ts patch fields use the documented security_patch.txt grammar" sh -c '
    grep -qF "const PATCH_VALUE = /^(?:prop|no|device_default|today|(?:\\d{4}|yyyy)-?(?:\\d{2}|mm)(?:-?(?:\\d{2}|dd))?)\$/i" "$1" &&
    [ "$(grep -c "validate: (v) => !v || PATCH_VALUE.test(v) || PATCH_VALUE_HINT," "$1")" = 3 ]' sh "$LEG"
# backend choice: a TrickyStore build matching the fork pattern upstream used never gets config.ini (target.txt +
# security_patch.txt stay live even next to a stale config.ini); other builds: versionCode >= 246 -> config.ini.
# Source check of the selection line, plus a node replay of the rule with index.ts's pattern and config_ini.ts's threshold.
IDX="$SRC/conifg/index.ts"
check "conifg/index.ts: fork pattern -> legacy whatever files exist, else versionCode >= 246 -> ini" sh -c '
    grep -qF "const TS_FORK_PATTERN = /James|beakthoven|JingMatrix/" "$1" &&
    grep -qF "case ConfigIni.support(versionCode) && !TS_FORK_PATTERN.test(Object.values(tsInfo).join('"'"'\\n'"'"')):" "$1" &&
    [ "$(grep -cF -e "file.exist" -e "/data/adb/tricky_store/" "$1")" = 0 ] &&
    grep -qF "return await createConfig(await cli.getTrickyStoreInfo())" "$1"' sh "$IDX"
# OD2: the default-policy menu entry goes when the backend has no default-policy fields (qwq233/TrickyStore)
check "main.ts removes the default-policy menu entry for a backend without global policy fields" \
    grep -qF "if (config.policySchema.getFields('global').length === 0) document.getElementById('default-policy')?.remove()" "$SRC/main.ts"
# theme.scss: the light (:root) and dark blocks take each --md-sys-color-* from the same manager colour variable
# (KernelSU's colors.css names: primary, onPrimary, secondaryContainer, onSecondaryContainer, ...)
cat > "$W/theme.awk" <<'EOF'
/@media/ { dark = 1 }
/^ *--md-sys-color-[a-z-]+: var\(--[A-Za-z-]+,/ {
    split($0, a, /[:(,]/); name = a[1]; gsub(/ /, "", name)
    if (dark) d[name] = a[3]; else l[name] = a[3]
}
END {
    n = 0
    for (k in l) { if (!(k in d)) continue; n++; if (l[k] != d[k]) { print "     " k ": light " l[k] ", dark " d[k]; bad = 1 } }
    exit (bad || n < 30)
}
EOF
check "theme.scss: light and dark blocks read the same manager colour variable for every --md-sys-color-*" awk -f "$W/theme.awk" "$SRC/theme.scss"
if have node; then
    # replay the decision with the real pattern and the real ConfigIni.support threshold
    PAT=$(sed -n 's|^const TS_FORK_PATTERN = \(/.*/\)$|\1|p' "$IDX")
    MIN=$(sed -n 's|^const MIN_SUPPORTED_VERSION = \([0-9]*\)$|\1|p' "$SRC/conifg/official/config_ini.ts")
    check "backend replay: fork 301 -> legacy, official 246 -> ini, official 245 -> legacy" node -e '
        const pat = eval(process.argv[1]), min = Number(process.argv[2])
        const pick = p => (parseInt(p.versionCode, 10) >= min && !pat.test(Object.values(p).join("\n"))) ? "ini" : "legacy"
        const cases = [
          [{ id: "tricky_store", name: "Example Store Fork", versionCode: "301", author: "example, JingMatrix-style patches" }, "legacy"],
          [{ id: "tricky_store", name: "Tricky Store", versionCode: "246", author: "example" }, "ini"],
          [{ id: "tricky_store", name: "Tricky Store", versionCode: "245", author: "example" }, "legacy"],
        ]
        process.exit(cases.every(([p, want]) => pick(p) === want) && min === 246 ? 0 : 1)' "$PAT" "$MIN"
    # real webui/src modules under node (tests/webui-node.mjs); each case gets an empty scratch root
    # a node without type stripping (the release runner image) cannot load webui/src: those cases skip
    printf 'const n: number = 1\nif (n !== 1) process.exit(1)\n' > "$W/probe.ts"
    ts_ok=0; node "$W/probe.ts" > /dev/null 2>&1 && ts_ok=1
    wn() { # case description
        [ "$ts_ok" = 1 ] || { sk "$2 (node cannot load TypeScript)"; return 0; }
        _r=$(mktemp -d "$W/wn.XXXXXX") && check "$2" node "$ROOT/tests/webui-node.mjs" "$SRC" "$_r" "$1"
    }
    wn module-visible "config.ts: runtime webroot = this module's link -> hidden, real directory -> visible (TEESimulator too)"
    wn keybox-check "keybox.ts: only a document with a complete Key/PrivateKey block replaces keybox.xml, the bundled AOSP keybox passes (F60)"
    wn tees-empty-profile "TEESimulator: a profile left without apps is not written (refused whole file) (F64)"
    wn tees-new-profile "TEESimulator: a new profile does not copy applyProperties/autoIncludeNewApps (F65)"
    wn legacy-blocks "config_legacy.ts: security_patch.txt [package] blocks kept on a default-policy save (F55)"
    wn legacy-untouched "config_legacy.ts: a target-list save leaves security_patch.txt as it was (F57)"
    wn legacy-all "config_legacy.ts: one date for all three levels is written as all=, and reads back the same"
    wn inline-comments "config_legacy.ts: target.txt entry with a comment behind it is that app, a save keeps the comment above it"
    wn omk-grammar "config_ohmykeymint.ts: os_version 0-99 and real patch dates only, as OhMyKeymint loads them (F67)"
    wn omk-boot-hash "dialog/prop.ts: the boot hash goes into OhMyKeymint vb_hash only when that field accepts it"
    wn policy-button-style "dialog.scss styles the element PolicyEditor renders for a schema button and its variant (TEESimulator delete profile: error)"
    wn boot-hash-shell "cli.ts setBootHash: the typed boot hash reaches resetprop as one literal argument, nothing expanded"
    wn boot-hash-live "dialog/prop.ts: the boot hash set live is the value module/prop.sh applies from the saved boot_hash"
    wn keybox-repo-browser "keybox/repo/repo.ts: the third-party keybox repo opens in the browser, never framed next to the root bridge"
    wn customkb-import "keybox/custom.ts: an imported config never replaces an existing entry and brings no script (run as root on tap)"
    wn policy-header "app_list.ts: the policy dialog header shows the app label as text, the package below it"
    wn ini-comments "config_ini.ts: config.ini comment lines survive a save (in place, moved down with an unticked target, gone with a removed app section)"
    wn legacy-target-comments "config_legacy.ts: target.txt comment lines survive a save (in place, moved down with an unticked target)"
    wn customkb-same-name "keybox/custom.ts: with entries that share a name, long-press edits and removes the entry pressed (the first one too)"
    wn download-path "cli.ts downloadFile: curl and busybox wget run as root with no app-writable directory in PATH"
    wn update-check-superseded "update.ts: a stable check overtaken by turning updates off leaves module.prop alone, overlapping checks both report the update"
    wn main-update-channel "main.ts: update channel set to disable hides the update card and module.prop at once, also when a check answers later"
    wn update-changelog-since-installed "update.ts: the update dialog lists every changelog section since the installed version, the newest only when the installed one has none"
    wn file-selector-cd "file_selector.ts: a directory it cannot enter is listed empty, not with the shell's working directory or the previous listing"
    # the case runs the listing under bash -O xpg_echo (echo expanding backslash escapes, as the device sh does)
    if have bash; then wn file-selector-backslash "file_selector.ts: a file name with a backslash is listed and opened as it is under an echo that expands escapes"
    else sk "file_selector.ts backslash file name case (no bash)"; fi
    wn legacy-keybox-section "config_legacy.ts: a new target goes above the first [name.xml] keybox section (F68)"
    wn qwq233-fork "qwq233 TrickyStore (author 5ec1cff, James Clef): no leaf-hack mode, no security_patch.txt editor or write; other runtimes unchanged (OD2)"
    wn legacy-grammar "config_legacy.ts: patch fields accept the documented values and today, 14 characters (F53/F56/F66)"
    wn tees-default "TEESimulator: no default profile recreated by a save, only for an app in no profile (F51)"
    wn tees-delete "TEESimulator: global delete shows and edits the first remaining profile (F52)"
    wn app-label-escape "app_list.ts: a hostile app label and package name are shown as text in the card, not as markup"
    wn guide-local "dialog/i18n.ts: the translation guide is read from the bundled ./locales/GUIDE.md, a read failure says so"
    wn update-integrity "dialog/update.ts: a zip whose sha256 differs from update.json is not installed and the snackbar names the integrity failure"
    wn update-own-file "update.ts: the zip that was checked is the one installed, whatever a second download writes at the same time"
    wn update-closed-pages "update.ts: zips of pages closed during a download do not pile up"
    wn update-old-copies "update.ts: a checked copy left by a page closed during the install goes with a later update, a recent one stays"
    wn download-one-fallback "cli.ts downloadFile: a failed curl starts one wget, also when the manager reports error and exit"
    wn download-limits "cli.ts downloadFile: curl and the wget fallback are bounded in size and in total time"
    wn help-keybox-repo "dialog/help.ts: Help explains the keybox Repo entry (external site, save to Download, then Local)"
    wn local-not-keybox "keybox.ts setLocalKey: a picked file that is not XML or not a keybox says so and leaves keybox.xml; a keybox file is set"
    wn deselect-feedback "app_list.ts deselectUnnecessary: offline it uses the shipped more-exclude.json; the snackbar gives the number of apps deselected and says when the online list was unavailable"
    wn about-no-locales-button "dialog/about.ts: no translation bundle button (there is no locale hot-update)"
    wn ini-roundtrip "config_ini.ts: config.ini read, saved and read again keeps sections, targets with ! and ?, per-app policies; a comment is no target"
    wn denylist-suffix "app_list.ts: select-from-denylist skips packages targeted with ! or ? (F41)"
    wn keybind-text-field "keybind.ts: Ctrl shortcuts stay text editing in text fields, Escape still handled (F39)"
    wn search-show-once "search_bar.ts: show() while open pushes no second history entry (F46b)"
    wn search-refresh "search_bar.ts: a filter typed in the search bar still applies after Save, Refresh and the system app dialog re-render the list"
    wn history-consume-race "history.ts: the popstate of consume() leaves a dialog opened after it alone; Back closes the top entry once"
    wn i18n-format "i18n.ts t(): %s/%d in order, %1\$d indexed, %% literal, a missing argument keeps its placeholder"
    wn select-all "app_list.ts: Select all targets every card once (a mode suffix kept), Deselect all empties the list; both update the checkboxes"
else
    sk "backend replay and WebUI node replays (no node)"
fi
# security_patch.txt per-package blocks ([com.example.app] ...) are kept verbatim: only the lines above the first header
# are parsed as the default policy, and the file is not deleted while blocks exist
check "config_legacy.ts keeps security_patch.txt per-package blocks" sh -c '
    grep -qF "const [globalPart, packageBlocks] = splitPackageBlocks(spRaw)" "$1" &&
    grep -qF "const policy = parseLegacySecurityPatch(globalPart)" "$1" &&
    grep -qF "if (globalPart || this.#packageBlocks) {" "$1" &&
    grep -qF "return [globalPart, this.#packageBlocks].filter(Boolean).join(" "$1"' sh "$LEG"
check "config_legacy.ts patch fields allow 14 characters (device_default, YYYY-MM-DD)" [ "$(grep -c 'maxlength: 14,' "$LEG")" = 3 -a "$(grep -c 'maxlength: [68],' "$LEG")" = 0 ]
# a target-list save that did not change the default policy leaves security_patch.txt alone ("no" values and comments kept)
check "config_legacy.ts writes or deletes security_patch.txt only when the default policy changed since read()" sh -c '
    grep -A1 "protected patchState(data: ConfigData): string {" "$1" | grep -qF "return JSON.stringify(data.default_policy ?? null)" &&
    grep -qF "this.#readPolicy = this.patchState(data)" "$1" &&
    grep -A1 "const policyNow = this.patchState(data)" "$1" | grep -qF "if (this.patchFile && policyNow !== this.#readPolicy) {" &&
    grep -qF "this.#readPolicy = policyNow" "$1"' sh "$LEG"
# a failed module download leaves no partial zip behind
check "update.ts deletes the partial zip when the download throws" \
    sh -c 'grep -A2 "await this.#downloadFile(url, download).catch(async (error) => {" "$1" | grep -qF "await file.delete(download).catch(() => {})"' sh "$SRC/update.ts"
# WebUI updater installs a module zip only when its sha256 equals update.json's zipSha256
UT="$SRC/update.ts"
check "update.ts passes update.json zipSha256 to the installer" grep -qF 'return this.#downloadAndInstall(data.zipUrl, data.zipSha256)' "$UT"
check "update.ts requires a 64-hex zipSha256 before downloading" grep -qF "if (!/^[0-9a-f]{64}\$/.test(expected)) throw new UpdateIntegrityError('update.json has no valid zipSha256')" "$UT"
check "update.ts hashes its own copy of the zip and refuses a mismatch before installModule" sh -c '
    h=$(grep -n "cp '"'"'\${download}'"'"' '"'"'\${zip}'"'"' && sha256sum '"'"'\${zip}'"'"'\`)" "$1" | cut -d: -f1 | head -n1)
    m=$(grep -n "throw new UpdateIntegrityError('"'"'module.zip sha256 mismatch'"'"')" "$1" | cut -d: -f1 | head -n1)
    i=$(grep -n "await this.#cli.installModule(zip)" "$1" | cut -d: -f1 | head -n1)
    [ -n "$h" ] && [ -n "$m" ] && [ -n "$i" ] && [ "$h" -lt "$m" ] && [ "$m" -lt "$i" ]' sh "$UT"

# --- release cleanup (module-ci.sh release): delete only a release the forge still reports as a draft.
# The publish PATCH may be applied by the forge while its reply is lost; deleting on "PUBLISHED != 1"
# alone then removes a published release. Real: log/die/jget/api/cleanup and the publish statements
# (REQ= .. PUBLISHED=1) cut from .forgejo/module-ci.sh; stubbed: curl (fake forge at https://forge.invalid).
if command -v bash >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    RW="$W"/release-cleanup; mkdir -p "$RW/bin"
    {
        echo 'set -euo pipefail'
        echo 'API=https://forge.invalid/api/v1/repos/example/mod RELEASE_ID=7 PUBLISHED=0 SRC_SHA=0123456789abcdef0123456789abcdef01234567'
        echo 'DRAFT_REQUESTED=0 TAG=v9.9-ci7 REQ={}'
        echo 'AUTH_DIR=$(mktemp -d) AUTH_H=$AUTH_DIR/header; : > "$AUTH_H"'
        sed -n '/^log() {/p; /^die() {/p; /^jget() {/,/^print(d)/p; /^api() {/,/^}/p; /^cleanup() {/,/^}/p' "$ROOT/.forgejo/module-ci.sh"
        echo 'trap cleanup EXIT'
        echo 'if [ "$1" = create ]; then RELEASE_ID=""'
        sed -n '/^DRAFT_REQUESTED=1$/,/^RELEASE_ID="\$(api POST \/releases /p' "$ROOT/.forgejo/module-ci.sh"
        echo 'elif [ "$1" = publish ]; then'
        sed -n '/^REQ="\$(python3 -I -c .import json,sys;print(json.dumps({"draft":False/,/^PUBLISHED=1$/p' "$ROOT/.forgejo/module-ci.sh"
        echo 'else die "upload failed"; fi'
    } > "$RW/rel.sh"
    # fake curl: logs "METHOD URL"; POST exits $POST_RC, PATCH $PATCH_RC; GET of the release answers draft=$DRAFT or fails (DRAFT=fail)
    cat > "$RW/bin/curl" <<EOF
#!/bin/sh
m=GET; p=; for a in "\$@"; do [ "\$p" = -X ] && m=\$a; p=\$a; u=\$a; done
echo "\$m \$u" >> "$RW/calls"
case "\$m" in
  POST) exit "\${POST_RC:-0}" ;;
  PATCH) exit "\${PATCH_RC:-0}" ;;
  GET) [ "\$DRAFT" = fail ] && exit 22; printf '{"id": 7, "draft": %s}' "\$DRAFT" ;;
esac
EOF
    chmod 755 "$RW/bin/curl"
    rel() { rel_mode=$1; shift; : > "$RW/calls"; env PATH="$RW/bin:$PATH" TMPDIR="$RW" "$@" bash "$RW/rel.sh" "$rel_mode" > "$RW/err" 2>&1; }
    if ! grep -q '^PUBLISHED=1$' "$RW/rel.sh" || ! grep -q '^cleanup() {' "$RW/rel.sh" || ! grep -q '^api() {' "$RW/rel.sh"; then
        ko "release cleanup: cleanup()/api()/publish statements not found in module-ci.sh"
    else
        rel publish PATCH_RC=28 DRAFT=false; rc=$?
        if [ "$rc" -ne 0 ] && grep -q '^PATCH ' "$RW/calls" && ! grep -q '^DELETE ' "$RW/calls"; then
            ok "release cleanup: failed PATCH, forge reports published: release kept, job fails"
        else ko "release cleanup: failed PATCH, published (rc=$rc): $(tr '\n' ';' < "$RW/calls")"; fi
        rel upload DRAFT=true; rc=$?
        if [ "$rc" -ne 0 ] && grep -qx 'DELETE https://forge.invalid/api/v1/repos/example/mod/releases/7' "$RW/calls"; then
            ok "release cleanup: failure before publish deletes the draft"
        else ko "release cleanup: draft not deleted (rc=$rc): $(tr '\n' ';' < "$RW/calls")"; fi
        rel publish PATCH_RC=28 DRAFT=fail; rc=$?
        if [ "$rc" -ne 0 ] && ! grep -q '^DELETE ' "$RW/calls" && grep -q 'release 7' "$RW/err"; then
            ok "release cleanup: unreadable state: nothing deleted, release id logged"
        else ko "release cleanup: unreadable state (rc=$rc): $(tr '\n' ';' < "$RW/calls")"; fi
        rel publish DRAFT=false; rc=$?
        if [ "$rc" -eq 0 ] && ! grep -q '^DELETE ' "$RW/calls"; then
            ok "release cleanup: good publish deletes nothing, exit 0"
        else ko "release cleanup: good publish (rc=$rc): $(tr '\n' ';' < "$RW/calls")"; fi
        rel create POST_RC=28 DRAFT=true; rc=$?
        if [ "$rc" -ne 0 ] && grep -q '^POST ' "$RW/calls" && ! grep -q '^DELETE ' "$RW/calls" \
          && grep -q 'the draft request for v9.9-ci7 failed or its reply was lost' "$RW/err" && ! grep -q 'unbound variable' "$RW/err"; then
          ok "release cleanup: failed or unanswered draft request: tag logged for a check by hand"
        else ko "release cleanup: lost draft reply (rc=$rc): $(tr '\n' ';' < "$RW/err")"; fi
    fi
else
    sk "release cleanup (no bash/python3)"
fi

# build step (module-ci.sh build): whatever the build user started is killed after the build,
# failed or not. setpriv and chown are stubs: the stub records a kill and never runs it (here the
# test user may well be the build uid, and `kill -9 -- -1` would end this session).
if ! command -v bash >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then
    sk "module-ci.sh build step (bash/git missing)"
else
    BW="$(mktemp -d "$W/case.XXXXXX")"; mkdir -p "$BW/bin"
    cat > "$BW/bin/setpriv" <<'EOF'
#!/bin/sh
# the kill gets PATH only: the log it writes to is the one "current" beside this stub names
_d=$(dirname "$0"); _log=$(cat "$_d/current")
case " $* " in *" kill "*)
    echo "kill-requested $*" >> "$_log"
    env > "$_log.env"
    # a kill that fails: its exit status is in kill.rc
    [ ! -f "$_d/kill.rc" ] || exit "$(cat "$_d/kill.rc")"
    exit 0 ;;
esac
while [ $# -gt 0 ]; do case "$1" in --*) shift ;; *) break ;; esac; done
exec "$@"
EOF
    printf '#!/bin/sh\nexit 0\n' > "$BW/bin/chown"
    chmod 755 "$BW/bin/setpriv" "$BW/bin/chown"
    # build_step <ok|hardlink|failed>: a work tree with this module-ci.sh and a conf whose build() passes, hard-links a file
    # from outside into its output, or fails
    build_step() {
        _b="$BW/$1"; mkdir -p "$_b/.forgejo"
        cp "$ROOT/.forgejo/module-ci.sh" "$_b/.forgejo/"
        if [ "$1" = ok ]; then
            printf 'build() { echo zip > "$OUT/module.zip"; }\n' > "$_b/.forgejo/module-ci.conf"
        elif [ "$1" = hardlink ]; then
            # a hard link is a regular file: root's write of desc would land in the linked file
            printf 'keep\n' > "$BW/outside"
            printf 'build() { echo zip > "$OUT/module.zip"; ln "%s" "$OUT/desc"; }\n' "$BW/outside" > "$_b/.forgejo/module-ci.conf"
        else
            printf 'build() { echo "stub build failed" >&2; return 1; }\n' > "$_b/.forgejo/module-ci.conf"
        fi
        (cd "$_b" && git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm t) > /dev/null 2>&1
        : > "$_b/setpriv.log"; echo "$_b/setpriv.log" > "$BW/bin/current"
        if [ "$(PATH="$BW/bin:$PATH" command -v setpriv)" != "$BW/bin/setpriv" ]; then
            ko "build step $1: setpriv stub not first on PATH, not run"; return
        fi
        _rc=0
        (cd "$_b" && env PATH="$BW/bin:$PATH" SERVER_URL=https://forge.invalid \
            REPOSITORY=owner/repo BASE_SHA="$(git rev-parse HEAD)" bash .forgejo/module-ci.sh build "$_b") > "$_b/out.log" 2>&1 || _rc=$?
        if [ "$1" = ok ]; then _want=0; [ -f "$_b/.ci-out/module.zip" ] && _res=zip || _res=missing
        elif [ "$1" = hardlink ]; then _want=1; [ "$(cat "$BW/outside")" = keep ] && grep -q "is not a regular file" "$_b/out.log" && _res=refused || _res=missing
        else _want=1; grep -q "stub build failed" "$_b/out.log" && _res=stub-failure || _res=missing; fi
        if [ "$([ "$_rc" = 0 ] && echo 0 || echo 1)" = "$_want" ] && [ "$_res" != missing ] \
            && ! grep -q "unbound variable" "$_b/out.log" && grep -q 'kill-requested .*--reuid=1000 .*kill -9 -- -1' "$_b/setpriv.log"; then
            ok "module-ci.sh build step $1: exit as expected, build user's processes killed"
        else
            ko "module-ci.sh build step $1 (rc=$_rc, $_res, kills: $(grep -c kill-requested "$_b/setpriv.log")): $(tail -n 2 "$_b/out.log" | tr '\n' ' ')"
        fi
    }
    build_step ok
    build_step failed
    build_step hardlink
    # The runner gives the next step, which has the release token, what its command files hold: they are closed to
    # the build user while his code runs, and a changed one stops the step. cmd_step <name> <body of build()>
    # [VAR=value ...]: a build step with the files as forgejo-runner makes them (act/runner/step.go: mode 0666 in
    # one folder, GITHUB_* and FORGEJO_* name the same) -> $_rc, $_b/out.log
    ACT="$BW/act"
    cmd_files() {
        rm -rf "$ACT"; mkdir -p "$ACT"; chmod 755 "$ACT"
        for _p in envs.txt pathcmd.txt outputcmd.txt statecmd.txt SUMMARY.md; do : > "$ACT/$_p"; chmod 666 "$ACT/$_p"; done
    }
    cmd_step() {
        _b="$BW/$1"; mkdir -p "$_b/.forgejo"
        cp "$ROOT/.forgejo/module-ci.sh" "$_b/.forgejo/"
        printf 'build() { echo zip > "$OUT/module.zip"; %s; }\n' "$2" > "$_b/.forgejo/module-ci.conf"
        shift 2
        (cd "$_b" && git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm t) > /dev/null 2>&1
        : > "$_b/setpriv.log"; echo "$_b/setpriv.log" > "$BW/bin/current"
        _rc=0
        (cd "$_b" && env PATH="$BW/bin:$PATH" GITHUB_ACTIONS=true FORGEJO_ACTIONS=true FORGEJO_TOKEN=zz-fixture GITHUB_TOKEN=zz-fixture \
            GITHUB_ENV="$ACT/envs.txt" FORGEJO_ENV="$ACT/envs.txt" GITHUB_PATH="$ACT/pathcmd.txt" FORGEJO_PATH="$ACT/pathcmd.txt" \
            GITHUB_OUTPUT="$ACT/outputcmd.txt" FORGEJO_OUTPUT="$ACT/outputcmd.txt" GITHUB_STATE="$ACT/statecmd.txt" \
            FORGEJO_STATE="$ACT/statecmd.txt" GITHUB_STEP_SUMMARY="$ACT/SUMMARY.md" FORGEJO_STEP_SUMMARY="$ACT/SUMMARY.md" \
            SERVER_URL=https://forge.invalid REPOSITORY=owner/repo BASE_SHA="$(git rev-parse HEAD)" "$@" \
            bash .forgejo/module-ci.sh build "$_b") > "$_b/out.log" 2>&1 || _rc=$?
    }
    # refused <message>: the step ended with it; refused_early <message>: before any code of the build user ran
    refused() { [ "$_rc" != 0 ] && grep -q "^ERROR: .*$1" "$_b/out.log"; }
    refused_early() { refused "$1" && [ ! -s "$_b/setpriv.log" ] && [ ! -e "$_b/.ci-out/module.zip" ]; }
    cmd_files
    cmd_step cmd-files "stat -c %a $ACT/* > \"\$OUT/modes\""
    check "build step: the runner's five command files are closed to the build user while his code runs" \
        sh -c '[ "$1" = 0 ] && [ "$(grep -cx 600 "$2")" = 5 ] && [ "$(wc -l < "$2")" -eq 5 ]' sh "$_rc" "$_b/.ci-out/modes"
    check "build step: no job token in the environment of the kill, which the build user can read" \
        sh -c 'grep -q "^PATH=" "$1" && ! grep -q -e zz-fixture -e TOKEN "$1"' sh "$_b/setpriv.log.env"
    for _f in envs.txt pathcmd.txt outputcmd.txt statecmd.txt SUMMARY.md; do
        cmd_files; cmd_step "cmd-line-$_f" "echo BASH_ENV=/evil >> $ACT/$_f"
        check "build step: a line added to $_f stops the step" refused "command files were changed during the build"
    done
    cmd_files; cmd_step cmd-swap "cp -p $ACT/envs.txt $ACT/n; mv $ACT/n $ACT/envs.txt"
    check "build step: an exchanged command file stops the step" refused "command files were changed during the build"
    # the folder above theirs is open to everybody (CopyTarStream in act/container/docker/run.go): theirs can be renamed
    cmd_files; cmd_step cmd-folder "mv $ACT $ACT.old; cp -rp $ACT.old $ACT"; rm -rf "$ACT.old"
    check "build step: an exchanged folder of the command files stops the step" refused "command files were changed during the build"
    cmd_files; chmod 777 "$ACT"; cmd_step cmd-dir :
    check "build step: command files in a folder others can write to stop the step early" refused_early "others can write in the folder"
    cmd_files; mv "$ACT/envs.txt" "$ACT/real"; ln -s real "$ACT/envs.txt"; cmd_step cmd-link :
    check "build step: a command file that is a link stops the step early" refused_early "is not a regular file of this user"
    cmd_files; cmd_step cmd-none : GITHUB_ENV= GITHUB_PATH=
    check "build step: a runner that names no command files stops the step early" refused_early "the runner names no GITHUB_ENV"
    # a kill that failed, or that the build user's code ended first (137): his processes may still run
    for _f in 1 126 137; do
        cmd_files; echo "$_f" > "$BW/bin/kill.rc"; cmd_step "kill-rc-$_f" :; rm -f "$BW/bin/kill.rc"
        check "build step: a kill that ended with $_f stops the step" refused "cannot end the processes of the build user (exit $_f)"
    done
    # upstream_step <unmerged|merged>: the conf names a local upstream repo (nothing is fetched from
    # the network) whose main has a commit the dispatched commit lacks, or none. Unmerged upstream
    # commits stop the build before build() runs; nothing is merged, bundled or recorded as a source
    # sha either way, and main stays the dispatched commit.
    upstream_step() {
        _b="$BW/upstream-$1"; _u="$BW/upstream-$1-repo"; mkdir -p "$_b/.forgejo" "$_u"
        (cd "$_u" && git init -q -b main && printf 'up 1\n' > up && git add -A \
            && git -c user.name=t -c user.email=t@example.invalid commit -qm up1) > /dev/null 2>&1
        cp "$ROOT/.forgejo/module-ci.sh" "$_b/.forgejo/"
        printf 'UPSTREAM_URL=%s\nUPSTREAM_BRANCH=main\nbuild() { echo built > "$OUT/build-ran"; echo zip > "$OUT/module.zip"; }\n' \
            "$_u" > "$_b/.forgejo/module-ci.conf"
        (cd "$_b" && git init -q && git fetch -q "$_u" main && git checkout -q -B main FETCH_HEAD && git add -A \
            && git -c user.name=t -c user.email=t@example.invalid commit -qm fork) > /dev/null 2>&1
        if [ "$1" = unmerged ]; then
            (cd "$_u" && printf 'up 2\n' > up && git -c user.name=t -c user.email=t@example.invalid commit -qam up2) > /dev/null 2>&1
        fi
        : > "$_b/setpriv.log"; echo "$_b/setpriv.log" > "$BW/bin/current"
        _base=$(git -C "$_b" rev-parse HEAD); _rc=0
        (cd "$_b" && env PATH="$BW/bin:$PATH" SERVER_URL=https://forge.invalid \
            REPOSITORY=owner/repo BASE_SHA="$_base" bash .forgejo/module-ci.sh build "$_b") > "$_b/out.log" 2>&1 || _rc=$?
        _head=$(git -C "$_b" rev-parse HEAD)
        if [ "$1" = unmerged ] && [ "$_rc" != 0 ] && [ ! -e "$_b/.ci-out/build-ran" ] && [ "$_head" = "$_base" ] \
            && [ ! -e "$_b/.ci-out/merge.bundle" ] \
            && grep -q 'upstream has new commits: merge and review them in main first' "$_b/out.log"; then
            ok "module-ci.sh build step: unmerged upstream commits stop the build, nothing merged or built"
        elif [ "$1" = merged ] && [ "$_rc" = 0 ] && [ -f "$_b/.ci-out/module.zip" ] && [ "$_head" = "$_base" ] \
            && [ ! -e "$_b/.ci-out/merge.bundle" ] && [ ! -e "$_b/.ci-out/src" ]; then
            ok "module-ci.sh build step: upstream already in main, the dispatched commit is built as it is"
        else
            ko "module-ci.sh build step upstream $1 (rc=$_rc, head moved: $([ "$_head" = "$_base" ] && echo no || echo yes), built: $([ -e "$_b/.ci-out/build-ran" ] && echo yes || echo no)): $(tail -n 2 "$_b/out.log" | tr '\n' ' ')"
        fi
    }
    upstream_step unmerged
    upstream_step merged
fi

# the job builds the dispatched commit even when main has moved since: the steps whose run text
# clones or calls `module-ci.sh build` run against a local bare repo whose main has a commit after
# BASE_SHA. The fixture's .forgejo/module-ci.sh is a marker script that records which commit's copy
# ran; the real pipeline is never reachable from here. Run blocks are read without PyYAML.
wf_dispatched() {
  _wf=$W/workflow
  mkdir -p "$_wf/job" "$_wf/forge/owner" "$_wf/seed/.forgejo" || return 1
  git init -q --bare "$_wf/forge/owner/repo.git" && git init -q "$_wf/seed" || return 1
  for _c in dispatched later-on-main; do
    printf '#!/bin/sh\necho "%s $*" >> "$MARKER_LOG"\n' "$_c" > "$_wf/seed/.forgejo/module-ci.sh"
    (cd "$_wf/seed" && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "$_c") || return 1
    [ "$_c" = dispatched ] && _base=$(git -C "$_wf/seed" rev-parse HEAD)
  done
  git -C "$_wf/seed" push -q "$_wf/forge/owner/repo.git" HEAD:refs/heads/main || return 1
  python3 -I - "$ROOT/.forgejo/workflows/module-release.yml" > "$_wf/steps.sh" <<'PY'
import re, sys
steps, cur = [], None
for l in open(sys.argv[1]).read().split("\n"):
    if re.match(r"^      - name:", l):
        cur = {"run": [], "in": False}; steps.append(cur); continue
    if cur is None:
        continue
    if re.match(r"^        run: \|\s*$", l):
        cur["in"] = True; continue
    m = re.match(r"^        run: (.+)$", l)
    if m:
        cur["run"].append(m.group(1)); continue
    if cur["in"]:
        if l.startswith("          ") or not l.strip():
            cur["run"].append(l[10:])
        else:
            cur["in"] = False
for st in steps:
    text = "\n".join(st["run"])
    if "git clone" in text or "module-ci.sh build" in text:
        print("(\n" + text + "\n)")
PY
  : > "$_wf/marker.log"
  (cd "$_wf/job" && env SERVER_URL="file://$_wf/forge" REPOSITORY=owner/repo BASE_SHA="$_base" \
    MARKER_LOG="$_wf/marker.log" sh "$_wf/steps.sh") > "$_wf/out.log" 2>&1 || { tail -n 2 "$_wf/out.log"; return 1; }
  [ "$(git -C "$_wf/job/src" rev-parse HEAD)" = "$_base" ] && [ "$(cat "$_wf/marker.log")" = "dispatched build src" ] \
    || { echo "     ran: $(tr '\n' ';' < "$_wf/marker.log")"; return 1; }
}
if command -v python3 >/dev/null 2>&1 && command -v git >/dev/null 2>&1; then
  check "workflow: checkout and build use the dispatched commit after main moved" wf_dispatched
else
  sk "workflow dispatched-commit check (needs python3 and git)"
fi

if command -v bash >/dev/null 2>&1; then
# release env: an environment entry whose name is no shell identifier stays exported in bash and
# reaches every child; release mode must drop it. Real: the start block cut from module-ci.sh, then a
# child (env) that records its environment.
XW="$W/release-xenv"; rm -rf "$XW"; mkdir -p "$XW"
{ echo 'set -euo pipefail'; sed -n '/^# bash hands environment entries whose names are no shell identifier/,/^fi$/p' "$ROOT/.forgejo/module-ci.sh"; echo 'env > "$XENV_OUT"'; } > "$XW/x.sh"
if (cd "$XW" && env 'X-TOKEN=fixture' 'A.B-TOKEN=fixture' XENV_OUT="$XW/env" bash "$XW/x.sh" release) > "$XW/err" 2>&1 && grep -q '^XENV_OUT=' "$XW/env" && ! grep -q -e '^X-TOKEN=' -e '^A\.B-TOKEN=' "$XW/env"; then
    ok "release env: an environment entry whose name is no shell identifier (X-TOKEN=..., A.B-TOKEN=...) reaches no child of release mode, the other variables do"
else
    ko "release env: an environment entry whose name is no shell identifier (X-TOKEN=..., A.B-TOKEN=...) reaches no child of release mode, the other variables do: $(grep -c -e '^X-TOKEN=' -e '^A\.B-TOKEN=' "$XW/env" 2>/dev/null) in the child, $(tail -n 1 "$XW/err")"
fi

# release token: the token is a shell variable of module-ci.sh only; no child (curl, git, python3,
# unzip) carries it in its environment, and the workflow's fetch of module-ci.sh runs without it.
# Real: the statements from the RELEASE_TOKEN check through git_auth(), cut from module-ci.sh, and
# the Release step's run block, cut from the workflow; stubbed: curl, git and bash, which record
# whether RELEASE_TOKEN is in their environment.
EW="$W/release-env"; mkdir -p "$EW/bin"
{
    echo 'set -euo pipefail'
    echo 'SERVER_URL=https://forge.invalid REPOSITORY=example/mod'
    awk '/^: "\$\{RELEASE_TOKEN:\?\}"/ { on = 1 } on { print } on && /^git_auth\(\) \{/ { g = 1 } g && /^}$/ { exit }' "$ROOT/.forgejo/module-ci.sh"
    echo 'api GET /releases > /dev/null'
    echo 'git_auth version > /dev/null'
} > "$EW/env.sh"
awk '/- name: Release/ { r = 1; next }
     r && !on && /^ *run: \|/ { match($0, /^ */); ind = RLENGTH + 2; on = 1; next }
     on && /^ *$/ { print ""; next }
     on { if (match($0, /^ */) && RLENGTH >= ind) { print substr($0, ind + 1); next } exit }' "$ROOT/.forgejo/workflows/module-release.yml" > "$EW/step.sh"
for t in curl git bash; do
    printf '#!/bin/sh\nif [ -n "${RELEASE_TOKEN+x}${FORGEJO_TOKEN+x}${GITHUB_TOKEN+x}" ]; then echo "%s token-in-env"; else echo "%s clean"; fi >> "%s"\n' "$t" "$t" "$EW/calls" > "$EW/bin/$t"
    chmod 755 "$EW/bin/$t"
done
REALBASH="$(command -v bash)"
: > "$EW/calls"
if ! grep -q '^git_auth() {' "$EW/env.sh" || ! grep -q '^api() {' "$EW/env.sh"; then
    ko "release token: RELEASE_TOKEN check, api() or git_auth() not found in module-ci.sh"
elif env PATH="$EW/bin:$PATH" TMPDIR="$EW" FORGEJO_TOKEN="$(printf 'fixture-%s' forge)" GITHUB_TOKEN="$(printf 'fixture-%s' gh)" RELEASE_TOKEN=fixture-token RUN_NUMBER=7 "$REALBASH" "$EW/env.sh" > "$EW/err" 2>&1 \
    && [ "$(sort "$EW/calls" | tr '\n' ' ')" = "curl clean git clean " ]; then
    ok "release token: module-ci.sh runs curl and git without RELEASE_TOKEN, FORGEJO_TOKEN or GITHUB_TOKEN in their environment"
else
    ko "release token: in a child's environment: $(tr '\n' ' ' < "$EW/calls") $(tail -n 1 "$EW/err")"
fi
: > "$EW/calls"
if ! grep -q 'module-ci.sh release' "$EW/step.sh"; then
    ko "release token: the Release step's run block was not found in the workflow"
elif (cd "$EW" && env PATH="$EW/bin:$PATH" FORGEJO_TOKEN="$(printf 'fixture-%s' forge)" GITHUB_TOKEN="$(printf 'fixture-%s' gh)" RELEASE_TOKEN=fixture-token SERVER_URL=https://forge.invalid \
        REPOSITORY=example/mod BASE_SHA=0123 RUN_NUMBER=7 "$REALBASH" -e step.sh) > "$EW/step.err" 2>&1 \
    && [ "$(tr '\n' ' ' < "$EW/calls")" = "curl clean bash token-in-env " ]; then
    ok "release token: the Release step fetches module-ci.sh without RELEASE_TOKEN, FORGEJO_TOKEN or GITHUB_TOKEN, the script gets it"
else
    ko "release token: Release step children: $(tr '\n' ' ' < "$EW/calls") $(tail -n 1 "$EW/step.err")"
fi

else
    sk "release token environment (no bash)"
fi

if have bash; then
# module-ci.sh prop_get under pipefail, cut from the script and run as it runs it: the first value of
# a key with many lines (module.prop in the zip is build-user data), not a SIGPIPE exit (status 141,
# no error line) from a reader that quits after line 1
PGD="$W/pipefail"; mkdir -p "$PGD"
{ printf 'id=x\nversion=v1-first\n'; awk 'BEGIN { for (i = 0; i < 40000; i++) print "version=v0-dup" }'; } > "$PGD/module.prop"
pg_out=$(bash -c 'set -euo pipefail; eval "$(sed -n "/^prop_get() /p" "$1")"; v="$(prop_get version "$2")"; echo "v=$v"' _ "$CI" "$PGD/module.prop" 2>&1); pg_rc=$?
check "release: prop_get of a key on 40000 lines under pipefail: the first value, no SIGPIPE exit" [ "$pg_rc:$pg_out" = "0:v=v1-first" ]
else
    sk "release prop_get under pipefail (no bash)"
fi

if have bash && have python3 && have git; then
# module-ci.sh notes() and the body lines after it, cut from the script and run in a release clone
# whose update.json names the last release 1.0-ci4: the changelog section headed "... after 1.0-ci4"
# as written (backticks, $, quotes, a versionCode line) after a blank line, not the older section or
# what follows "---"; with no such section the body stays as it was
NTD="$W/notes"
rm -rf "$NTD"; mkdir -p "$NTD"; git init -q "$NTD"
printf '%s\n' '{"version": "1.0-ci4", "versionCode": 5}' > "$NTD/u.json"
printf '%s\n' '# Changelog' '' '### Fork fixes after 1.0-ci3' '' '* an older fix' '' '### Fork fixes after 1.0-ci4' '' \
    '* a `ctl.sh` fix for $HOME "quoted"' 'versionCode 9999' '' '---' '' '## 0.9' '' '* upstream text' > "$NTD/CL.md"
(cd "$NTD" && git add -A && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm c)
nt_prog='/^notes() {/,/^\[ -z "$NOTES" \] || BODY=/p'
nt_run() { (cd "$NTD" && CHANGELOG_PATH=CL.md UPDATE_JSON_PATH=u.json SRC_SHA="$(git rev-parse HEAD)" BODY="$(printf 'Built by module-release #1.\nversionCode 6')" \
    bash -c 'set -euo pipefail; eval "$(sed -n "$2" "$1")"; printf "%s" "$BODY"' _ "$CI" "$nt_prog" 2>&1); }
nt_got=$(nt_run)
nt_want=$(printf '%s\n' 'Built by module-release #1.' 'versionCode 6' '' '### Fork fixes after 1.0-ci4' '' '* a `ctl.sh` fix for $HOME "quoted"' 'versionCode 9999')
printf '%s\n' '{"version": "1.0-ci5", "versionCode": 6}' > "$NTD/u.json"
(cd "$NTD" && git add -A && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm c)
nt_none=$(nt_run)
nt_none_want=$(printf 'Built by module-release #1.\nversionCode 6')
check "release body: the changelog section after the last release, as written, after a blank line; not the older one or what follows ---" [ "$nt_got" = "$nt_want" ]
check "release body: no changelog section after the last release: the body as it was" [ "$nt_none" = "$nt_none_want" ]
else
    sk "release body (needs bash, python3, git)"
fi

# the whole release mode against a local bare repository: main moves, the reply of the push is lost, or a
# newer release wrote the feed
if have bash && have python3 && have git && have unzip; then
    for c in moved lost newer; do
        out=$(TMPDIR="$W" sh "$ROOT/tests/release-update-push.sh" "$c" 2>&1) && ok "$out" || ko "$out"
    done
else
    sk "release update.json push (needs bash, python3, git, unzip)"
fi

echo "passed $pass failed $fail skipped $skip"
[ "$fail" = 0 ]
