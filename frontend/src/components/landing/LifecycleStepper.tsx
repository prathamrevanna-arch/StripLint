import { useState } from 'react'

const STAGES = [
  {
    index: '01',
    name: 'Acquire',
    endpoint: 'POST /extract',
    routing: 'gemini-helium first pass, gemini-4-neon retry',
    detail:
      'Submit an authorized JPEG or PNG, or load a canonical 2x5 fixture. Validation failures retry once with gemini-4-neon before staying UNKNOWN.',
  },
  {
    index: '02',
    name: 'Confirm',
    endpoint: 'POST /validate and POST /revisions/derive',
    routing: 'Manual reviewer confirmation',
    detail:
      'Check boxes, grid topology, and scale status. Every edit creates a new immutable SourceRevision and invalidates downstream audit scores.',
  },
  {
    index: '03',
    name: 'Audit',
    endpoint: 'POST /audit and POST /replay',
    routing: 'Deterministic Python geometry',
    detail:
      'Evaluate all 44 rectangular, 90 connected-stock, and 274 connected proper sets plus sequential dispensing traces such as ABC, FG, DEIJ, H.',
  },
  {
    index: '04',
    name: 'Compare',
    endpoint: 'POST /optimize and POST /budget',
    routing: 'OR-Tools CP-SAT and scarcity bounds',
    detail:
      'Compare fixed-site CGJ against relocated BEG on identical baseline floors. Inspect every lost and gained event ID rather than summary averages.',
  },
  {
    index: '05',
    name: 'Verify',
    endpoint: 'POST /visual-test and POST /export',
    routing: 'Independent check plus blind fragment test',
    detail:
      'Keep blind fragment recognition separate from geometric scoring. Export a digest-bound ResultBundle with mandatory non-regulatory restrictions.',
  },
]

export function LifecycleStepper() {
  const [active, setActive] = useState(0)
  const current = STAGES[active]

  return (
    <section
      id="lifecycle"
      className="border-t border-hairline bg-[#0d1213] px-6 py-24 sm:px-10 sm:py-32"
    >
      <div className="mx-auto grid max-w-7xl gap-12 lg:grid-cols-[0.85fr_1.15fr]">
        {/* Sticky Left Column */}
        <div className="lg:sticky lg:top-28 lg:self-start">
          <p className="font-mono text-[11px] tracking-[0.16em] text-teal-bright uppercase">
            Five-stage workflow
          </p>
          <h2 className="mt-3 font-serif text-4xl leading-tight font-normal text-ceramic sm:text-5xl">
            From strip image to verified decision bundle.
          </h2>
          <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted">
            Select any stage to inspect its FastAPI endpoint and execution boundary. No language
            model modifies geometric scores or solver proof status.
          </p>

          <div className="mt-8 rounded-2xl border border-hairline bg-surface p-6">
            <p className="font-mono text-[10px] tracking-[0.14em] text-muted uppercase">
              Active stage {current.index}
            </p>
            <p className="mt-1 font-serif text-3xl text-ceramic">{current.name}</p>
            <p className="mt-3 font-mono text-xs text-teal-bright">{current.endpoint}</p>
            <p className="mt-1 text-xs text-muted">{current.routing}</p>
          </div>
        </div>

        {/* Right Stage Cards */}
        <div className="flex flex-col gap-4">
          {STAGES.map((stage, idx) => {
            const isSelected = idx === active
            return (
              <button
                key={stage.index}
                type="button"
                onClick={() => setActive(idx)}
                className={`group w-full cursor-pointer rounded-2xl border p-6 text-left transition-colors ${
                  isSelected
                    ? 'border-teal/70 bg-surface'
                    : 'border-hairline bg-obsidian/60 hover:border-hairline-strong hover:bg-surface/60'
                }`}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-baseline gap-4">
                    <span className="font-mono text-xs text-teal-bright tabular-nums">
                      {stage.index}
                    </span>
                    <h3 className="font-serif text-3xl font-normal text-ceramic">{stage.name}</h3>
                  </div>
                  <span className="hidden rounded-full border border-hairline px-3 py-1 font-mono text-[10px] text-muted sm:inline">
                    {stage.endpoint}
                  </span>
                </div>
                <p className="mt-3 pl-8 text-sm leading-relaxed text-muted">{stage.detail}</p>
                <p className="mt-3 pl-8 font-mono text-[11px] text-ceramic/70">{stage.routing}</p>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}
