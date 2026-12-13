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
