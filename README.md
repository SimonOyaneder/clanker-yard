# Clanker Yard

Clanker Yard es una app para macOS que convierte issues de Linear o de una cola local en pull requests de GitHub. Tú eliges el repo y los agentes; Yard coordina el trabajo y te avisa cuando necesita una decisión. Las corridas siguen aunque cierres la ventana.

## Cómo funciona

En la web puedes copiar la URL para abrir la misma vista en otra pestaña o en otro dispositivo emparejado. Por ejemplo, `/?view=projects&project=soporte&tab=summary` abre el resumen de `soporte`. Atrás y Adelante del navegador, del mouse y de Yard recorren el mismo historial. J y K actualizan la selección sin agregar una entrada por fila.

1. **Armas un proyecto:** eliges qué issues entran a la cola, en qué repo se trabajan y qué modelo usa cada rol. Puedes combinar Claude Code, Codex y OpenCode.
2. **Yard toma una issue** y la trabaja en una copia aislada del repo (*worktree*). El flujo incluido, **De issue a PR**, planifica, implementa, corre los checks de la [receta del repo](.clanker/recipe.json) y revisa los cambios con cuatro agentes en paralelo.
3. **Recibes un PR para revisar.** Yard arma los commits, abre el PR en draft y sigue la CI y el feedback del bot de review, si lo configuraste. Si el flujo necesita tu criterio, solo esa corrida espera en la Bandeja.

Para adjuntar demos en repos privados, el pack declara `conventions.pr.screenshots` por nombre de repo, por ejemplo `{"web":{"added":"\\.vue$","changed":"\\.html$"}}`. El contexto de `dev` indica cómo renderizar con datos ficticios. El check de implementación pide al menos un PNG por ruta que calce. Al abrir el PR, Yard publica los PNG de `.clanker-run/demo/` (nombres en minúsculas, números y guiones, máximo 12 MiB en total) en la rama huérfana `yard-previews` del mismo repo y agrega la sección Demo con enlaces por SHA. Los PNG permanecen en el historial. La captura corresponde a la apertura del PR; los fixups posteriores no la actualizan.

Si la Bandeja avisa que la rama remota se reescribió y quedaron cambios sin commit, elige **Reintentar el paso**. Si la punta local es la última publicada, Yard respalda los cambios y archivos nuevos no ignorados antes de retomar la rama remota. El respaldo queda en `refs/clanker/uncommitted/<rama>` (el último) y `refs/clanker/snapshots/<sha>` (cada copia). Si el index tenía una versión distinta, queda en el segundo padre del respaldo. Si hay commits locales sin publicar, Yard se detiene.

En **De issue a PR**, Yard sincroniza la rama base al terminar la implementación. Si hay conflictos, el dev los resuelve antes de los checks y las revisiones. Los merges posteriores en la base ya no reinician la validación. Si el PR abre con un conflicto, lo atiende el flujo de rebase del PR.

Si aceptas publicar un borrador con hallazgos pendientes, Yard recuerda tu decisión durante esa corrida. Los checks fallidos se deciden aparte.

Si un subflujo se detiene para pedir una decisión, al responder retoma con el mismo cupo de la corrida principal, incluso si el proyecto está al máximo de tareas en paralelo.

Si aparece otro conflicto en un commit nuevo mientras Yard termina el rebase anterior, Yard espera a que termine la corrida y vuelve a revisar el último commit. Solo inicia otro rebase si sigue en conflicto con la rama por defecto. Cada commit se anuncia una sola vez.

Si el check del bot se llama igual que el comando de review y falla sin responder, Yard vuelve a pedir la review hasta dos veces por flujo de feedback. Si sigue fallando, te avisa en la Bandeja.

En **Bandeja**, abre una decisión para ver el motivo, las opciones y, si hay plazo, qué ocurre si no respondes. Un flujo puede indicar `contextFrom` en un `gate` para mostrar el diagnóstico de otro nodo de la misma corrida en vez del paso inmediatamente anterior. Las notas que no requieren respuesta se leen en la corrida y en el PR.

## Qué puedes hacer

- **Trabajar en paralelo:** priorizar issues, respetar sus dependencias y reservar cupos separados para desarrollo y mantenimiento de PRs.
- **Mantener PRs apilados:** por defecto, los proyectos nuevos esperan a que se mergee el PR bloqueante del mismo repo. Para apilar, cambia el máximo de pisos en Ajustes del proyecto: `0` desactiva los stacks, `1` permite un piso sobre la base y el campo vacío quita el límite.
- **Pedir cambios desde el PR:** conversar con un agente que prepara un borrador aparte y revisar su propuesta antes de aplicarla.
- **Seguir las corridas:** ver en qué paso están, consultar su costo y responder decisiones desde la Bandeja.
- **Adaptar el equipo:** editar flujos, roles y perfiles, y aprobar notas de los agentes para que se usen en futuras corridas.
- **[Reviews entrantes](docs/incoming-review.md):** usan el balanceo global si el perfil elegido define los dos roles de review.

## Instalar y empezar

Desde una Mac con Apple Silicon, Git y Node 24:

```bash
git clone https://github.com/SimonOyaneder/clanker-yard.git
cd clanker-yard
npm ci
npm run install:mac
```

Esto abre la app e instala la CLI en `~/.local/bin/clanker`.

1. En **Conexiones**, conecta GitHub para publicar con tu cuenta y agrega el checkout local del repo. Si usarás Linear, conecta también tu workspace.
2. Crea un proyecto (`⌘N`), elige el tracker, el repo y un perfil cuyos agentes tengas configurados. Con el proyecto activo, Yard toma las issues elegibles automáticamente.

## Usar el MCP desde tu asistente

El MCP conecta tu asistente al mismo proceso local que usa la app. Por ejemplo, para registrarlo en Claude Code después de instalar Yard:

```bash
claude mcp add -s user clanker -- ~/.local/bin/clanker mcp
```

En una conversación, prueba: **«Muéstrame la cola del proyecto demo y dime por qué están bloqueadas sus issues»**. Cambia `demo` por el nombre de tu proyecto. El asistente usa `list` con `{"kind":"project"}` para encontrar su ID y `project_queue` con ese ID para leer el estado y el motivo de cada issue.

También puedes pedirle «muéstrame el diff de este PR local» o «solicita publicarlo». La solicitud llega a la **Bandeja**: el MCP no publica ese PR directamente. Si prefieres la terminal, `clanker status` muestra el estado del core y `clanker --help` lista los comandos.

## Desarrollo

Para explorar la interfaz con datos de ejemplo, corre `npm run dev -w packages/ui`. Para trabajar en el código, consulta la [guía del repo](AGENTS.md); el [diseño del MCP](docs/design.html#mcp) describe cómo se exponen las herramientas.

## Espacio de los worktrees

En Ajustes → Worktrees se ve el tamaño estimado y qué impide borrar cada copia. Yard intenta borrar las de PRs mergeados al detectar el merge. Espera siete días desde el cierre sin merge o desde que una corrida libera un worktree sin PR. Volver a usarlo reinicia el plazo. Las copias sin fecha previa tienen siete días desde la primera revisión. La limpieza se repite cada hora y conserva trabajo pendiente, PRs abiertos o locales y copias en uso.
