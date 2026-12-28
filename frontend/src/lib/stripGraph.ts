import type {
  ComponentOutcome,
  ComponentRole,
  ComponentStatus,
  FieldOutcome,
  FieldOutcomeState,
  FieldType,
  Instance,
  Polygon2D,
  StripGeometry,
} from '../types/contract'

export const REQUIRED_FIELDS: FieldType[] = ['NAME', 'STRENGTH', 'BATCH', 'EXPIRY']

export interface LiveSplitEvaluation {
  consumedCells: string[]
  outgoingCells: string[]
  stockGroups: string[][]
  outgoingOutcome: ComponentOutcome | null
  stockOutcomes: ComponentOutcome[]
  exposedSeamIds: string[]
  packetCells: string[]
  failedStockCells: string[]
  unknownCells: string[]
  incompleteStockUnits: number
}

export function polygonBounds(poly: Polygon2D): {
  minX: number
  minY: number
  maxX: number
  maxY: number
  cx: number
  cy: number
} {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const pt of poly.points) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  }
}

export function instanceBelongsToCell(inst: Instance, geometry: StripGeometry): string | null {
  if (inst.cell_hint) return inst.cell_hint
  const b = polygonBounds(inst.polygon)
  for (const cell of geometry.cells) {
    const cb = polygonBounds(cell.polygon)
    if (b.cx >= cb.minX && b.cx <= cb.maxX && b.cy >= cb.minY && b.cy <= cb.maxY) {
      return cell.cell_id
    }
  }
  return null
}

export function computeConnectedComponents(
  geometry: StripGeometry,
  activeIds: Set<string>,
): string[][] {
  const order = new Map<string, number>()
  geometry.cells.forEach((cell, idx) => order.set(cell.cell_id, idx))

  const adj = new Map<string, string[]>()
  for (const id of activeIds) adj.set(id, [])
  for (const [a, b] of geometry.neighbor_pairs ?? []) {
    if (activeIds.has(a) && activeIds.has(b)) {
      adj.get(a)?.push(b)
      adj.get(b)?.push(a)
    }
  }

  const visited = new Set<string>()
  const groups: string[][] = []
  const sortedActive = [...activeIds].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))

  for (const start of sortedActive) {
    if (visited.has(start)) continue
    const queue = [start]
    visited.add(start)
    const comp: string[] = []
    while (queue.length > 0) {
      const cur = queue.shift() as string
      comp.push(cur)
      const neighbors = adj.get(cur) ?? []
      for (const nxt of neighbors) {
        if (!visited.has(nxt)) {
          visited.add(nxt)
          queue.push(nxt)
        }
      }
    }
    comp.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    groups.push(comp)
  }
  return groups
}

export function evaluateComponent(
  componentId: string,
  role: ComponentRole,
  cellIds: string[],
  instances: Instance[],
  geometry: StripGeometry,
): ComponentOutcome {
  const cellSet = new Set(cellIds)
  const fieldOutcomes: FieldOutcome[] = REQUIRED_FIELDS.map((field) => {
    const matches = instances.filter((inst) => {
      if (inst.type !== field) return false
      const cid = instanceBelongsToCell(inst, geometry)
      return cid !== null && cellSet.has(cid)
    })

    const preserved = matches.find(
      (inst) =>
        (inst.observation_state ?? 'visible') === 'visible' &&
        inst.review_state !== 'rejected' &&
        inst.review_state !== 'blocked_conflict' &&
        typeof inst.raw === 'string' &&
        inst.raw.trim().length > 0,
    )
    if (preserved) {
      return {
        field,
        state: 'PRESERVED' as FieldOutcomeState,
        retained_instance_id: preserved.instance_id,
        missing_reason: null,
      }
    }

    const unknown = matches.find(
      (inst) =>
        inst.observation_state === 'unreadable' ||
        inst.observation_state === 'partial' ||
        inst.review_state === 'blocked_conflict',
    )
    if (unknown) {
      return {
        field,
        state: 'UNKNOWN' as FieldOutcomeState,
        retained_instance_id: null,
        missing_reason: null,
        note: unknown.reason ?? unknown.issue ?? 'Unverified mark earns zero success credit.',
      }
    }

    return {
      field,
      state: 'MISSING' as FieldOutcomeState,
      retained_instance_id: null,
      missing_reason: 'outside',
    }
  })

  const states = new Set(fieldOutcomes.map((fo) => fo.state))
  let status: ComponentStatus = 'COMPLETE'
  if (states.has('MISSING')) status = 'FAILED_MISSING'
  else if (states.has('UNKNOWN')) status = 'UNRESOLVED_UNKNOWN'

  return {
    component_id: componentId,
    role,
    cell_ids: cellIds,
    field_outcomes: fieldOutcomes,
    status,
  }
}

export function evaluateLiveSplit(
  geometry: StripGeometry,
  instances: Instance[],
  outgoingCells: string[],
  consumedCells: string[],
): LiveSplitEvaluation {
  const outSet = new Set(outgoingCells)
  const consumedSet = new Set(consumedCells)
  const stockSet = new Set<string>()
  for (const cell of geometry.cells) {
    if (!outSet.has(cell.cell_id) && !consumedSet.has(cell.cell_id)) {
      stockSet.add(cell.cell_id)
    }
  }

  const stockGroups = computeConnectedComponents(geometry, stockSet)
  const outgoingOutcome =
    outgoingCells.length > 0
      ? evaluateComponent(
          `out-${outgoingCells.join('')}`,
          'outgoing',
          outgoingCells,
          instances,
          geometry,
        )
      : null

  const stockOutcomes = stockGroups.map((group) =>
    evaluateComponent(`stock-${group.join('')}`, 'stock', group, instances, geometry),
  )

  // Exposed seams along boundary between outgoing / consumed / stock
  const exposedSeamIds: string[] = []
  for (const seam of geometry.seam_polylines ?? []) {
    const aOut = outSet.has(seam.cell_a)
    const bOut = outSet.has(seam.cell_b)
    const aCon = consumedSet.has(seam.cell_a)
    const bCon = consumedSet.has(seam.cell_b)
    if (aOut !== bOut || aCon !== bCon) {
      exposedSeamIds.push(seam.seam_id)
    }
  }

  // Cells hosting full or partial packets
  const packetCellSet = new Set<string>()
  const unknownCellSet = new Set<string>()
  for (const inst of instances) {
    const cid = instanceBelongsToCell(inst, geometry)
    if (!cid) continue
    packetCellSet.add(cid)
    if (
      inst.observation_state === 'unreadable' ||
      inst.observation_state === 'partial' ||
      inst.review_state === 'blocked_conflict'
    ) {
      unknownCellSet.add(cid)
    }
  }

  const failedStockCells: string[] = []
  let incompleteStockUnits = 0
  for (const comp of stockOutcomes) {
    if (comp.status !== 'COMPLETE') {
      failedStockCells.push(...comp.cell_ids)
      incompleteStockUnits += comp.cell_ids.length
    }
  }

  return {
    consumedCells,
    outgoingCells,
    stockGroups,
    outgoingOutcome,
    stockOutcomes,
    exposedSeamIds,
    packetCells: [...packetCellSet],
    failedStockCells,
    unknownCells: [...unknownCellSet],
    incompleteStockUnits,
  }
}

export function getInstanceState(inst: Instance): FieldOutcomeState {
  if (
    inst.observation_state === 'unreadable' ||
    inst.observation_state === 'partial' ||
    inst.review_state === 'blocked_conflict'
  ) {
    return 'UNKNOWN'
  }
  if (inst.observation_state === 'absent' || !inst.raw || inst.raw.trim().length === 0) {
    return 'MISSING'
  }
  return 'PRESERVED'
}

export function computeCellFailureHeatmap(
  geometry: StripGeometry,
  instances: Instance[],
): Map<string, { failCount: number; totalCount: number; share: number }> {
  // Exact conditional failure share over singletons and adjacent pairs containing each cell.
  const result = new Map<string, { failCount: number; totalCount: number; share: number }>()
  const events: string[][] = geometry.cells.map((c) => [c.cell_id])
  for (const [a, b] of geometry.neighbor_pairs ?? []) {
    events.push([a, b])
  }

  for (const cell of geometry.cells) {
    let total = 0
    let fail = 0
    for (const evt of events) {
      if (!evt.includes(cell.cell_id)) continue
      total += 1
      const split = evaluateLiveSplit(geometry, instances, evt, [])
      const outOk = split.outgoingOutcome?.status === 'COMPLETE'
      const stockOk = split.stockOutcomes.every((s) => s.status === 'COMPLETE')
      if (!(outOk && stockOk)) fail += 1
    }
    result.set(cell.cell_id, {
      failCount: fail,
      totalCount: total,
      share: total > 0 ? fail / total : 0,
    })
  }
  return result
}

export function formatPct(value: number): string {
  return `${(value * 100).toFixed(2)}%`
}
