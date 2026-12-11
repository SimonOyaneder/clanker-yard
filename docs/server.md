# Core en modo servidor

El core puede correr en otra máquina (un servidor en casa, un VPS) y la app de escritorio conectarse a él por la red,
en vez de lanzar el suyo. Es lo que adelantaba `docs/design.html#remoto`. Hoy solo funciona dentro de un tailnet de
Tailscale: el core nunca escucha fuera de `127.0.0.1`, y `tailscale serve` lo publica por HTTPS solo para tus dispositivos.

```
app de escritorio ──HTTPS (tailnet)──► tailscale serve :443 ──► core en 127.0.0.1:47321 (usuario clanker)
```

## Instalar en el servidor

Requisitos: Ubuntu (probado en 26.04), Tailscale conectado y los certificados HTTPS del tailnet activados
(https://login.tailscale.com/admin/dns > HTTPS Certificates).

1. Copia `scripts/server/` al servidor y corre `sudo bash setup.sh`. Es idempotente. Crea el usuario `clanker` (sin
   `sudo`, `docker`, `adm` ni `lxd`), instala Node 24 verificado con su SHA-256, Claude Code y Codex para ese usuario,
   el firewall por usuario (`/etc/clanker/firewall.nft`), el servicio `clanker-core`, `clanker-deploy`,
   `clanker-pair` y `tailscale serve`. Para que se actualice solo desde GitHub, ver "Actualizar solo".
2. Login de los agentes, como `clanker`: `sudo -u clanker -H bash -lc claude` (`/login` adentro) y
   `sudo -u clanker -H bash -lc 'codex login --device-auth'`.
3. Desde el checkout en el Mac: `bash scripts/server/deploy.sh`. Sube el `HEAD` (lo commiteado), compila como `clanker`
   y reinicia el servicio. Con una versión que todavía no conoce `--port`, despliega primero y corre `setup.sh` después.

`sudo -u clanker -H bash -lc 'clanker status'` dice si el core está vivo y en qué URL.

## Actualizar solo

`sudo bash install-updater.sh https://github.com/<owner>/<repo>.git [branch]` (desde la copia de `scripts/server/`)
deja `clanker-update.timer`: cada 10 minutos el servidor trae la branch (`main` por defecto) del repo público, sin
credenciales, y si hay un commit nuevo lo compila y lo despliega con `clanker-deploy`. Desde ahí basta con pushear a
esa branch.

- Espera a que no haya corridas activas (`get_lanes` del core). Si siguen después de `MAX_WAIT_HOURS` (6, en
  `/etc/clanker/update.conf`) actualiza igual: las corridas cortadas retoman al volver el core.
- Solo avanza: despliega si el commit que corre (`/var/lib/clanker/deployed`, lo escribe `clanker-deploy`) está en la
  historia de la branch. Una versión subida a mano con `deploy.sh` que no está en GitHub, o una branch reescrita, se
  quedan como están hasta `sudo clanker-update --force`. La primera vez, si el core no se desplegó con este
  `clanker-deploy`, también hace falta `--force`.
- `clanker-deploy` copia la base antes de arrancar el core nuevo (que la migra) y, si el core no queda sano en unos 2
  minutos, vuelve a la versión y la base de antes. Un commit que no compila o no arranca no se reintenta hasta el
  siguiente.
- Quien puede pushear a esa branch decide qué corre en el servidor: protégela contra force push y borrado, y no
  agregues colaboradores con escritura sin pensarlo. El servidor no guarda credenciales del repo ni le escribe.
- Logs: `journalctl -u clanker-update`. La app de escritorio no se actualiza con esto.

El deploy compila la web desde el mismo commit que el core. Si el build falla, no reinicia el servicio; si el core
arranca pero no sirve el HTML o sus assets, revierte el core y la web juntos. Para incorporar esto a una instalación
existente, antes de que el timer tome el primer commit con web, copia el `clanker-deploy` nuevo desde el checkout:

```sh
sudo install -o root -g root -m 755 scripts/server/clanker-deploy /usr/local/sbin/clanker-deploy
```

## Entrar desde el navegador

Abre la misma URL HTTPS de Tailscale que usa la app (`https://<máquina>.<tailnet>.ts.net/`). Empareja el navegador
y aprueba el código igual que en la app. La sesión se recuerda en ese perfil del navegador durante 30 días. Para
quitarle acceso, revócalo en Ajustes > Dispositivos. Los datos y las corridas son los del mismo core.

En el teléfono, **Proyectos** abre la lista con el estado, las corridas en curso y las decisiones pendientes de cada
proyecto. La misma barra da acceso a Bandeja, PRs y Reviews. En **Más** están Learnings, Flujos, Conexiones y Ajustes.
Toca la lupa para buscar una issue, una corrida o una acción.

### Instalar Clanker Yard en el teléfono

- **iPhone:** abre la URL en Safari y toca Compartir > Agregar a pantalla de inicio. Activa **Abrir como app web** si aparece.
- **Android:** abre la URL en Chrome y toca ⋮ > Agregar a la pantalla principal > Instalar.

Abre **Yard** desde el nuevo ícono. Si te pide un código, empareja la app instalada igual que el navegador.
Tailscale tiene que estar conectado para ver proyectos y corridas.
En la app instalada, desliza desde el borde izquierdo hacia el centro para volver, o desde el derecho para avanzar.

## Conectar la app

1. En la app: Conexión al core (⇧⌘O, también en Archivo y en la paleta). Pon la URL (`https://<máquina>.<tailnet>.ts.net`)
   y el nombre del dispositivo.
2. La app muestra un código. Apruébalo en el servidor con `sudo clanker-pair <código>`, o desde otro dispositivo ya
   emparejado en Ajustes > Dispositivos. El código vence en 10 minutos.
3. La app se conecta sola y recarga la ventana. Al pasar al servidor detiene el core local (con drain): lo que estaba
   corriendo ahí sigue cuando vuelvas a él con "Usar el core de este computador".

En modo servidor la app no ofrece "Salir y detener agentes" ni los logs locales, y no abre rutas en el editor ni el
selector de carpetas: las rutas son del servidor.

## Repos en el servidor

`repos.clone` (tool MCP `clone_repo`) clona `owner/name` de GitHub en `<datos>/repos/<owner>/<name>` con la cuenta
conectada y lo registra: el token pasa por el askpass del core y nunca queda en el checkout, cuyo `origin` es la URL
https pública. Un repo cuya receta necesita docker (Postgres, Redis) no corre ahí: el usuario `clanker` no tiene docker
a propósito, porque el grupo `docker` equivale a root.

El login de Linear redirige a `127.0.0.1:48721`, que es el computador del navegador y no el servidor. Mientras no haya
un reenvío en la app, conéctalo con un túnel abierto durante el login: `ssh -N -L 48721:127.0.0.1:48721 <servidor>`.

## MCP del servidor

`clanker mcp` habla con el core local, y lo lanza si no corre: con un servidor, crea `local-core.disabled` en la carpeta de
datos local para que eso no pase (ver AGENTS.md, "Proceso del core"). Para usar el MCP del
servidor, empareja una llave de alcance `mcp`, que solo sirve para `/mcp` (siempre con origin `mcp`, como un agente) y
nunca para `/rpc`:

```
node scripts/server/pair-mcp.ts https://<máquina>.<tailnet>.ts.net
```

El script pide el código, espera que lo apruebes (Ajustes > Dispositivos o `sudo clanker-pair`), guarda la llave en
`~/.config/clanker/mcp-<host>.key` (0600) e imprime el `claude mcp add` para registrarlo como `clanker-server`.

## Dispositivos y su llave

Cada dispositivo genera 32 bytes aleatorios (`newDeviceKey`) y manda solo su SHA-256 al pedir el emparejamiento
(`POST /pair`, sin credenciales). Aprobado, la llave va en `Authorization: Bearer` y vale como la llave de la app:
puede declararse `ui`. La app la guarda cifrada con `safeStorage` (`<datos>/desktop/connection.json`).

- Aprobar es de una persona: `clanker-pair` deja un archivo de root en `/etc/clanker/pairing` que el usuario del core
  no puede escribir, y `devices.approve` solo lo acepta `ui`. El core ignora un archivo o una carpeta que otro pueda
  escribir (`devices/devices.ts`).
- Revocar: Ajustes > Dispositivos, o `sudo -u clanker -H bash -lc 'clanker devices revoke <dvc_...>'` en el
  servidor. Nada de `devices` sale por el MCP.
- `POST /pair` acepta 5 solicitudes pendientes a la vez; los eventos `device.*` no llevan la llave ni su hash.

## Qué protege y qué no

Protege: la red de la casa y la máquina frente a los agentes (usuario sin privilegios, firewall que bloquea la LAN, el
tailnet y los puertos de los servicios locales, systemd con `ProtectSystem=strict`, `ProtectHome=tmpfs` y techo de
memoria), y el core frente a otros dispositivos del tailnet y procesos que no tienen una llave aprobada.

No protege todavía: los agentes corren con el mismo usuario que el core, así que pueden leer `clanker.db`, la llave de
`secrets/` y `core.json`. Es el mismo modelo que en el Mac (ver "Origin `ui`" en `AGENTS.md`); separarlos (agentes con
otro usuario o en un contenedor sin la carpeta de datos) es lo siguiente. Mientras tanto, usa un PAT clásico con solo
`repo` y sin autorizar el SSO de organizaciones que no quieras exponer.

Pendiente: la app móvil, el reenvío del login de Linear desde la app, recibir
webhooks y el aislamiento de los agentes.
