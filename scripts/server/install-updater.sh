#!/usr/bin/env bash
# Instala la actualización automática del core (docs/server.md, "Actualizar solo"): clanker-deploy con vuelta atrás,
# clanker-update y un timer que lo corre cada 10 minutos. Correr en el servidor, desde una copia de scripts/server:
#   sudo bash install-updater.sh https://github.com/<owner>/<repo>.git [branch]
# Es idempotente: volver a correrlo cambia el repo o la branch.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Corre con sudo"; exit 1; }
REPO=${1:?Uso: sudo bash install-updater.sh https://github.com/<owner>/<repo>.git [branch]}
BRANCH=${2:-main}
case "$REPO" in
  https://*) ;;
  *) echo "Usa la URL https del repo público: el servidor lo trae sin credenciales"; exit 1 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)

install -o root -g root -m 755 "$HERE/clanker-deploy" /usr/local/sbin/clanker-deploy
install -o root -g root -m 755 "$HERE/clanker-update" /usr/local/sbin/clanker-update
install -d -o root -g root -m 755 /etc/clanker /var/lib/clanker
{
  printf 'REPO=%q\n' "$REPO"
  printf 'BRANCH=%q\n' "$BRANCH"
  echo 'MAX_WAIT_HOURS=6'
} > /etc/clanker/update.conf
chmod 644 /etc/clanker/update.conf

cat > /etc/systemd/system/clanker-update.service <<'EOF'
[Unit]
Description=Actualiza el core de Clanker Yard desde GitHub
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/clanker-update
# El build (npm ci y esbuild) cede CPU y disco a lo demás de la máquina.
Nice=10
CPUWeight=20
IOWeight=20
TimeoutStartSec=30min
EOF

cat > /etc/systemd/system/clanker-update.timer <<'EOF'
[Unit]
Description=Busca una versión nueva del core de Clanker Yard cada 10 minutos

[Timer]
OnBootSec=10min
OnUnitActiveSec=10min
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now clanker-update.timer

cat <<EOF
Listo: el servidor busca commits nuevos en $BRANCH de $REPO cada 10 minutos y los despliega cuando no hay corridas.
Logs: journalctl -u clanker-update
Si la versión que corre no se desplegó con este clanker-deploy, parte una vez con: sudo clanker-update --force
EOF
