#!/bin/sh
# Volumes on Railway (and some other hosts) are mounted owned by root. Start as root only to make
# the data folder writable, then run the server as the unprivileged vaaniflow user.
set -e
dir="${RAILWAY_VOLUME_MOUNT_PATH:-${DATA_DIR:-/data}}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$dir"
  chown -R vaaniflow:vaaniflow "$dir"
  exec setpriv --reuid=vaaniflow --regid=vaaniflow --init-groups "$@"
fi
exec "$@"
