import { ArrowRight } from 'lucide-react'
import { useCallback, useRef, type PointerEvent } from 'react'
import type { FixtureKey } from '../../types/contract'
import { HeroCapsuleScene } from '../three/HeroCapsuleScene'

interface HeroSectionProps {
  onOpenWorkspace: (fixture?: FixtureKey) => void
}

export function HeroSection({ onOpenWorkspace }: HeroSectionProps) {
  const pointerRef = useRef({ x: 0, y: 0 })

  const handlePointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    pointerRef.current.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
    pointerRef.current.y = ((event.clientY - rect.top) / rect.height) * 2 - 1
  }, [])

  const handlePointerLeave = useCallback(() => {
    pointerRef.current.x = 0
    pointerRef.current.y = 0
  }, [])

  return (
    <section
      id="overview"
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="hero-atmosphere relative flex min-h-screen w-full items-center justify-center overflow-hidden px-6 pt-28 pb-20 sm:px-10"
    >
      <div className="mx-auto grid w-full max-w-7xl items-center gap-12 lg:grid-cols-[1.05fr_0.95fr_0.55fr]">
        {/* Editorial Heading */}
        <div className="relative z-10 max-w-xl">
          <div className="mb-5 flex items-center gap-2 font-mono text-[11px] tracking-[0.16em] text-teal-bright uppercase">
            <span className="h-1.5 w-1.5 rounded-full bg-crimson-bright" aria-hidden="true" />
            <span>Engineering audit prototype</span>
          </div>
          <h1 className="font-serif text-5xl leading-[1.02] font-normal tracking-tight text-ceramic text-balance sm:text-7xl">
            Every cut pocket keeps its printed identity.
          </h1>
          <p className="mt-6 max-w-md text-sm leading-relaxed text-muted sm:text-base">
            StripLint tests whether product name, strength, batch, and expiry survive on the
            outgoing dose and on every remaining stock piece after a blister strip splits.
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => onOpenWorkspace('cg')}
              className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-crimson px-5 py-2.5 text-sm font-medium text-ceramic transition-colors hover:bg-crimson-bright"
            >
              <span>Open audit workspace</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <a
              href="#audit-matrix"
              className="inline-flex items-center rounded-full border border-hairline-strong px-5 py-2.5 text-sm font-medium text-ceramic transition-colors hover:bg-ceramic/8"
            >
              Review 2x5 benchmarks
            </a>
          </div>
        </div>

        {/* Center Glass Reticle with 3D Hero Capsule */}
        <div className="relative mx-auto flex aspect-[4/5] w-full max-w-[380px] items-center justify-center">
          <div className="glass-reticle relative h-full w-full overflow-hidden rounded-[2.25rem]">
            {/* Hairline circular reticle overlay */}
            <div
              className="pointer-events-none absolute inset-6 rounded-full border border-ceramic/20"
              aria-hidden="true"
            />
            <div
              className="pointer-events-none absolute top-1/2 left-4 h-px w-5 bg-ceramic/30"
              aria-hidden="true"
            />
            <div
              className="pointer-events-none absolute top-1/2 right-4 h-px w-5 bg-ceramic/30"
              aria-hidden="true"
            />
            <div
              className="pointer-events-none absolute top-4 left-1/2 h-5 w-px bg-ceramic/30"
              aria-hidden="true"
            />
            <div
              className="pointer-events-none absolute bottom-4 left-1/2 h-5 w-px bg-ceramic/30"
              aria-hidden="true"
            />

            <div className="absolute top-4 left-5 font-mono text-[10px] tracking-[0.14em] text-ceramic/70 uppercase">
              Oracle 2x5
            </div>
            <div className="absolute top-4 right-5 font-mono text-[10px] tracking-[0.14em] text-teal-bright uppercase tabular-nums">
              100.0 x 40.0 mm
            </div>

            <HeroCapsuleScene pointerRef={pointerRef} />

            <div className="pointer-events-none absolute right-5 bottom-4 left-5 flex items-center justify-between font-mono text-[10px] text-ceramic/70">
              <span>Cap clearcoat 1.0</span>
              <span className="tabular-nums">274 connected sets</span>
            </div>
          </div>
        </div>

        {/* Right Telemetry Column */}
        <div className="relative z-10 hidden flex-col gap-6 border-l border-hairline pl-6 lg:flex">
          <div>
            <p className="font-mono text-[10px] tracking-[0.14em] text-muted uppercase">
              Required fields
            </p>
            <p className="mt-1.5 font-mono text-xs text-ceramic">NAME, STRENGTH, BATCH, EXPIRY</p>
          </div>
          <div className="h-px bg-hairline" />
          <div>
            <p className="font-mono text-[10px] tracking-[0.14em] text-muted uppercase">
              Outcome states
            </p>
            <p className="mt-1.5 text-sm text-ceramic">PRESERVED, MISSING, UNKNOWN</p>
          </div>
          <div className="h-px bg-hairline" />
          <div>
            <p className="font-mono text-[10px] tracking-[0.14em] text-muted uppercase">
              Best 3-packet joint rate
            </p>
            <p className="mt-1 font-serif text-3xl text-teal-bright tabular-nums">41.61%</p>
            <p className="font-mono text-[11px] text-muted tabular-nums">BEG 114 / 274 splits</p>
          </div>
        </div>
      </div>
    </section>
  )
}
