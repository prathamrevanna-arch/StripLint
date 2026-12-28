import { Upload } from 'lucide-react'
import { useState, type ChangeEvent } from 'react'
import type { FixtureKey, ValidateResponse } from '../../types/contract'

const FIXTURE_OPTIONS: { key: FixtureKey; label: string; detail: string }[] = [
  { key: 'cg', label: 'CG Baseline (2x5)', detail: '2 packets, design simulation' },
  { key: 'cgj', label: 'CGJ Fixed-Site (2x5)', detail: '3 packets, +240 mm2 artwork' },
  { key: 'beg', label: 'BEG Relocated (2x5)', detail: '3 packets, optimal 114/274 joint' },
  { key: 'cg-photo-triage', label: 'CG Photo Audit + Triage', detail: '2 unreadable glare crops' },
]

interface AcquirePanelProps {
  activeFixture: FixtureKey
  onLoadFixture: (key: FixtureKey) => void
  onUploadExtract: (file: File, allowFallback: boolean) => Promise<void>
  validation: ValidateResponse | null
  busy: boolean
}

export function AcquirePanel({
  activeFixture,
  onLoadFixture,
  onUploadExtract,
  validation,
  busy,
}: AcquirePanelProps) {
  const [authorized, setAuthorized] = useState(false)
  const [allowFallback, setAllowFallback] = useState(true)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!authorized) {
      setUploadError('Confirm source authorization before sending an image to POST /extract.')
      return
    }
    if (!['image/jpeg', 'image/png'].includes(file.type)) {
      setUploadError('Only JPEG and PNG strip images are accepted.')
      return
    }
    setUploadError(null)
    await onUploadExtract(file, allowFallback)
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
        <h3 className="font-mono text-[11px] tracking-wider text-teal-bright uppercase">
          Synthetic fixtures
        </h3>
        <div className="mt-3 grid gap-2">
          {FIXTURE_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              type="button"
              disabled={busy}
              onClick={() => onLoadFixture(opt.key)}
              className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-2.5 text-left transition-colors ${
                activeFixture === opt.key
                  ? 'border-teal-bright bg-petrol/30 text-ceramic'
                  : 'border-hairline bg-surface hover:border-hairline-strong'
              }`}
            >
              <div>
                <p className="text-xs font-medium text-ceramic">{opt.label}</p>
                <p className="text-[11px] text-muted">{opt.detail}</p>
              </div>
              <span className="font-mono text-[10px] text-muted uppercase">
                {activeFixture === opt.key ? 'Loaded' : 'Load'}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
        <h3 className="font-mono text-[11px] tracking-wider text-ceramic uppercase">
          Image extraction (POST /extract)
        </h3>
        <p className="mt-1 text-xs text-muted">
          Routes first through gemini-helium, with optional gemini-4-neon retry for failed schema
          checks.
        </p>

        <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-ceramic/90">
          <input
            type="checkbox"
            checked={authorized}
            onChange={(e) => setAuthorized(e.target.checked)}
            className="mt-0.5 accent-crimson"
          />
          <span>I confirm this strip image is synthetic or authorized for audit.</span>
        </label>

        <label className="mt-2 flex cursor-pointer items-start gap-2 text-xs text-muted">
          <input
            type="checkbox"
            checked={allowFallback}
            onChange={(e) => setAllowFallback(e.target.checked)}
            className="mt-0.5 accent-teal"
          />
          <span>Allow gemini-4-neon fallback retry on unreadable glare crops.</span>
        </label>

        <label className="mt-4 flex cursor-pointer items-center justify-center gap-2 rounded-full border border-dashed border-hairline-strong px-4 py-2.5 text-xs font-medium text-ceramic transition-colors hover:border-teal-bright hover:text-teal-bright">
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{busy ? 'Extracting…' : 'Upload JPEG or PNG'}</span>
          <input
            type="file"
            accept="image/jpeg,image/png"
            disabled={busy}
            onChange={handleFileChange}
            className="sr-only"
          />
        </label>

        {uploadError ? (
          <p className="mt-2 text-xs text-crimson-bright" role="alert">
            {uploadError}
          </p>
        ) : null}
      </div>

      {validation ? (
        <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
          <div className="flex items-center justify-between">
            <h3 className="font-mono text-[11px] tracking-wider text-muted uppercase">
              Validation status
            </h3>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10px] uppercase ${
                validation.valid
                  ? 'border border-teal/50 bg-petrol/40 text-teal-bright'
                  : 'border border-amber/50 bg-amber/15 text-amber'
              }`}
            >
              {validation.valid ? 'Ready' : 'Blocked'}
            </span>
          </div>
          <p className="mt-2 font-mono text-[11px] text-muted">
            Scale calibrated: {validation.scale_calibrated ? 'Yes' : 'No (normalized coordinates)'}
          </p>
          {(validation.blockers ?? []).length > 0 ? (
            <ul className="mt-2 space-y-1 text-xs text-amber">
              {(validation.blockers ?? []).map((b) => (
                <li key={b}>• {b}</li>
              ))}
            </ul>
          ) : null}
          {Object.entries(validation.withheld_reasons ?? {}).map(([op, reason]) => (
            <p key={op} className="mt-2 rounded-lg border border-amber/30 bg-amber/10 p-2 text-[11px] text-amber">
              Withheld ({op}): {reason}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  )
}
