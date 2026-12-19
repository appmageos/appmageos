# Sourced from the repository root by artifact publishers.
configure_artifacts() {
  command -v rclone >/dev/null || return 127
  # No B2 for a release: storing artifacts there as well would double the storage cost.
  case "$1" in
    b2)
      if [[ -z ${B2_APPLICATION_KEY:-} && -f .secrets/b2-publish.env ]]; then
        source .secrets/b2-publish.env
      fi
      export RCLONE_CONFIG_APPMAGEOSB2_TYPE=b2
      export RCLONE_CONFIG_APPMAGEOSB2_ACCOUNT="${B2_APPLICATION_KEY_ID:?}"
      export RCLONE_CONFIG_APPMAGEOSB2_KEY="${B2_APPLICATION_KEY:?}"
      REMOTE="appmageosb2:${B2_BUCKET_NAME:?}"
      VM_REMOTE="$REMOTE"
      STORE="$REMOTE/public/updates/store/v1"
      ;;
    r2)
      # The live download host serves from R2 (B2 is legacy). Same pattern as B2: a git-ignored env file.
      if [[ -z ${R2_ACCESS_KEY_ID:-} && -f .secrets/r2-publish.env ]]; then
        source .secrets/r2-publish.env
      fi
      export RCLONE_CONFIG_APPMAGEOSR2_TYPE=s3
      export RCLONE_CONFIG_APPMAGEOSR2_PROVIDER=Cloudflare
      export RCLONE_CONFIG_APPMAGEOSR2_REGION=auto
      export RCLONE_CONFIG_APPMAGEOSR2_NO_CHECK_BUCKET=true
      export RCLONE_CONFIG_APPMAGEOSR2_ENDPOINT="${R2_ENDPOINT:?}"
      export RCLONE_CONFIG_APPMAGEOSR2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:?}"
      export RCLONE_CONFIG_APPMAGEOSR2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:?}"
      REMOTE="appmageosr2:${R2_RELEASES_BUCKET:?}"
      if [[ ${2:-} == updates ]]; then
        STORE="appmageosr2:${R2_CHUNKS_BUCKET:?}/v1"
      fi
      ;;
    *) echo "Unsupported artifact backend" >&2; return 2 ;;
  esac
}
