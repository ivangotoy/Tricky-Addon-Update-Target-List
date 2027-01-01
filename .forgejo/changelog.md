### v5.0-beta.4-ci20

- update: an old checked copy of the zip is removed by the next update
- update: zips of closed pages do not pile up
- update: root downloads have a limit of size, the wget fallback one of time
- update: the zip that is installed is the one whose sha256 was checked
- tests: the build step stops when the folder of the command files was exchanged
- lite script: an app's package name cannot keep a default package out of target.txt
- release: the build user cannot write into the release step or read the job token
- README and help: TrickyStore OSS, default policy values depend on the installed module
- release: redo the update.json commit when main moved before its push
- feat: merge security patch if the parsed date is the same
- feat: support TrickyStore OSS
- The release job really ends what the build left running

### v5.0-beta.4-ci19

- webui: vite 8.3.7 (CVE-2026-140097, GHSA-p4f5-76q4-ffq7)
- module-ci.sh: the changelog section of the release goes into its body
- module-ci.sh: prop_get reads to the end so sed cannot die of SIGPIPE
- module-ci.sh: read the build description without a pipe reader that quits early

### v5.0-beta.4-ci18

- tests: turning updates off hides the update card and the module at once, also when a check answers later
- Deselect Unnecessary: try the mirror when GitHub answers with something that is not the list
- Search: a typed filter stays applied after Save, Refresh or adding system apps
- Deselect all: clear the mode colour of every app
- tests: update dialog notes start at the update's own section and show a changelog without it whole

### v5.0-beta.4-ci17

- Deselect Unnecessary: a reply that is not the list counts as offline
- tests: Select all and Deselect all update the target list and the checkboxes
- tests: History keeps a dialog opened between consume() and its popstate
- tests: i18n.t placeholder formatting (%s, %d, %1$d, %%)
- Deselect Unnecessary: use the shipped exclude list when offline
- update dialog: list every release since the installed version

### v5.0-beta.4-ci16

- webui: keep the update card right when updates are turned off and on during a check

### v5.0-beta.4-ci15

- tests: check en.xml has both Deselect unnecessary messages with a count
- tests: the per-app policy dialog shows the app label as text
- tests: release notes ignore a previous tag that moved off the released history
- webui: keep comment lines in config.ini and target.txt when saving
- webui: edit and remove the custom keybox entry that was long-pressed
- webui: let overlapping update checks both report an available update
- webui: ignore an update check that a newer check or turning updates off overtook
- release build: drop the GitHub URL names the Forgejo update patch leaves unread
- webui: remove the disabled translation download
- module: remove the unused download entry from get_extra.sh
- install: fix the old TA_utl keybox link when its WebUI has more or fewer than one index file
- release notes: list commits pushed while the previous release ran

### v5.0-beta.4-ci14

- tests: read, save and read again a TrickyStore config.ini
- webui: remove the About button that updates the translation bundle
- webui: report how many apps Deselect unnecessary unticked
- webui: say when the picked local keybox file is not a keybox
- webui: explain the keybox Repo entry in Help
- webui: say when an update fails its checksum check
- webui: read the bundled translation guide instead of fetching it
- release: show this fork's release notes in the update dialog
- fix: don't enforce lowercase in policy TextField
- fix: escape app name to prevent code injection
- release: drop environment entries whose names are no shell identifier
- release: keep the forge's automatic token out of module-ci.sh's children
- release: fetch module-ci.sh without the forge token in curl's environment
- ci: run the release on the runner without the SDK and Gradle cache mounts
- release: stop on unmerged upstream commits instead of merging them at run time
- release: keep the release token out of the environment of child processes
