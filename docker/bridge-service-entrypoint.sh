#!/bin/sh
set -eu

volume_dir="${ARITHMOS_VOLUME_DIR:-/var/lib/arithmos}"
mkdir -p "$volume_dir"
chown -R node:node "$volume_dir"
chmod 0700 "$volume_dir"
exec gosu node "$@"
