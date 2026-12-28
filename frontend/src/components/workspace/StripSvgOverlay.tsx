import { useMemo } from 'react'
import {
  getInstanceState,
  polygonBounds,
  type LiveSplitEvaluation,
} from '../../lib/stripGraph'
import type { Instance, Polygon2D, StripGeometry } from '../../types/contract'

interface StripSvgOverlayProps {
  geometry: StripGeometry
  instances: Instance[]
  split: LiveSplitEvaluation
  heatmap: Map<string, { failCount: number; totalCount: number; share: number }>
  showHeatmap: boolean
  overlayOpacity: number
  showSourceBackdrop: boolean
  selectedInstanceId: string | null
  onSelectInstance: (instanceId: string) => void
  onToggleCell: (cellId: string) => void
}

function toPointsAttr(poly: Polygon2D): string {
  return poly.points.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' ')
}

export function StripSvgOverlay({
  geometry,
  instances,
  split,
  heatmap,
  showHeatmap,
  overlayOpacity,
  showSourceBackdrop,
  selectedInstanceId,
  onSelectInstance,
  onToggleCell,
}: StripSvgOverlayProps) {
  const outlineBounds = useMemo(() => polygonBounds(geometry.oriented_outline), [geometry])
  const pad = 4
  const viewBox = `${outlineBounds.minX - pad} ${outlineBounds.minY - pad} ${
    outlineBounds.maxX - outlineBounds.minX + pad * 2
  } ${outlineBounds.maxY - outlineBounds.minY + pad * 2}`

  const outSet = useMemo(() => new Set(split.outgoingCells), [split.outgoingCells])
  const conSet = useMemo(() => new Set(split.consumedCells), [split.consumedCells])
  const failStockSet = useMemo(() => new Set(split.failedStockCells), [split.failedStockCells])
  const unkSet = useMemo(() => new Set(split.unknownCells), [split.unknownCells])
  const exposedSet = useMemo(() => new Set(split.exposedSeamIds), [split.exposedSeamIds])

  return (
    <div className="relative h-full w-full">
      <svg
        viewBox={viewBox}
        className="h-full w-full select-none"
        role="img"
        aria-label={`Interactive blister strip SVG overlay with ${geometry.cells.length} cells`}
      >
        <defs>
          <pattern id="foil-grain" width="2" height="2" patternUnits="userSpaceOnUse">
            <rect width="2" height="2" fill="#1b2023" />
            <line x1="0" y1="1" x2="2" y2="1" stroke="#242b2f" strokeWidth="0.35" />
          </pattern>
          <pattern id="seam-hazard" width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="2.4" stroke="#e63946" strokeWidth="0.7" strokeOpacity="0.65" />
          </pattern>
        </defs>

        {/* Optional synthetic rectified foil backdrop for side-by-side comparison */}
        {showSourceBackdrop ? (
          <g>
            <polygon
              points={toPointsAttr(geometry.oriented_outline)}
              fill="url(#foil-grain)"
              stroke="#465158"
              strokeWidth="0.45"
            />
            {geometry.cells.map((cell) =>
              cell.pocket_keep_out ? (
                <polygon
                  key={`src-pocket-${cell.cell_id}`}
                  points={toPointsAttr(cell.pocket_keep_out)}
                  fill="#0e1214"
                  stroke="#364045"
                  strokeWidth="0.25"
                />
              ) : null,
            )}
          </g>
        ) : null}

        {/* Interactive cells */}
        <g style={{ opacity: overlayOpacity }}>
          {geometry.cells.map((cell) => {
            const cb = polygonBounds(cell.polygon)
            const isOut = outSet.has(cell.cell_id)
            const isCon = conSet.has(cell.cell_id)
            const isFailStock = failStockSet.has(cell.cell_id)
            const isUnk = unkSet.has(cell.cell_id)
            const hm = heatmap.get(cell.cell_id)

            let fill = '#13181b'
            let stroke = 'rgba(242, 244, 245, 0.24)'
            let roleLabel = 'STOCK'
            let roleColor = '#9ca8ae'

            if (showHeatmap && hm) {
              const alpha = Math.max(0.14, Math.min(0.68, hm.share * 0.72))
              fill = `rgba(200, 30, 43, ${alpha.toFixed(2)})`
              stroke = 'rgba(230, 57, 70, 0.55)'
              roleLabel = `${hm.failCount}/${hm.totalCount}`
              roleColor = '#f2f4f5'
            } else if (isCon) {
              fill = 'rgba(11, 13, 14, 0.9)'
              stroke = 'rgba(242, 244, 245, 0.14)'
              roleLabel = 'USED'
              roleColor = '#667177'
            } else if (isOut) {
              fill = isUnk ? 'rgba(212, 161, 74, 0.18)' : 'rgba(14, 77, 84, 0.42)'
              stroke = isUnk ? '#d4a14a' : '#6bb4bc'
              roleLabel = 'OUTGOING'
              roleColor = isUnk ? '#d4a14a' : '#6bb4bc'
            } else if (isUnk) {
              fill = 'rgba(212, 161, 74, 0.14)'
              stroke = '#d4a14a'
              roleLabel = 'UNKNOWN'
              roleColor = '#d4a14a'
            } else if (isFailStock) {
              fill = 'rgba(200, 30, 43, 0.2)'
              stroke = '#e63946'
              roleLabel = 'MISSING'
              roleColor = '#e63946'
            }

            return (
              <g
                key={cell.cell_id}
                role="button"
                tabIndex={0}
                aria-label={`Cell ${cell.label ?? cell.cell_id}, ${roleLabel}. Press Enter to toggle outgoing tear.`}
                aria-pressed={isOut}
                className="svg-cell-btn"
                onClick={() => onToggleCell(cell.cell_id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onToggleCell(cell.cell_id)
                  }
                }}
              >
                <polygon
                  points={toPointsAttr(cell.polygon)}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={isOut ? '0.6' : '0.32'}
                />

                {/* Pocket keep-out outline */}
                {cell.pocket_keep_out ? (
                  <polygon
                    points={toPointsAttr(cell.pocket_keep_out)}
                    fill="none"
                    stroke="rgba(242, 244, 245, 0.14)"
                    strokeWidth="0.18"
                    strokeDasharray="0.9 0.7"
                  />
                ) : null}

                {/* Cell ID badge */}
                <text
                  x={cb.minX + 1.3}
                  y={cb.minY + 2.1}
                  fontSize="1.85"
                  fontFamily="JetBrains Mono, monospace"
                  fontWeight="600"
                  fill={isCon ? '#5b666c' : '#f2f4f5'}
                >
                  {cell.label ?? cell.cell_id}
                </text>

                {/* Status / Heatmap text label (never color alone) */}
                <text
                  x={cb.maxX - 1.1}
                  y={cb.minY + 2.0}
                  fontSize="1.12"
                  fontFamily="JetBrains Mono, monospace"
                  textAnchor="end"
                  fill={roleColor}
                >
                  {roleLabel}
                </text>

                {showHeatmap && hm ? (
                  <text
                    x={cb.cx}
                    y={cb.cy + 0.9}
                    fontSize="2.2"
                    fontFamily="JetBrains Mono, monospace"
                    textAnchor="middle"
                    fill="#f2f4f5"
                    opacity="0.9"
                  >
                    {Math.round(hm.share * 100)}%
                  </text>
                ) : null}
              </g>
            )
          })}

          {/* Seam lines & exposed cut loss bands */}
          {(geometry.seam_polylines ?? []).map((seam) => {
            if (seam.points.length < 2) return null
            const p0 = seam.points[0]
            const p1 = seam.points[seam.points.length - 1]
            const isExposed = exposedSet.has(seam.seam_id)
            return (
              <g key={seam.seam_id} pointerEvents="none">
                {isExposed ? (
                  <line
                    x1={p0.x}
                    y1={p0.y}
                    x2={p1.x}
                    y2={p1.y}
                    stroke="#e63946"
                    strokeWidth="0.95"
                    strokeDasharray="1.6 0.8"
                  />
                ) : (
                  <line
                    x1={p0.x}
                    y1={p0.y}
                    x2={p1.x}
                    y2={p1.y}
                    stroke="rgba(242, 244, 245, 0.22)"
                    strokeWidth="0.2"
                    strokeDasharray="0.8 0.8"
                  />
                )}
              </g>
            )
          })}

          {/* Field Instance hairline bounding boxes */}
          {instances.map((inst) => {
            const state = getInstanceState(inst)
            const b = polygonBounds(inst.polygon)
            const isSelected = inst.instance_id === selectedInstanceId
            const strokeColor =
              state === 'PRESERVED'
                ? '#4a8b92'
                : state === 'UNKNOWN'
                  ? '#d4a14a'
                  : '#e63946'
            const fillColor =
              state === 'PRESERVED'
                ? 'rgba(74, 139, 146, 0.16)'
                : state === 'UNKNOWN'
                  ? 'rgba(212, 161, 74, 0.22)'
                  : 'rgba(230, 57, 70, 0.22)'

            return (
              <g
                key={inst.instance_id}
                role="button"
                tabIndex={0}
                aria-label={`${inst.type} ${inst.raw ?? 'unreadable'} on cell ${inst.cell_hint ?? ''}, ${state}`}
                className="svg-cell-btn"
                onClick={(e) => {
                  e.stopPropagation()
                  onSelectInstance(inst.instance_id)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    e.stopPropagation()
                    onSelectInstance(inst.instance_id)
                  }
                }}
              >
                <polygon
                  points={toPointsAttr(inst.polygon)}
                  fill={fillColor}
                  stroke={isSelected ? '#f2f4f5' : strokeColor}
                  strokeWidth={isSelected ? '0.52' : '0.28'}
                />
                <text
                  x={b.minX + 0.5}
                  y={b.maxY - 0.7}
                  fontSize="1.15"
                  fontFamily="JetBrains Mono, monospace"
                  fill="#f2f4f5"
                >
                  {`${inst.type.slice(0, 3)}: ${inst.raw ?? 'UNKNOWN'}`}
                </text>
              </g>
            )
          })}
        </g>

        {/* Outer strip outline */}
        <polygon
          points={toPointsAttr(geometry.oriented_outline)}
          fill="none"
          stroke="rgba(242, 244, 245, 0.42)"
          strokeWidth="0.35"
          pointerEvents="none"
        />
      </svg>
    </div>
  )
}
