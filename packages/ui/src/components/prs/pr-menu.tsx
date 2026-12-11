import { Ellipsis } from "lucide-react"
import { type ReactNode, useEffect } from "react"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { isTypingTarget } from "@/lib/keys"
import { whyNotMerge } from "@/lib/prs/pr-commands"
import { branchOf, type OpenPr } from "@/lib/prs/prs"
import { copy } from "./pr-bits"
import { usePrActions, usePrCommands } from "./pr-commands"

/** Los atajos de las acciones de un PR, con el PR enfocado: la vista de PRs, el menú contextual y la paleta los comparten. */
export const PR_KEYS = { merge: "M", requestReview: "B", rebase: "R", hold: "H", run: "V", publishLocal: "P", view: "↵", openGithub: "O", chat: "C" } as const

export function usePrShortcuts() {
  const commands = usePrCommands()
  const { selected } = commands
  // Los atajos de las acciones actúan sobre el PR enfocado; en un campo, un diálogo o un menú son letras.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!selected || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      if (isTypingTarget(e.target, ["[role='dialog']", "[role='alertdialog']", "[role='menu']", "[role='listbox']"])) return
      const caps = commands.caps(selected)
      const key = e.key.toUpperCase()
      if (key === PR_KEYS.merge && caps.merge && !selected.local) commands.merge(selected)
      else if (key === PR_KEYS.requestReview && caps.requestReview && !selected.local) commands.requestReview(selected)
      else if (key === PR_KEYS.rebase && caps.rebase && !selected.local) commands.rebase(selected)
      else if (key === PR_KEYS.hold && caps.hold && !selected.local) commands.toggleHold(selected)
      else if (key === PR_KEYS.run && caps.run) commands.openRun(selected)
      else if (key === PR_KEYS.publishLocal && caps.publishLocal && selected.local) commands.publishLocal(selected)
      else if (key === PR_KEYS.openGithub && !selected.local) commands.openGithub(selected)
      else if (key === PR_KEYS.chat && caps.chat) commands.chat(selected)
      else return
      e.preventDefault()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [selected, commands])
}

/** El menú contextual de un PR (tarjeta del grafo y fila de la lista): lo que se puede abrir, pedirle al core y copiar. */
export function PrContextMenu({ pr, children }: { pr: OpenPr; children: ReactNode }) {
  const commands = usePrActions()
  return (
    <ContextMenu onOpenChange={(open) => open && commands.select(pr.id)}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      {/* El menú está dentro del nodo del grafo: sin esto, el click en un ítem también abre el PR (`onNodeClick`). */}
      <ContextMenuContent className="w-64" onClick={(e) => e.stopPropagation()}>
        <PrMenuItems pr={pr} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function PrActionsMenu({ pr }: { pr: OpenPr }) {
  const commands = usePrActions()
  return (
    <DropdownMenu onOpenChange={(open) => open && commands.select(pr.id)}>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon" variant="ghost" className="nodrag nopan size-10 flex-none" aria-label="Más acciones del PR" onClick={(event) => event.stopPropagation()}>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64" onClick={(event) => event.stopPropagation()}>
        <PrMenuItems pr={pr} dropdown />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PrMenuItems({ pr, dropdown = false }: { pr: OpenPr; dropdown?: boolean }) {
  const commands = usePrActions()
  const caps = commands.caps(pr)
  const blocked = pr.local ? undefined : whyNotMerge(pr)
  const Item = dropdown ? DropdownMenuItem : ContextMenuItem
  const Separator = dropdown ? DropdownMenuSeparator : ContextMenuSeparator
  const Shortcut = dropdown ? DropdownMenuShortcut : ContextMenuShortcut
  return (
    <>
      <Item onSelect={() => commands.view(pr)}>
        Ver PR <Shortcut>{PR_KEYS.view}</Shortcut>
      </Item>
      {caps.chat ? (
        <Item onSelect={() => commands.chat(pr)}>
          Chatear sobre este PR <Shortcut>{PR_KEYS.chat}</Shortcut>
        </Item>
      ) : null}
      {!pr.local ? (
        <Item onSelect={() => commands.openGithub(pr)}>
          Abrir PR en GitHub <Shortcut>{PR_KEYS.openGithub}</Shortcut>
        </Item>
      ) : null}
      {pr.local && caps.publishLocal ? (
        <Item onSelect={() => commands.publishLocal(pr)}>
          Publicar ahora <Shortcut>{PR_KEYS.publishLocal}</Shortcut>
        </Item>
      ) : null}
      {pr.runId !== null ? (
        <Item onSelect={() => commands.openRun(pr)}>
          Ver corrida <Shortcut>{PR_KEYS.run}</Shortcut>
        </Item>
      ) : null}
      {!pr.local ? (
        <>
          <Separator />
          <Item disabled={caps.merge === null} onSelect={() => commands.merge(pr)} title={blocked}>
            {caps.merge === "button" ? "Mergear en GitHub" : "Mergear…"}
            <Shortcut>{PR_KEYS.merge}</Shortcut>
          </Item>
          {caps.requestReview ? (
            <Item onSelect={() => commands.requestReview(pr)}>
              Pedir review del bot <Shortcut>{PR_KEYS.requestReview}</Shortcut>
            </Item>
          ) : null}
          {caps.rebase ? (
            <Item onSelect={() => commands.rebase(pr)}>
              Rebasear <Shortcut>{PR_KEYS.rebase}</Shortcut>
            </Item>
          ) : null}
          <Item onSelect={() => commands.toggleHold(pr)}>
            {pr.state.hold ? "Quitar hold" : "Marcar hold (no mergear nunca)"} <Shortcut>{PR_KEYS.hold}</Shortcut>
          </Item>
          <Separator />
          <Item onSelect={() => copy(pr.state.url, "el link")}>Copiar link</Item>
        </>
      ) : null}
      <Item onSelect={() => copy(branchOf(pr), "la branch")}>Copiar branch</Item>
    </>
  )
}
