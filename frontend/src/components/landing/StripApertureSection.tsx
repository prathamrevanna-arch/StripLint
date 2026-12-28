import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { useEffect, useRef } from 'react'
import { usePrefersReducedMotion } from '../../lib/useReducedMotion'
import { BlisterStripScene } from '../three/BlisterStripScene'

gsap.registerPlugin(ScrollTrigger)

const POPULATIONS = [
  { count: '274', label: 'All connected proper sets', detail: 'Every non-empty tear leaving stock' },
  { count: '90', label: 'Connected-stock events', detail: 'Splits that keep stock in one piece' },
  { count: '44', label: 'Rectangular proper sets', detail: 'Axis-aligned straight cuts only' },
]

export function StripApertureSection() {
  const sectionRef = useRef<HTMLElement>(null)
  const maskRef = useRef<HTMLDivElement>(null)
  const scrollProgressRef = useRef(0.5)
  const reducedMotion = usePrefersReducedMotion()

  useEffect(() => {
    const section = sectionRef.current
    const mask = maskRef.current
    if (!section || !mask || reducedMotion) {
      scrollProgressRef.current = 0.5
      return
    }

    const ctx = gsap.context(() => {
      gsap.fromTo(
        mask,
        {
          clipPath: 'inset(18% 22% 18% 22% round 2.5rem)',
          scale: 0.94,
        },
        {
          clipPath: 'inset(0% 0% 0% 0% round 1.75rem)',
          scale: 1,
          ease: 'none',
          scrollTrigger: {
            trigger: section,
            start: 'top 78%',
            end: 'bottom 35%',
            scrub: 0.6,
            onUpdate: (self) => {
              scrollProgressRef.current = self.progress
            },
          },
        },
      )
    }, section)

    return () => ctx.revert()
  }, [reducedMotion])

  return (
    <section
      ref={sectionRef}
      id="aperture"
      className="relative border-t border-hairline bg-obsidian px-6 py-24 sm:px-10 sm:py-32"
    >
      <div className="mx-auto max-w-7xl">
        <div className="mb-12 flex flex-col justify-between gap-6 md:flex-row md:items-end">
          <div className="max-w-2xl">
            <p className="font-mono text-[11px] tracking-[0.16em] text-teal-bright uppercase">
              Separation geometry
            </p>
            <h2 className="mt-3 font-serif text-4xl leading-tight font-normal text-ceramic text-balance sm:text-6xl">
              One 2x5 strip produces 274 connected splits.
            </h2>
          </div>
          <p className="max-w-sm text-sm leading-relaxed text-muted">
            Pure Python geometry evaluates every tear without an LLM. Rectangular cuts hide split
            stock failures such as CH leaving ABFG and DEIJ apart.
          </p>
        </div>

        <div
          ref={maskRef}
          className="relative h-[420px] w-full overflow-hidden rounded-[1.75rem] border border-hairline bg-gradient-to-b from-[#0d2226] via-surface to-obsidian sm:h-[520px]"
        >
          <div className="pointer-events-none absolute top-5 left-6 z-10 flex items-center gap-3 font-mono text-[11px] text-ceramic/80">
            <span className="rounded-full border border-teal/50 bg-petrol/40 px-2.5 py-1 text-teal-bright">
              Grid-agnostic engine
            </span>
            <span className="hidden text-muted sm:inline">Default oracle: 2x5 (A to J)</span>
          </div>

          <BlisterStripScene mode="aperture" scrollProgressRef={scrollProgressRef} />

          <div className="pointer-events-none absolute right-6 bottom-5 left-6 z-10 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-muted">
            <span>Packets highlighted in petrol teal: C, G</span>
            <span className="tabular-nums">1,023 nonempty masks evaluated</span>
          </div>
        </div>

        <div className="mt-8 grid gap-4 sm:grid-cols-3">
          {POPULATIONS.map((item) => (
            <div
              key={item.label}
              className="rounded-2xl border border-hairline bg-surface p-6"
            >
              <p className="font-serif text-5xl font-normal text-ceramic tabular-nums">
                {item.count}
              </p>
              <p className="mt-2 text-sm font-medium text-ceramic">{item.label}</p>
              <p className="mt-1 text-xs text-muted">{item.detail}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
