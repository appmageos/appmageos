#!/usr/bin/env bash
# A container with everything the AppMageOS source tree needs, for a computer without a package manager: AppMageOS
# itself, or any Linux with rootless Podman. Needs only podman and git; no root on the computer.
#
#   scripts/dev-container.sh create [options]   build the image, make and start the container; again: changes nothing
#   scripts/dev-container.sh enter              a shell in the present folder (makes the container when there is none)
#   scripts/dev-container.sh run <command...>   one command there, with its exit code
#   scripts/dev-container.sh status | stop | remove [--with-data]
#
# Options of create:
#   --port N[:M]      port M of the container (default N) on this computer's 127.0.0.1:N; may be repeated
#   --mount FOLDER    another folder at its own place, for example a second checkout; may be repeated
#   --display         windows on this desktop (the viewer of a VM)
#   --ssh-agent       use the keys of this session's SSH agent inside
#   --cpus N          use at most N processors;  --memory GB: at most so much memory
#   --recreate        when the options or the recipe changed: replace the container (its data stays)
# --name NAME before the command picks another container (default appmage-dev).
#
# The checkout is at its own place inside. Home folder and build output are the volumes NAME-home and NAME-runtime:
# they outlive the container, `remove --with-data` deletes them. Guide: project/docs/developer/building/develop-on-appmageos.md
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$root/scripts/lib/container-recipe.sh"
podman="${APPMAGE_PODMAN:-podman}"
name=appmage-dev
die() { echo "dev-container: $*" >&2; exit 1; }
usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

[[ "${1:-}" != --name ]] || { name="${2:-}"; shift 2; }
[[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "a name has small letters, digits and hyphens"
command="${1:-help}"; [[ $# == 0 ]] || shift
[[ "$command" != help && "$command" != -h && "$command" != --help ]] || { usage; exit 0; }
[[ -z "${APPMAGE_DEV_CONTAINER:-}" ]] || die "this is the development container already"
[[ $EUID != 0 ]] || die "run this as yourself, not as root: the container then has your rights and no more"
command -v "$podman" >/dev/null || die "Podman is needed (AppMageOS has it)"

exists() { "$podman" container exists "$name"; }
label() { "$podman" container inspect "$name" --format "{{index .Config.Labels \"$1\"}}"; }
running() { [[ "$("$podman" container inspect "$name" --format '{{.State.Running}}' 2>/dev/null)" == true ]]; }

create() {
  local ports=() folders=("$root") display=0 agent=0 recreate=0 option folder port git_dir key image args=() limits=()
  while (( $# )); do
    option="$1"; shift
    case "$option" in
      --port) port="${1:?--port needs a number}"; shift
        [[ "$port" =~ ^[0-9]{1,5}(:[0-9]{1,5})?$ ]] || die "--port takes N or N:M"
        [[ "$port" == *:* ]] || port="$port:$port"
        ports+=("127.0.0.1:$port") ;;
      --mount) [[ -d "${1:-}" ]] || die "--mount needs a folder"; folders+=("$(cd "$1" && pwd -P)"); shift ;;
      --cpus) [[ "${1:-}" =~ ^[1-9][0-9]*$ ]] || die "--cpus takes a number"
        args+=(--cpus "$1"); limits+=(--cpu-period 100000 --cpu-quota "${1}00000"); shift ;;
      --memory) [[ "${1:-}" =~ ^[1-9][0-9]*$ ]] || die "--memory takes a number of GB"
        args+=(--memory "${1}g"); limits+=(--memory "${1}g"); shift ;;
      --display) display=1 ;;
      --ssh-agent) agent=1 ;;
      --recreate) recreate=1 ;;
      *) die "unknown option $option" ;;
    esac
  done

  # A worktree's Git data is in its main checkout, and .runtime and dist can be links to another disk.
  git_dir="$(cd "$root" && cd "$(git rev-parse --git-common-dir)" && pwd -P)"
  folders+=("$git_dir")
  for folder in .runtime dist; do [[ ! -d "$root/$folder" ]] || folders+=("$(readlink -f "$root/$folder")"); done
  # Sorted, so a folder comes after the one it is in, which brings it along: dist that a build makes here changes nothing.
  local given=() outer
  while read -r folder; do
    [[ "$folder" == /* && "$folder" != *:* && "$folder" != / ]] || die "cannot mount '$folder'"
    for outer in "${given[@]}"; do [[ "$folder/" != "$outer/"* ]] || continue 2; done
    given+=("$folder"); args+=(-v "$folder:$folder")
  done < <(printf '%s\n' "${folders[@]}" | sort -u)
  for port in "${ports[@]}"; do args+=(-p "$port"); done
  if [[ ! -e "$root/.runtime" ]]; then args+=(-e APPMAGE_RUNTIME_DIR=/runtime); fi
  if (( display )); then
    [[ -S "${XDG_RUNTIME_DIR:-}/${WAYLAND_DISPLAY:-}" ]] || die "--display needs a desktop session (WAYLAND_DISPLAY)"
    args+=(-v "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY:/run/host-display" -e WAYLAND_DISPLAY=/run/host-display -e GDK_BACKEND=wayland)
  fi
  if (( agent )); then
    [[ -S "${SSH_AUTH_SOCK:-}" ]] || die "--ssh-agent: this session has no SSH agent"
    args+=(-v "$SSH_AUTH_SOCK:/run/host-ssh-agent" -e SSH_AUTH_SOCK=/run/host-ssh-agent)
  fi

  # Privileged without root on the computer: the container gets the devices this account may use (KVM, graphics) and may
  # start containers of its own; it can do nothing this account can't. keep-groups: a device that only a group may use
  # (KVM on many computers) stays usable. USER: a program that is run in the container has no sign-in to set it.
  args+=(--privileged --userns=keep-id:uid=1000,gid=1000 --group-add keep-groups -e USER=dev --init --pids-limit=-1 --shm-size=2g --tmpfs /run/user:mode=755
    --hostname "$name" -v "$name-home:/home/dev" -v "$name-runtime:/runtime" -w "$root")
  image="localhost/appmage-dev:$({ container_recipe_canonical < "$root/scripts/dev-container/Containerfile"; cat "$root/scripts/dev-container/docker"; } | sha256sum | cut -c1-16)"
  key="$(printf '%s\0' "$image" "${args[@]}" | sha256sum | cut -d' ' -f1)"

  if exists; then
    if [[ "$(label org.appmage.dev.key)" == "$key" ]]; then
      running || "$podman" start "$name" >/dev/null
      echo "dev-container: $name is ready"
      return
    fi
    (( recreate )) || die "$name exists with other options or an older recipe. The same command with --recreate replaces it (home folder and build output stay; programs running in it end)"
  fi
  if ! "$podman" image exists "$image"; then
    echo "==> Building the development image (2.7 GB; once per recipe)..." >&2
    # /var/tmp is small on AppMageOS: Podman's own work goes beside its images.
    work="$(mktemp -d "$("$podman" info --format '{{.Store.GraphRoot}}')/appmage-dev.XXXXXX")"
    trap 'rm -rf -- "$work"' EXIT
    TMPDIR="$work" "$podman" build "${limits[@]}" --tag "$image" --file "$root/scripts/dev-container/Containerfile" "$root/scripts/dev-container" >&2
    rm -rf -- "$work" # now: `enter` and `run` go on as podman itself, without the trap
    trap - EXIT
  fi
  if exists; then "$podman" rm --force --time 10 "$name" >/dev/null; fi
  "$podman" run --detach --name "$name" --label "org.appmage.dev.key=$key" --label "org.appmage.dev.root=$root" "${args[@]}" "$image" >/dev/null
  echo "dev-container: $name is ready. Next: scripts/dev-container.sh run ./scripts/bootstrap.sh"
}

inside() {
  local where="$PWD" terminal=()
  if ! exists; then create >&2; elif ! running; then "$podman" start "$name" >/dev/null; fi
  "$podman" exec "$name" test -d "$where" || where="$(label org.appmage.dev.root)"
  [[ ! -t 0 || ! -t 1 ]] || terminal=(--tty)
  exec "$podman" exec --interactive "${terminal[@]}" --workdir "$where" -e "TERM=${TERM:-xterm-256color}" "$name" "$@"
}

case "$command" in
  create) create "$@" ;;
  enter) inside bash -l ;;
  run) (( $# )) || die "run needs a command"; inside "$@" ;;
  status)
    exists || { echo "$name: not there"; exit 0; }
    if running; then echo "$name: running"; else echo "$name: stopped"; fi
    echo "checkout: $(label org.appmage.dev.root)" ;;
  stop) ! running || "$podman" stop --time 10 "$name" >/dev/null ;;
  remove)
    [[ $# == 0 || "$*" == --with-data ]] || die "remove takes only --with-data"
    ! exists || "$podman" rm --force --time 10 "$name" >/dev/null
    if [[ "${1:-}" == --with-data ]]; then "$podman" volume rm --force "$name-home" "$name-runtime" >/dev/null; fi ;;
  *) usage >&2; exit 2 ;;
esac
