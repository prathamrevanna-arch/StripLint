import { Check, Pencil } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { getInstanceState } from '../../lib/stripGraph'
import type { Instance, TriageItem } from '../../types/contract'

interface TriageQueuePanelProps {
  instances: Instance[]
  triageQueue: TriageItem[]
  selectedInstanceId: string | null
  onSelectInstance: (id: string) => void
  onConfirmInstance: (inst: Instance, rawText: string) => Promise<void>
  onOpenHistory: () => void
  invalidatedByEdit: boolean
  onRerunAudit: () => Promise<void>
  busy: boolean
}

export function TriageQueuePanel({
  instances,
  triageQueue,
  selectedInstanceId,
  onSelectInstance,
  onConfirmInstance,
  onOpenHistory,
  invalidatedByEdit,
  onRerunAudit,
  busy,
}: TriageQueuePanelProps) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftText, setDraftText] = useState('')

  const instMap = useMemo(
    () => new Map(instances.map((i) => [i.instance_id, i])),
    [instances],
  )

  // Ordered items: triageQueue first, then remaining instances
  const orderedIds = useMemo(
    () => [
      ...triageQueue.map((t) => t.instance_id),
      ...instances
        .map((i) => i.instance_id)
        .filter((id) => !triageQueue.some((t) => t.instance_id === id)),
    ],
    [triageQueue, instances],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      if (orderedIds.length === 0) return

      const currentIdx = selectedInstanceId ? orderedIds.indexOf(selectedInstanceId) : -1
      if (event.key === 'j' || event.key === 'ArrowDown') {
        event.preventDefault()
        const nextIdx = (currentIdx + 1) % orderedIds.length
        onSelectInstance(orderedIds[nextIdx])
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        event.preventDefault()
        const prevIdx = currentIdx <= 0 ? orderedIds.length - 1 : currentIdx - 1
        onSelectInstance(orderedIds[prevIdx])
      } else if (event.key === 'u') {
        event.preventDefault()
        onOpenHistory()
      } else if (event.key === 'Enter' && selectedInstanceId) {
        const inst = instMap.get(selectedInstanceId)
        if (inst && inst.raw) {
          event.preventDefault()
          void onConfirmInstance(inst, inst.raw)
        }
      } else if (event.key === 'e' && selectedInstanceId) {
        const inst = instMap.get(selectedInstanceId)
        if (inst) {
          event.preventDefault()
          setEditingId(inst.instance_id)
          setDraftText(inst.raw ?? inst.original_raw ?? '')
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [orderedIds, selectedInstanceId, onSelectInstance, onOpenHistory, onConfirmInstance, instMap])

  return (
    <div className="space-y-4">
      {invalidatedByEdit ? (
        <div
          className="rounded-xl border border-amber/50 bg-amber/12 p-3.5"
          role="status"
          aria-live="polite"
        >
          <p className="font-mono text-[11px] font-medium text-amber uppercase">
            Scores invalidated by revision edit
          </p>
          <p className="mt-1 text-xs text-ceramic/85">
            A new immutable SourceRevision was created. Re-run the deterministic audit to update
            counts.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onRerunAudit()}
            className="mt-3 cursor-pointer rounded-full bg-crimson px-3.5 py-1.5 text-xs font-medium text-ceramic transition-colors hover:bg-crimson-bright disabled:opacity-50"
          >
            {busy ? 'Auditing…' : 'Re-run Audit'}
          </button>
        </div>
      ) : null}

      <div className="flex items-center justify-between text-[11px] text-muted">
        <span className="font-mono uppercase tracking-wider">
          Triage queue ({triageQueue.length} unresolved)
        </span>
        <span className="font-mono text-[10px]">Keys: j/k, e edit, Enter confirm, u history</span>
      </div>

      {triageQueue.length === 0 ? (
        <div className="rounded-xl border border-teal/40 bg-petrol/20 p-4 text-xs text-teal-bright">
          Zero unresolved UNKNOWN observations in this revision.
        </div>
      ) : (
        <div className="space-y-2">
          {triageQueue.map((item) => {
            const inst = instMap.get(item.instance_id)
            if (!inst) return null
            const selected = inst.instance_id === selectedInstanceId
            const editing = editingId === inst.instance_id
            const state = getInstanceState(inst)

            return (
              <div
                key={item.instance_id}
                className={`rounded-xl border p-3 transition-colors ${
                  selected ? 'border-teal-bright bg-surface-raised' : 'border-hairline bg-obsidian/70'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectInstance(inst.instance_id)}
                    className="min-w-0 flex-1 cursor-pointer text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[10px] text-muted tabular-nums">
                        #{item.priority_rank}
                      </span>
                      <span className="font-mono text-xs font-medium text-ceramic">
                        {inst.type} ({inst.cell_hint ?? '?'})
                      </span>
                      <span className="rounded-full border border-amber/50 bg-amber/15 px-2 py-0.5 font-mono text-[9px] text-amber uppercase">
                        {state}
                      </span>
                      {item.is_blocker ? (
                        <span className="rounded-full border border-crimson-bright/40 bg-crimson/20 px-2 py-0.5 font-mono text-[9px] text-crimson-bright uppercase">
                          Blocker
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 text-xs text-muted">{item.reason}</p>
                    <p className="mt-1 font-mono text-[10px] text-ceramic/70 tabular-nums">
                      Joint impact: {item.changed_joint_events} events | Field impact:{' '}
                      {item.changed_field_events}
                    </p>
                  </button>
                </div>

                {editing ? (
                  <form
                    className="mt-3 space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (!draftText.trim()) return
                      void onConfirmInstance(inst, draftText.trim())
                      setEditingId(null)
                    }}
                  >
                    <label className="block font-mono text-[10px] text-muted uppercase">
                      Corrected printed text (preserves original_raw)
                      <input
                        type="text"
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder="EXP 12/2028…"
                        className="mt-1 w-full rounded-lg border border-hairline-strong bg-obsidian px-2.5 py-1.5 font-mono text-xs text-ceramic"
                      />
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="submit"
                        disabled={busy || !draftText.trim()}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-teal px-3 py-1 text-xs font-medium text-obsidian hover:bg-teal-bright disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" aria-hidden="true" />
                        <span>Save revision</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="cursor-pointer rounded-full border border-hairline px-3 py-1 text-xs text-muted hover:text-ceramic"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="mt-2.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(inst.instance_id)
                        setDraftText(inst.raw ?? inst.original_raw ?? '')
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-hairline px-2.5 py-1 text-[11px] text-ceramic hover:border-teal-bright hover:text-teal-bright"
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                      <span>Edit and confirm</span>
                    </button>
                    {inst.original_raw ? (
                      <span className="truncate font-mono text-[10px] text-muted">
                        raw: {inst.original_raw}
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
