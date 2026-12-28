import { ArrowRight } from 'lucide-react'
import { useState, type KeyboardEvent } from 'react'
import type { FixtureKey } from '../../types/contract'
import { BlisterStripScene } from '../three/BlisterStripScene'

interface Pillar {
  id: string
  label: string
  title: string
  description: string
  metric: string
  fixture: FixtureKey
}

const PILLARS: Pillar[] = [
  {
    id: 'split-stock',
    label: 'Split stock detection',
    title: 'Catch disconnected stock before release',
    description:
      'Tearing CH on the 2-packet CG strip leaves ABFG complete and DEIJ blank. Joint scoring counts the failure even though CH passes on its own.',
    metric: 'CH drops pairs from 6/13 to 5/13',
    fixture: 'cg',
  },
  {
    id: 'three-state',
    label: 'Three-state outcomes',
    title: 'Zero credit for ambiguous glare',
    description:
      'Every required field on every piece is strictly PRESERVED, MISSING, or UNKNOWN. Unreadable crops route to manual review rather than guessing.',
    metric: 'UNKNOWN earns 0 success credit',
    fixture: 'cg-photo-triage',
  },
  {
    id: 'placement',
    label: 'CP-SAT placement',
    title: 'Relocate three packets instead of printing four',
    description:
      'Moving from fixed CGJ to relocated BEG keeps the same 240 mm2 artwork budget while raising joint coverage across 274 connected splits.',
    metric: 'BEG reaches 114/274 (41.61%)',
    fixture: 'beg',
  },
  {
    id: 'replay',
    label: 'Sequential replay',
    title: 'Track incomplete units across real doses',
    description:
      'The ABC, FG, DEIJ, H dispensing trace exposes stock failure at step 2 with 5 incomplete units and refuses to double-count cell H.',
    metric: 'Peak incomplete stock: 5 units',
    fixture: 'cg',
  },
]

interface KeyPillarsDiamondProps {
  onOpenWorkspace: (fixture?: FixtureKey) => void
}

export function KeyPillarsDiamond({ onOpenWorkspace }: KeyPillarsDiamondProps) {
  const [activeIndex, setActiveIndex] = useState(0)
  const active = PILLARS[activeIndex]

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      setActiveIndex((prev) => (prev + 1) % PILLARS.length)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      setActiveIndex((prev) => (prev - 1 + PILLARS.length) % PILLARS.length)
    }
  }

  return (
    <section
      id="pillars"
      className="relative overflow-hidden border-t border-hairline bg-obsidian px-6 py-24 sm:px-10 sm:py-32"
      onKeyDown={handleKeyDown}
    >
      <div className="mx-auto grid max-w-7xl items-center gap-16 lg:grid-cols-[0.9fr_1.1fr_0.28fr]">
        {/* Left Editorial Column */}
        <div>
          <div className="mb-4 flex items-center gap-2 font-mono text-[11px] tracking-[0.16em] text-teal-bright uppercase">
            <span className="h-1.5 w-1.5 rounded-full bg-crimson-bright" aria-hidden="true" />
            <span>Key pillars</span>
          </div>

          <h2 className="font-serif text-4xl leading-[1.05] font-normal text-ceramic text-balance sm:text-5xl">
            {active.title}
          </h2>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-muted">{active.description}</p>
          <p className="mt-4 font-mono text-xs text-teal-bright tabular-nums">{active.metric}</p>

          <button
            type="button"
            onClick={() => onOpenWorkspace(active.fixture)}
            className="mt-7 inline-flex cursor-pointer items-center gap-2 rounded-full bg-crimson px-5 py-2.5 text-xs font-semibold text-ceramic transition-colors hover:bg-crimson-bright"
          >
            <span>Inspect in workspace</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <div className="mt-10 border-t border-hairline pt-4" role="tablist" aria-label="Key audit pillars">
            {PILLARS.map((pillar, idx) => {
              const selected = idx === activeIndex
              return (
                <button
                  key={pillar.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveIndex(idx)}
                  className={`flex w-full cursor-pointer items-center justify-between border-b border-hairline/70 py-3 text-left font-mono text-xs tracking-wider uppercase transition-colors ${
                    selected ? 'text-teal-bright' : 'text-muted hover:text-ceramic'
                  }`}
                >
                  <span>{selected ? `-> ${pillar.label}` : pillar.label}</span>
                  <span className="tabular-nums">0{idx + 1}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Center Rotated Diamond 3D Viewport */}
        <div className="relative mx-auto flex aspect-square w-full max-w-[440px] items-center justify-center">
          <div
            className="pointer-events-none absolute -inset-4 rounded-full border border-teal/35"
            aria-hidden="true"
          />
          <div className="diamond-frame relative h-[78%] w-[78%] overflow-hidden border border-hairline-strong bg-gradient-to-br from-[#e7ecef] via-[#f2f4f5] to-[#cbd4d8] shadow-[0_32px_90px_rgba(0,0,0,0.6)]">
            <div className="diamond-counter h-full w-full">
              <BlisterStripScene mode="pillars" activePillar={activeIndex} />
            </div>
          </div>
        </div>

        {/* Right Ghost Diamond Stepper */}
        <div className="hidden items-center justify-center lg:flex">
          <div className="diamond-frame flex h-32 w-32 items-center justify-center border border-hairline">
            <div className="diamond-counter flex items-center gap-2">
              {PILLARS.map((pillar, idx) => (
                <button
                  key={pillar.id}
                  type="button"
                  aria-label={`Show pillar ${idx + 1}: ${pillar.label}`}
                  onClick={() => setActiveIndex(idx)}
                  className={`h-2 w-2 cursor-pointer rounded-full transition-colors ${
                    idx === activeIndex ? 'bg-teal-bright' : 'bg-ceramic/25 hover:bg-ceramic/50'
                  }`}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
