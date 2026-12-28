import { Environment, Lightformer, useGLTF } from '@react-three/drei'
import { Canvas, useFrame } from '@react-three/fiber'
import { Suspense, useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import * as THREE from 'three'
import { usePrefersReducedMotion } from '../../lib/useReducedMotion'
import { ThreeErrorBoundary } from './ThreeErrorBoundary'

const DRACO_PATH = '/draco/'
const STRIP_MODEL_URL = '/models/blister_strip.glb'
const DEFAULT_CELL_IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']

export type BlisterSceneMode = 'aperture' | 'pillars' | 'workspace'

interface CellMeshGroup {
  cellId: string
  index: number
  basePos: THREE.Vector3
  pocket: THREE.Mesh | null
  foil: THREE.Mesh | null
  capsule: THREE.Mesh | null
  foilMat: THREE.MeshStandardMaterial | null
  pocketMat: THREE.MeshStandardMaterial | null
}

const COLOR_FOIL_BASE = new THREE.Color('#c2ccd2')
const COLOR_FOIL_TEAL = new THREE.Color('#4a8b92')
const COLOR_FOIL_CRIMSON = new THREE.Color('#c81e2b')
const COLOR_FOIL_CONSUMED = new THREE.Color('#272c30')
const COLOR_FOIL_UNKNOWN = new THREE.Color('#d4a14a')

interface StripRigProps {
  mode: BlisterSceneMode
  reducedMotion: boolean
  cellIds: string[]
  scrollProgressRef?: MutableRefObject<number>
  activePillar?: number
  outgoingCells?: string[]
  consumedCells?: string[]
  packetCells?: string[]
  failedStockCells?: string[]
  unknownCells?: string[]
  onToggleCell?: (cellId: string) => void
}

function StripRig({
  mode,
  reducedMotion,
  cellIds,
  scrollProgressRef,
  activePillar = 0,
  outgoingCells = [],
  consumedCells = [],
  packetCells = [],
  failedStockCells = [],
  unknownCells = [],
  onToggleCell,
}: StripRigProps) {
  const { scene } = useGLTF(STRIP_MODEL_URL, DRACO_PATH)
  const rootRef = useRef<THREE.Group>(null)

  const { clonedScene, cells } = useMemo(() => {
    const clone = scene.clone(true)
    const meshMap = new Map<string, THREE.Mesh>()
    clone.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        meshMap.set(child.name, child as THREE.Mesh)
      }
    })

    const groups: CellMeshGroup[] = []
    for (let i = 1; i <= 10; i++) {
      const tag = String(i).padStart(2, '0')
      const pocket = meshMap.get(`Blister_Pocket_${tag}`) ?? null
      const foil = meshMap.get(`Foil_Back_${tag}`) ?? null
      const capsule = meshMap.get(`Capsule_Inside_${tag}`) ?? null

      let foilMat: THREE.MeshStandardMaterial | null = null
      if (foil && foil.material instanceof THREE.MeshStandardMaterial) {
        foilMat = foil.material.clone()
        foil.material = foilMat
      }

      let pocketMat: THREE.MeshStandardMaterial | null = null
      if (pocket && pocket.material instanceof THREE.MeshStandardMaterial) {
        pocketMat = pocket.material.clone()
        pocketMat.transparent = true
        pocketMat.opacity = 0.36
        pocketMat.depthWrite = false
        pocket.material = pocketMat
      }

      const refObj = foil ?? pocket ?? capsule
      const basePos = refObj ? refObj.position.clone() : new THREE.Vector3()
      const cid = cellIds[i - 1] ?? DEFAULT_CELL_IDS[i - 1]

      for (const m of [pocket, foil, capsule]) {
        if (m) m.userData.cellId = cid
      }

      groups.push({
        cellId: cid,
        index: i - 1,
        basePos,
        pocket,
        foil,
        capsule,
        foilMat,
        pocketMat,
      })
    }

    return { clonedScene: clone, cells: groups }
  }, [scene, cellIds])

  useEffect(() => {
    return () => {
      cells.forEach((cell) => {
        cell.foilMat?.dispose()
        cell.pocketMat?.dispose()
      })
    }
  }, [cells])

  const outSet = useMemo(() => new Set(outgoingCells), [outgoingCells])
  const conSet = useMemo(() => new Set(consumedCells), [consumedCells])
  const pktSet = useMemo(() => new Set(packetCells), [packetCells])
  const failSet = useMemo(() => new Set(failedStockCells), [failedStockCells])
  const unkSet = useMemo(() => new Set(unknownCells), [unknownCells])

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05)
    const lerpAlpha = 1 - Math.exp(-dt * 6)
    const t = state.clock.elapsedTime
    const root = rootRef.current

    if (root) {
      if (mode === 'aperture') {
        const p = scrollProgressRef?.current ?? 0.5
        const targetRx = THREE.MathUtils.lerp(-0.9, -0.52, p)
        const targetRy = THREE.MathUtils.lerp(-0.42, 0.25, p)
        const targetRz = THREE.MathUtils.lerp(-0.18, 0.08, p)
        root.rotation.x = THREE.MathUtils.lerp(root.rotation.x, targetRx, lerpAlpha)
        root.rotation.y = THREE.MathUtils.lerp(root.rotation.y, targetRy, lerpAlpha)
        root.rotation.z = THREE.MathUtils.lerp(root.rotation.z, targetRz, lerpAlpha)
      } else if (mode === 'pillars') {
        const targetRx = -0.68 + (reducedMotion ? 0 : Math.sin(t * 0.45) * 0.06)
        const targetRy = (activePillar - 1.5) * 0.14 + (reducedMotion ? 0 : Math.cos(t * 0.35) * 0.09)
        root.rotation.x = THREE.MathUtils.lerp(root.rotation.x, targetRx, lerpAlpha)
        root.rotation.y = THREE.MathUtils.lerp(root.rotation.y, targetRy, lerpAlpha)
        root.rotation.z = THREE.MathUtils.lerp(root.rotation.z, 0.08, lerpAlpha)
      } else {
        root.rotation.x = THREE.MathUtils.lerp(root.rotation.x, -0.62, lerpAlpha)
        root.rotation.y = THREE.MathUtils.lerp(root.rotation.y, reducedMotion ? 0 : Math.sin(t * 0.25) * 0.05, lerpAlpha)
        root.rotation.z = THREE.MathUtils.lerp(root.rotation.z, 0, lerpAlpha)
      }
    }

    for (const cell of cells) {
      const cid = cell.cellId
      let dx = 0
      let dy = 0
      let dz = 0
      let rx = 0
      let foilColor = COLOR_FOIL_BASE
      let pocketOpacity = 0.36
      let capsuleVisible = true

      if (mode === 'aperture') {
        const p = scrollProgressRef?.current ?? 0.5
        const spread = (1 - Math.abs(p - 0.5) * 1.4) * 0.08
        dx = cell.basePos.x * spread
        dy = cell.basePos.y * spread
        if (cid === 'C' || cid === 'G') foilColor = COLOR_FOIL_TEAL
      } else if (mode === 'pillars') {
        if (activePillar === 0) {
          // CH tear disconnects stock into ABFG and DEIJ
          if (cid === 'C' || cid === 'H') {
            dz = 0.65
            rx = -0.14
            foilColor = COLOR_FOIL_TEAL
          } else if (['D', 'E', 'I', 'J'].includes(cid)) {
            dx = 0.32
            dz = -0.18
            foilColor = COLOR_FOIL_CRIMSON
          } else {
            dx = -0.22
            foilColor = COLOR_FOIL_TEAL
          }
        } else if (activePillar === 1) {
          // Three-state separation fanning
          const col = cell.index % 5
          dx = (col - 2) * 0.14
          dz = col % 2 === 0 ? 0.25 : -0.12
          if (cid === 'C' || cid === 'G') foilColor = COLOR_FOIL_TEAL
          else if (cid === 'H') foilColor = COLOR_FOIL_UNKNOWN
          else foilColor = COLOR_FOIL_BASE
        } else if (activePillar === 2) {
          // BEG relocated 3-packet optimal layout
          if (['B', 'E', 'G'].includes(cid)) {
            dz = 0.42
            foilColor = COLOR_FOIL_TEAL
          } else {
            dz = -0.05
            foilColor = COLOR_FOIL_BASE
          }
        } else {
          // Sequential replay wave (ABC -> FG -> DEIJ -> H)
          const stepGroup = ['A', 'B', 'C'].includes(cid)
            ? 0.5
            : ['F', 'G'].includes(cid)
              ? 0.22
              : cid === 'H'
                ? -0.35
                : -0.08
          dz = stepGroup
          dy = ['A', 'B', 'C'].includes(cid) ? 0.18 : 0
          foilColor = ['A', 'B', 'C', 'F', 'G'].includes(cid) ? COLOR_FOIL_TEAL : COLOR_FOIL_CRIMSON
        }
      } else {
        const isOut = outSet.has(cid)
        const isCon = conSet.has(cid)
        const isPkt = pktSet.has(cid)
        const isFail = failSet.has(cid)
        const isUnk = unkSet.has(cid)

        if (isCon) {
          dz = -0.32
          foilColor = COLOR_FOIL_CONSUMED
          pocketOpacity = 0.14
          capsuleVisible = false
        } else if (isOut) {
          dz = 0.58
          rx = -0.12
          foilColor = isUnk ? COLOR_FOIL_UNKNOWN : isPkt ? COLOR_FOIL_TEAL : COLOR_FOIL_CRIMSON
        } else if (isUnk) {
          foilColor = COLOR_FOIL_UNKNOWN
        } else if (isFail) {
          foilColor = COLOR_FOIL_CRIMSON
        } else if (isPkt) {
          foilColor = COLOR_FOIL_TEAL
        }
      }

      const tx = cell.basePos.x + dx
      const ty = cell.basePos.y + dy
      const tz = cell.basePos.z + dz

      for (const m of [cell.pocket, cell.foil, cell.capsule]) {
        if (!m) continue
        m.position.x = THREE.MathUtils.lerp(m.position.x, tx, lerpAlpha)
        m.position.y = THREE.MathUtils.lerp(m.position.y, ty, lerpAlpha)
        m.position.z = THREE.MathUtils.lerp(m.position.z, tz, lerpAlpha)
        m.rotation.x = THREE.MathUtils.lerp(m.rotation.x, rx, lerpAlpha)
      }
      if (cell.capsule) cell.capsule.visible = capsuleVisible
      if (cell.foilMat) cell.foilMat.color.lerp(foilColor, lerpAlpha)
      if (cell.pocketMat) cell.pocketMat.opacity = THREE.MathUtils.lerp(cell.pocketMat.opacity, pocketOpacity, lerpAlpha)
    }
  })

  return (
    <group
      ref={rootRef}
      scale={mode === 'pillars' ? 0.78 : mode === 'aperture' ? 0.92 : 1.0}
      onClick={(event) => {
        if (mode !== 'workspace' || !onToggleCell) return
        event.stopPropagation()
        const cid = event.object.userData?.cellId as string | undefined
        if (cid) onToggleCell(cid)
      }}
    >
      <primitive object={clonedScene} />
    </group>
  )
}

interface BlisterStripSceneProps {
  mode: BlisterSceneMode
  className?: string
  cellIds?: string[]
  scrollProgressRef?: MutableRefObject<number>
  activePillar?: number
  outgoingCells?: string[]
  consumedCells?: string[]
  packetCells?: string[]
  failedStockCells?: string[]
  unknownCells?: string[]
  onToggleCell?: (cellId: string) => void
}

export function BlisterStripScene({
  mode,
  className = '',
  cellIds = DEFAULT_CELL_IDS,
  scrollProgressRef,
  activePillar = 0,
  outgoingCells = [],
  consumedCells = [],
  packetCells = [],
  failedStockCells = [],
  unknownCells = [],
  onToggleCell,
}: BlisterStripSceneProps) {
  const reducedMotion = usePrefersReducedMotion()
  const camPos: [number, number, number] =
    mode === 'pillars' ? [0, 0.2, 6.2] : mode === 'aperture' ? [0, 0.2, 5.8] : [0, 0.4, 5.5]

  return (
    <ThreeErrorBoundary fallbackTitle="3D blister strip view requires WebGL. Switch to the 2D SVG overlay for interactive cell inspection.">
      <div className={`h-full w-full ${className}`}>
        <Canvas
          dpr={[1, 2]}
          camera={{ position: camPos, fov: 36 }}
          gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
        >
          <ambientLight intensity={0.42} />
          <directionalLight position={[4, 6, 5]} intensity={2.0} color="#ffffff" />
          <directionalLight position={[-5, -2, 3]} intensity={0.85} color="#6bb4bc" />
          <Environment resolution={256} frames={1}>
            <Lightformer
              form="rect"
              intensity={2.8}
              position={[4, 5, 4]}
              scale={[8, 4, 1]}
              color="#f2f4f5"
            />
            <Lightformer
              form="rect"
              intensity={1.6}
              position={[-5, 2, 2]}
              scale={[5, 4, 1]}
              color="#4a8b92"
            />
          </Environment>
          <Suspense fallback={null}>
            <StripRig
              mode={mode}
              reducedMotion={reducedMotion}
              cellIds={cellIds}
              scrollProgressRef={scrollProgressRef}
              activePillar={activePillar}
              outgoingCells={outgoingCells}
              consumedCells={consumedCells}
              packetCells={packetCells}
              failedStockCells={failedStockCells}
              unknownCells={unknownCells}
              onToggleCell={onToggleCell}
            />
          </Suspense>
        </Canvas>
      </div>
    </ThreeErrorBoundary>
  )
}

useGLTF.preload(STRIP_MODEL_URL, DRACO_PATH)
