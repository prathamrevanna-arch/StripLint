import { ArrowUpRight } from 'lucide-react'
import type { FixtureKey } from '../../types/contract'

interface BenchmarkRow {
  design: string
  packets: number
  outgoing: string
  pairs: string
  singles: string
  joint: string
  jointPct: string
  status: 'baseline' | 'rejected' | 'accepted'
  note: string
  fixture: FixtureKey
}

const BENCHMARKS: BenchmarkRow[] = [
  {
    design: 'CG',
    packets: 2,
    outgoing: '247 / 274',
    pairs: '6 / 13',
    singles: '2 / 10',
    joint: '48 / 274',
    jointPct: '17.52%',
    status: 'baseline',
    note: 'Two-packet reference baseline',
    fixture: 'cg',
  },
  {
    design: 'CH',
    packets: 2,
    outgoing: '248 / 274',
    pairs: '5 / 13',
    singles: '2 / 10',
    joint: '50 / 274',
    jointPct: '18.25%',
    status: 'rejected',
    note: 'Pair regression from 6/13 to 5/13',
    fixture: 'cg',
  },
  {
    design: 'DG',
    packets: 2,
    outgoing: '238 / 274',
    pairs: '6 / 13',
    singles: '2 / 10',
    joint: '50 / 274',
    jointPct: '18.25%',
    status: 'rejected',
    note: 'Outgoing regression from 247/274 to 238/274',
    fixture: 'cg',
  },
  {
    design: 'CGJ',
    packets: 3,
    outgoing: '258 / 274',
    pairs: '8 / 13',
    singles: '3 / 10',
    joint: '106 / 274',
    jointPct: '38.69%',
    status: 'accepted',
    note: 'Fixed-site addition (+240 mm2)',
    fixture: 'cgj',
  },
  {
    design: 'BEG',
    packets: 3,
    outgoing: '250 / 274',
    pairs: '7 / 13',
    singles: '3 / 10',
    joint: '114 / 274',
    jointPct: '41.61%',
    status: 'accepted',
    note: 'Relocated optimal (+240 mm2)',
    fixture: 'beg',
  },
]

interface ClinicalAuditTableProps {
  onOpenWorkspace: (fixture?: FixtureKey) => void
}

export function ClinicalAuditTable({ onOpenWorkspace }: ClinicalAuditTableProps) {
  return (
    <section
      id="audit-matrix"
      className="border-t border-hairline bg-obsidian px-6 pt-24 pb-16 sm:px-10 sm:pt-32"
    >
      <div className="mx-auto max-w-7xl">
        <div className="mb-10 flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div>
            <p className="font-mono text-[11px] tracking-[0.16em] text-teal-bright uppercase">
              Canonical 2x5 reference check
            </p>
            <h2 className="mt-3 font-serif text-4xl font-normal text-ceramic sm:text-5xl">
              What the headline totals conceal.
            </h2>
          </div>
          <p className="max-w-sm text-sm text-muted">
            Two packets cap joint coverage at 90/274 (32.85%). Meeting a 35% target requires a
            third 4-field packet.
          </p>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-hairline bg-surface">
          <table className="w-full min-w-[780px] border-collapse text-left">
            <thead>
              <tr className="border-b border-hairline font-mono text-[11px] tracking-wider text-muted uppercase">
                <th className="px-5 py-4 font-medium">Design</th>
                <th className="px-4 py-4 font-medium">Packets</th>
                <th className="px-4 py-4 font-medium">Outgoing</th>
                <th className="px-4 py-4 font-medium">Pairs</th>
                <th className="px-4 py-4 font-medium">Singles</th>
                <th className="px-4 py-4 font-medium">Joint</th>
                <th className="px-4 py-4 font-medium">Floor check</th>
                <th className="px-5 py-4 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {BENCHMARKS.map((row) => (
                <tr
                  key={row.design}
                  className="border-b border-hairline/60 transition-colors last:border-b-0 hover:bg-surface-raised"
                >
                  <td className="px-5 py-4 font-mono text-sm font-medium text-ceramic">
                    {row.design}
                  </td>
                  <td className="px-4 py-4 font-mono text-sm text-muted tabular-nums">
                    {row.packets}
                  </td>
                  <td className="px-4 py-4 font-mono text-sm text-ceramic tabular-nums">
                    {row.outgoing}
                  </td>
                  <td className="px-4 py-4 font-mono text-sm text-ceramic tabular-nums">
                    {row.pairs}
                  </td>
                  <td className="px-4 py-4 font-mono text-sm text-ceramic tabular-nums">
                    {row.singles}
                  </td>
                  <td className="px-4 py-4 font-mono text-sm text-ceramic tabular-nums">
                    {row.joint} <span className="text-muted">({row.jointPct})</span>
                  </td>
                  <td className="px-4 py-4">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 font-mono text-[10px] tracking-wider uppercase ${
                        row.status === 'rejected'
                          ? 'border border-crimson-bright/40 bg-crimson/20 text-crimson-bright'
                          : row.status === 'accepted'
                            ? 'border border-teal/50 bg-petrol/40 text-teal-bright'
                            : 'border border-hairline-strong bg-ceramic/5 text-ceramic/80'
                      }`}
                    >
                      {row.status}
                    </span>
                    <p className="mt-1 text-xs text-muted">{row.note}</p>
                  </td>
                  <td className="px-5 py-4 text-right">
                    <button
                      type="button"
                      onClick={() => onOpenWorkspace(row.fixture)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-hairline-strong px-3 py-1.5 text-xs font-medium text-ceramic transition-colors hover:border-teal-bright hover:text-teal-bright"
                    >
                      <span>Inspect</span>
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <footer className="mt-16 flex flex-col justify-between gap-4 border-t border-hairline pt-8 text-xs text-muted md:flex-row md:items-center">
          <p className="max-w-3xl leading-relaxed">
            Engineering audit and decision-support output only. StripLint does not establish
            regulatory approval, clinical advice, manufacturing readiness, or pack release
            authorization.
          </p>
          <p className="font-mono text-[11px] text-ceramic/60">StripLint v0.1.0</p>
        </footer>
      </div>
    </section>
  )
}
