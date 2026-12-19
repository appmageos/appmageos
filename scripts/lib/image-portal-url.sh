# The portal URL baked into an image's /etc/appmage/endpoints.env (sourced by build-os.sh).
# This is only the image's default: on the machine, OSSupernet.getPortalUrl() is the one
# resolver (a per-machine saved URL wins over it; osportal-url-resolution.md).
#
# Development images use the dev portal's https origin, https://osportal-dev.appmage.online
# (Cloudflare tunnel to the dev host), because that is where it signs people in: a page
# opened on another origin (the old http://os-dev.appmage.online:4035) has no session
# (found on a remote dev VM, 2026-12-14: Quick Settings' remote desktop opened on http://os-dev while
# sign-in was on https://osportal-dev). Distributable profiles use the public portal.
# Release automation changes one URL when producing an image for a new portal.
#
# image_portal_url PROFILE [EXPLICIT] → the URL on stdout, or exit 2 for an invalid one.
image_portal_url() {
  local profile="$1" url="${2:-}"
  if [[ -z "$url" ]]; then
    if [[ "$profile" == "dev" ]]; then
      url="https://osportal-dev.appmage.online"
    else
      url="https://os.appmage.online"
    fi
  fi
  # https anywhere; plain http only for local and LAN dev hosts.
  if [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ \
     || "$url" =~ ^http://(localhost|127\.0\.0\.1|10\.0\.2\.2|os-dev\.appmage\.online)(:[0-9]+)?$ ]]; then
    printf '%s\n' "$url"
  else
    echo "Invalid explicit image portal URL: $url" >&2
    return 2
  fi
}
