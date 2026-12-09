#!/usr/bin/env bash
# Prepara un servidor Linux para correr el core de Clanker Yard en modo servidor (docs/server.md): usuario propio sin
# sudo ni docker, firewall por usuario, servicio de systemd endurecido y `tailscale serve` con HTTPS delante.
# Correr en el servidor, con clanker-pair al lado:  sudo bash setup.sh
# Es idempotente: se puede volver a correr.
set -euo pipefail

NODE_VERSION=24.23.0
USER_NAME=clanker
HOME_DIR=/home/$USER_NAME
# El puerto del core en 127.0.0.1; solo `tailscale serve` lo expone, por HTTPS y dentro del tailnet.
PORT=47321
HERE=$(cd "$(dirname "$0")" && pwd)

[ "$(id -u)" -eq 0 ] || { echo "Corre con sudo"; exit 1; }
[ -f "$HERE/clanker-pair" ] || { echo "Falta $HERE/clanker-pair (copia la carpeta scripts/server completa)"; exit 1; }

echo "== 0/7 Tailscale con HTTPS"
command -v tailscale >/dev/null || { echo "Instala Tailscale y conecta esta máquina al tailnet primero."; exit 1; }
command -v jq >/dev/null || apt-get install -y -qq jq
HOST=$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\.$//')
if [ "$(tailscale status --json | jq -r '.CertDomains // [] | length')" = "0" ]; then
  echo "El tailnet no tiene certificados HTTPS. Actívalos en https://login.tailscale.com/admin/dns (HTTPS Certificates > Enable) y vuelve a correr esto."
  exit 1
fi
PUBLIC_URL="https://$HOST"
echo "El core va a quedar en $PUBLIC_URL"

echo "== 1/7 Paquetes base"
apt-get update -qq
apt-get install -y -qq git curl ca-certificates xz-utils nftables jq

echo "== 2/7 Node $NODE_VERSION en /opt/node (verificado con SHASUMS256 de nodejs.org)"
if [ "$(/opt/node/bin/node -v 2>/dev/null)" != "v$NODE_VERSION" ]; then
  tmp=$(mktemp -d)
  file=node-v$NODE_VERSION-linux-x64.tar.xz
  curl -fsSLo "$tmp/$file" "https://nodejs.org/dist/v$NODE_VERSION/$file"
  curl -fsSLo "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf "/opt/node-v$NODE_VERSION"
  mkdir -p "/opt/node-v$NODE_VERSION"
  tar -xJf "$tmp/$file" -C "/opt/node-v$NODE_VERSION" --strip-components=1
  ln -sfn "/opt/node-v$NODE_VERSION" /opt/node
  rm -rf "$tmp"
fi

echo "== 3/7 Usuario $USER_NAME, sin sudo ni docker"
id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$USER_NAME"
for g in sudo docker adm lxd; do gpasswd -d "$USER_NAME" "$g" >/dev/null 2>&1 || true; done
chmod 700 "$HOME_DIR"
sudo -u "$USER_NAME" -H bash -c 'grep -q "/opt/node/bin" ~/.profile 2>/dev/null || echo "export PATH=\$HOME/.local/bin:/opt/node/bin:\$PATH" >> ~/.profile'

echo "== 4/7 Firewall: $USER_NAME no llega a la red local ni a los demás servicios de esta máquina"
# Los puertos que ya escuchan aquí (TCP y UDP), menos el del core, DNS y los de /etc/clanker/allowed-local-ports (uno
# por línea: los servicios que las recetas sí necesitan, como un Postgres de pruebas), quedan fuera del alcance de los
# agentes. Se calculan en cada corrida: si agregas un servicio a la máquina, vuelve a correr este script.
EXCLUDE=(-e "$PORT" -e 53)
for allowed in $(grep -Eo '^[0-9]+' /etc/clanker/allowed-local-ports 2>/dev/null || true); do EXCLUDE+=(-e "$allowed"); done
LOCAL_PORTS=$(ss -Hlntu | awk '{print $5}' | sed -E 's/.*:([0-9]+)$/\1/' | sort -un | grep -vx "${EXCLUDE[@]}" | paste -sd, -)
LOCAL_PORTS=${LOCAL_PORTS:-9}
echo "Puertos locales bloqueados para $USER_NAME: $LOCAL_PORTS"
mkdir -p /etc/clanker
cat > /etc/clanker/firewall.nft <<NFT
# Solo afecta al tráfico que sale de procesos del usuario $USER_NAME (core y agentes). Lo genera setup.sh.
# No usa "flush ruleset": no toca las reglas de docker ni de tailscale.
table inet clanker
delete table inet clanker
table inet clanker {
  set local_ports {
    type inet_service
    elements = { $LOCAL_PORTS }
  }
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid != "$USER_NAME" accept
    ip daddr 100.100.100.100 meta l4proto { tcp, udp } th dport 53 accept
    ip daddr 127.0.0.0/8 meta l4proto { tcp, udp } th dport @local_ports reject
    ip6 daddr ::1 meta l4proto { tcp, udp } th dport @local_ports reject
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject
    ip6 daddr { fc00::/7, fe80::/10 } reject
  }
}
NFT
cat > /etc/systemd/system/clanker-firewall.service <<'EOF'
[Unit]
Description=Reglas de red del usuario clanker
After=nftables.service docker.service
Before=clanker-core.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/clanker/firewall.nft
ExecStop=/usr/sbin/nft delete table inet clanker

[Install]
WantedBy=multi-user.target
EOF

echo "== 5/7 Servicio clanker-core en modo servidor (se activa cuando exista el build)"
cat > /etc/systemd/system/clanker-core.service <<EOF
[Unit]
Description=Clanker Yard core
After=network-online.target clanker-firewall.service
Wants=network-online.target
Requires=clanker-firewall.service
ConditionPathExists=$HOME_DIR/app/packages/core/dist/main.js

[Service]
User=$USER_NAME
WorkingDirectory=$HOME_DIR
Environment=PATH=$HOME_DIR/.local/bin:/opt/node/bin:/usr/local/bin:/usr/bin:/bin
Environment=LANG=C.UTF-8
ExecStart=/opt/node/bin/node $HOME_DIR/app/packages/core/dist/main.js --data-dir $HOME_DIR/.local/share/clanker-yard --port $PORT --public-url $PUBLIC_URL --pairing-dir /etc/clanker/pairing
Restart=on-failure
RestartSec=10
# SIGTERM al core, que apaga a sus agentes; lo que quede a los 90 s se mata.
KillMode=mixed
TimeoutStopSec=90

# Los servicios de la máquina primero: el core y sus agentes ceden CPU y disco, y tienen techo de memoria.
CPUWeight=20
IOWeight=20
MemoryHigh=8G
MemoryMax=10G
TasksMax=4096

# Aislamiento del resto del sistema.
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=tmpfs
BindPaths=$HOME_DIR
ReadWritePaths=$HOME_DIR
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
RestrictNamespaces=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
EOF

cat > /usr/local/sbin/clanker-deploy <<EOF
#!/usr/bin/env bash
# Uso: sudo clanker-deploy <archivo.tar>   (lo deja deploy.sh desde el Mac)
set -euo pipefail
tar_file=\$1
app=$HOME_DIR/app
new=$HOME_DIR/app.new
chmod 644 "\$tar_file"
sudo -u $USER_NAME -H env TAR="\$tar_file" NEW="\$new" bash -euo pipefail -c '
  export PATH=/opt/node/bin:\$PATH
  rm -rf "\$NEW" && mkdir -p "\$NEW" && tar -xf "\$TAR" -C "\$NEW"
  cd "\$NEW"
  npm ci --no-audit --no-fund
  npm run build -w @clanker/core
  npm run build -w @clanker/cli
'
systemctl stop clanker-core || true
rm -rf $HOME_DIR/app.old
[ -d "\$app" ] && mv "\$app" $HOME_DIR/app.old
mv "\$new" "\$app"
rm -f "\$tar_file"
systemctl start clanker-core
systemctl --no-pager --lines=5 status clanker-core
EOF
chmod 755 /usr/local/sbin/clanker-deploy

sudo -u "$USER_NAME" -H bash -c 'mkdir -p ~/.local/bin && cat > ~/.local/bin/clanker <<"EOF"
#!/usr/bin/env bash
exec /opt/node/bin/node "$HOME/app/apps/cli/dist/clanker.js" "$@"
EOF
chmod 755 ~/.local/bin/clanker'

systemctl daemon-reload
systemctl enable clanker-firewall.service
systemctl restart clanker-firewall.service
systemctl enable clanker-core.service

echo "== 6/7 Claude Code y Codex para $USER_NAME (sin login todavía)"
sudo -u "$USER_NAME" -H bash -lc 'command -v claude >/dev/null || curl -fsSL https://claude.ai/install.sh | bash'
sudo -u "$USER_NAME" -H bash -lc 'command -v codex >/dev/null || npm install -g --prefix "$HOME/.local" @openai/codex'

echo "== 7/7 Aprobar dispositivos y publicar el core en el tailnet"
install -o root -g root -m 755 "$HERE/clanker-pair" /usr/local/sbin/clanker-pair
install -d -o root -g root -m 755 /etc/clanker/pairing
tailscale serve --bg --https=443 "http://127.0.0.1:$PORT"
systemctl daemon-reload
if [ -f "$HOME_DIR/app/packages/core/dist/main.js" ]; then systemctl restart clanker-core; fi

cat <<EOF

Listo. El core queda en $PUBLIC_URL (solo dentro del tailnet). Falta, a mano:
  1. Login de Claude:  sudo -u $USER_NAME -H bash -lc claude          (y dentro, /login)
  2. Login de Codex:   sudo -u $USER_NAME -H bash -lc 'codex login --device-auth'
  3. Desde el Mac:     bash scripts/server/deploy.sh   (sube el código, compila y arranca el core)
  4. En la app:        Conexión al core (⇧⌘O) > $PUBLIC_URL, y aprueba el código aquí con sudo clanker-pair <código>
EOF
