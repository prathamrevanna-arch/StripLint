import type { FixtureKey } from '../../types/contract'

interface FloatingPillNavProps {
  onOpenWorkspace: (fixture?: FixtureKey) => void
}

const NAV_LINKS = [
  { href: '#overview', label: 'Overview' },
  { href: '#aperture', label: 'Aperture' },
  { href: '#pillars', label: 'Pillars' },
  { href: '#lifecycle', label: 'Lifecycle' },
  { href: '#audit-matrix', label: 'Audit matrix' },
]

export function FloatingPillNav({ onOpenWorkspace }: FloatingPillNavProps) {
  return (
    <header className="pointer-events-none fixed top-0 right-0 left-0 z-40 px-4 pt-5 sm:px-8">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-4">
        <a
          href="#overview"
          className="pointer-events-auto flex items-center gap-2.5 rounded-full border border-hairline bg-obsidian/70 px-3.5 py-2 backdrop-blur-md transition-colors hover:border-hairline-strong"
        >
          <span className="flex items-center gap-1" aria-hidden="true">
            <span className="h-3.5 w-3.5 rounded-[3px] bg-ceramic" />
            <span className="h-3.5 w-3.5 rounded-full bg-crimson" />
          </span>
          <span className="font-sans text-xs font-semibold tracking-[0.14em] text-ceramic uppercase" translate="no">
            StripLint
          </span>
        </a>

        <nav aria-label="Primary" className="pointer-events-auto flex items-center gap-1.5">
          <div className="hidden items-center rounded-full border border-hairline bg-surface/75 p-1 backdrop-blur-md md:flex">
            {NAV_LINKS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="rounded-full px-3.5 py-1.5 text-xs font-medium text-ceramic/80 transition-colors hover:bg-ceramic/10 hover:text-ceramic"
              >
                {item.label}
              </a>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onOpenWorkspace('cg')}
            className="cursor-pointer rounded-full bg-crimson px-4 py-2 text-xs font-semibold text-ceramic transition-colors hover:bg-crimson-bright"
          >
            Open workspace
          </button>
        </nav>
      </div>
    </header>
  )
}
