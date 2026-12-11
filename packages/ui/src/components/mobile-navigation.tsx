import { BookCheck, Ellipsis, Folder, GitPullRequest, Inbox } from "lucide-react"
import { useSidebar } from "@/components/ui/sidebar"
import { type Module, useAppActions } from "@/lib/app-context"
import { tone } from "@/lib/format"
import { cn } from "@/lib/utils"

const DESTINATIONS = [
  { module: "projects", label: "Proyectos", icon: Folder },
  { module: "inbox", label: "Bandeja", icon: Inbox },
  { module: "prs", label: "PRs", icon: GitPullRequest },
  { module: "reviews", label: "Reviews", icon: BookCheck },
] as const

const ITEM = "relative flex min-h-12 min-w-0 flex-col items-center justify-center gap-0.5 rounded-md text-[11px] font-medium text-muted-foreground hover:bg-accent aria-[current]:text-primary aria-expanded:text-primary"

export function MobileNavigation({ module, inboxBadge, pendingReviews, onProjects }: {
  module: Module
  inboxBadge: { count: number; parks: boolean } | null
  pendingReviews: number
  onProjects: () => void
}) {
  const actions = useAppActions()
  const { isMobile, openMobile, setOpenMobile } = useSidebar()
  if (!isMobile) return null
  return (
    <nav aria-label="Navegación principal" className="grid shrink-0 grid-cols-5 border-t bg-background px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] lg:hidden">
      {DESTINATIONS.map(({ module: to, label, icon: Icon }) => {
        const count = to === "inbox" ? inboxBadge?.count : to === "reviews" ? pendingReviews : 0
        const urgent = to === "reviews" || (to === "inbox" && inboxBadge?.parks)
        return (
          <button
            key={to}
            type="button"
            aria-current={module === to ? "page" : undefined}
            aria-label={count ? `${label}, ${count} ${count === 1 ? "pendiente" : "pendientes"}` : undefined}
            className={ITEM}
            onClick={to === "projects" ? onProjects : () => actions.goModule(to)}
          >
            <span className="relative">
              <Icon aria-hidden="true" className="size-5" />
              {count ? (
                <span aria-hidden="true" className={cn("absolute -top-1.5 left-3.5 rounded-full px-1 text-[9px] tabular-nums ring-2 ring-background", urgent ? tone.amber : "bg-muted text-foreground")}>
                  {count > 99 ? "99+" : count}
                </span>
              ) : null}
            </span>
            {label}
          </button>
        )
      })}
      <button
        id="yard-navigation-trigger"
        type="button"
        aria-haspopup="dialog"
        aria-expanded={openMobile}
        aria-current={DESTINATIONS.some((destination) => destination.module === module) ? undefined : "page"}
        className={ITEM}
        onClick={() => setOpenMobile(true)}
      >
        <Ellipsis aria-hidden="true" className="size-5" />
        Más
      </button>
    </nav>
  )
}
