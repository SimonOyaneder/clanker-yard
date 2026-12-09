#!/usr/bin/env bash
# Sube el HEAD de clanker-yard al servidor (`ssh clanker`, o el host de CLANKER_SERVER), lo compila como el usuario
# clanker y reinicia el core (docs/server.md). Correr desde el checkout en el Mac:  bash scripts/server/deploy.sh
# Solo sube lo commiteado: los cambios sin commit no viajan. Pide el sudo del servidor una vez.
set -euo pipefail

repo=$(git rev-parse --show-toplevel)
sha=$(git -C "$repo" rev-parse HEAD)
remote_tar=/tmp/clanker-yard-${sha:0:7}.tar
server=${CLANKER_SERVER:-clanker}

git -C "$repo" archive --format=tar HEAD | ssh "$server" "cat > $remote_tar"
ssh -t "$server" "sudo /usr/local/sbin/clanker-deploy $remote_tar $sha"
echo "Desplegado ${sha:0:7}"
