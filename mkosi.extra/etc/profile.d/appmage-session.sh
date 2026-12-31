# A login without the desktop (SSH, a text console) finds what a Terminal tab finds. Values already there stay:
# a tab has them, and a forwarded agent (ssh -A) comes first.
if [ -z "${SSH_AUTH_SOCK-}" ] && [ -S "${XDG_RUNTIME_DIR-}/ssh-agent.socket" ]; then
    export SSH_AUTH_SOCK="$XDG_RUNTIME_DIR/ssh-agent.socket"
fi
# The person's own Flatpak apps are where App Center puts them (appmage_user_dirs.py), not in Flatpak's usual folder.
appmage_dirs="${APPMAGE_USER_DIRS_ENV:-/run/appmage/user-dirs/$(id -u).env}" # the variable is for tests
if [ -z "${FLATPAK_USER_DIR-}" ] && [ -r "$appmage_dirs" ]; then
    FLATPAK_USER_DIR="$(sed -n 's/^FLATPAK_USER_DIR=//p' "$appmage_dirs")"
    if [ -n "$FLATPAK_USER_DIR" ]; then export FLATPAK_USER_DIR; else unset FLATPAK_USER_DIR; fi
fi
unset appmage_dirs
