#!/bin/sh
set -eu

volume_dir="${ARITHMOS_VOLUME_DIR:-/var/lib/arithmos}"
mkdir -p "$volume_dir"
chown -R node:node "$volume_dir"
chmod 0700 "$volume_dir"

prepare_key_file() {
  key_file="$1"
  key_value="$2"

  case "$key_file" in
    "$volume_dir"/*) ;;
    *)
      echo "Market signer key files must stay inside ARITHMOS_VOLUME_DIR." >&2
      exit 1
      ;;
  esac

  if [ -L "$key_file" ]; then
    echo "Refusing to write a market signer key through a symlink." >&2
    exit 1
  fi

  key_directory="${key_file%/*}"
  [ "$key_directory" != "$key_file" ] || key_directory="$volume_dir"
  mkdir -p "$key_directory"

  if [ -n "$key_value" ] && [ ! -s "$key_file" ]; then
    (umask 077; printf '%s' "$key_value" > "$key_file")
  fi

  if [ -e "$key_file" ]; then
    chown node:node "$key_file"
    chmod 0600 "$key_file"
  fi
}

attestor_key="${ARITHMOS_MARKET_ATTESTOR_PRIVATE_KEY:-}"
relayer_key="${ARITHMOS_MARKET_RELAYER_PRIVATE_KEY:-}"
activator_key="${ARITHMOS_ACTIVATOR_PRIVATE_KEY:-}"

key_count=0
for value in "$attestor_key" "$relayer_key" "$activator_key"; do
  [ -z "$value" ] || key_count=$((key_count + 1))
done
if [ "$key_count" -gt 1 ]; then
  echo "A service may bootstrap only one market signer key." >&2
  exit 1
fi

prepare_key_file \
  "${ARITHMOS_MARKET_ATTESTOR_KEY_FILE:-$volume_dir/market-attestor-key}" \
  "$attestor_key"
prepare_key_file \
  "${ARITHMOS_MARKET_RELAYER_KEY_FILE:-$volume_dir/market-relayer-key}" \
  "$relayer_key"
prepare_key_file \
  "${ARITHMOS_ACTIVATOR_KEY_FILE:-$volume_dir/activator-key}" \
  "$activator_key"

# State files written by the services must be owned by the service user.
chown node:node "$volume_dir"/*.json 2>/dev/null || true

unset ARITHMOS_MARKET_ATTESTOR_PRIVATE_KEY
unset ARITHMOS_MARKET_RELAYER_PRIVATE_KEY
unset ARITHMOS_ACTIVATOR_PRIVATE_KEY
unset attestor_key
unset relayer_key
unset activator_key

exec gosu node "$@"
