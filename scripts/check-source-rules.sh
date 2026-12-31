#!/usr/bin/env bash
# Every check of the source tree that has to pass before an image is built or a dev instance is synced: the one list for
# scripts/build-os.sh, scripts/sync-all.sh and scripts/test-all.sh. A new check gets its line here and nowhere else.
# All of them run, also after one failed; the end names those that failed.
# scripts/test/check-source-rules.test.mjs fails on a check that is in no list.
#   scripts/check-source-rules.sh          run them
#   scripts/check-source-rules.sh --list   only their names
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

rules() { cat <<'RULES'
check-agent-runtime-docs.mjs  # the agent guides open, and no paragraph is copied
check-cli-single-definition.mjs  # os-cfg and the os tool: every command defined once (CliGroup specs)
check-sync-deletes.mjs  # a sync deletes only what the shared guard lets go
check-tests-are-run.mjs  # every test file is run by scripts/test-all.sh, or says why not
check-close-guard.mjs  # every way to close a window asks about unsaved work first
check-shared-modes.py  # a mode for others is set whatever the umask of the unit is
check-installer-other-systems.py  # nothing is forced on another system's file system, and no repair of it agreed to
check-root-downloads.py  # what root downloads and installs, merges or boots is signed
check-build-downloads.py  # so is what the build and its tools download
check-account-groups.py  # groups an account gets
check-network-listeners.py  # every listener is known
check-security-denylist.mjs  # constructs that are never right
check-model-rights.mjs  # no default and no built-in AI model with a limit on its use
check-root1-authorization.py  # root decides: every Root1 method has one class, checked by root
check-new-units-enabled.py  # a unit new in a release also starts on computers that update to it
check-rust-tls.py  # Rust programs that open web addresses can open https:// and wss:// ones
check-static-library-notices.py  # licence texts and sources of the libraries built into the speech programs
check-availability-single-source.mjs  # one connectivity signal: no ad hoc online checks (TASK-890)
check-sandbox-reach.mjs  # installed apps: one sandbox, one permission list, both reviewed
check-server-fetches.mjs  # supplied addresses are opened by the vetted fetcher
check-client-html-sinks.mjs  # text from outside reaches a page only through the shared renderer
check-written-words.mjs  # what a person wrote is marked, so a language change never rewords it
check-client-controls.mjs  # every button has a name, the keyboard focus stays visible
i18n-tool.js --check  # every text is translated in the five languages, with the words of the glossary
generate-initrd-unlock-strings.py --check  # so are the texts of the recovery key prompt
check-text-field-keys.mjs  # text editing keys belong to the text field: no handler or binding takes them
check-oom-policy.py  # a program ended for lack of memory never takes its whole unit with it
check-desktop-entries.mjs  # every program that a desktop entry starts is in the image
check-box-network.py  # a Box gets its network only through the program that the firewall can tell apart
check-machine-parts.py  # every device Machines can give a virtual machine has its parts in the image
check-link-app-name.mjs  # people read "AppMage Link", exactly so, in every language
check-ui-tokens.mjs  # themes and settings reach every style: no new written-out colours, sizes, shadows
check-edit-menu.mjs  # every text field has its right-click menu
check-wayfire-ini-writer.mjs  # settings change wayfire.ini only through the one locked writer
check-page-policy.mjs  # the pages' content policy matches their inline scripts
check-unhandled-failures.mjs  # errors nobody handled reach one listener, which never covers a working window
check-swallowed-code.mjs  # no comment swallows code (joined lines)
check-protected-places.mjs  # secret and Assistant files come from one registry (user-data-paths.js)
check-child-environment.mjs  # started programs get a built environment, never the server's
check-child-input.mjs  # a program that ended early is a failure its caller hears of
check-shell-commands.mjs  # no shell command is built from a value: programs get their arguments as a list
check-setting-readers.mjs  # a setting a person can change is read by something
check-undeclared-names.mjs  # server code uses no name it neither imports nor declares
check-client-imports.mjs  # client code imports only names the browser gets
check-shell-bridge.mjs  # who shows the system origin, what an address may say, what a route may return
check-time-since-start.mjs  # a permission ends by the time since the start, not by a clock that can be set
check-lifetimes.mjs  # what ends by itself (tokens, keys, leases) says who renews it
check-session-owner.mjs  # work in the background knows whose session it is, also in the live session
check-compositor-listeners.mjs  # our compositor plugins listen only through the wrapper that lets go by itself
check-screen-lock.mjs  # the compositor holds the screen lock, and only the right password gives it back
check-rust-modules-once.mjs  # a program uses its library's modules (two copies do not share their statics)
check-start-texts.py  # and in every language they fit Plymouth and the screen, with letters the boot image has
check-private-names.mjs  # no third-party project or client names in the repo (list outside the repo)
check-test-home.mjs  # every way to start a test gives it a home of its own, never the person's
generate-agent-catalogue.mjs --check  # every capability described, classed and checkable (TASK-640)
check-losing-commands.mjs  # a new command that can lose work takes the document the person was asked about
check-automation-catalog.mjs  # the automation steps are in the catalogue
check-creator-coverage.mjs  # the app builder knows every capability
check-container-images.mjs  # every container image is named with its registry
check-getservice-await.mjs  # getService() is awaited: without that the caller gets a promise instead of the service
RULES
}

failed=()
count=0
while read -r name rest; do
    [[ -n "$name" ]] || continue
    if [[ "${1:-}" == --list ]]; then echo "$name"; continue; fi
    count=$((count + 1))
    args=()
    [[ "$rest" == --check* ]] && args=(--check)
    case "$name" in
        *.py) python3 "scripts/$name" "${args[@]}" ;;
        *) node "scripts/$name" "${args[@]}" ;;
    esac </dev/null || { echo "FAILED: scripts/$name" >&2; failed+=("$name"); }
done < <(rules)
[[ "${1:-}" == --list ]] && exit 0
(( ${#failed[@]} == 0 )) || { echo "Source rules: ${#failed[@]} of $count failed: ${failed[*]}" >&2; exit 1; }
echo "Source rules: all $count passed"
