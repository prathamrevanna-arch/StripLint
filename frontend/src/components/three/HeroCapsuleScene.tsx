import { Environment, Lightformer, useGLTF } from '@react-three/drei'
import { Canvas, useFrame } from '@react-three/fiber'
import { Suspense, useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import * as THREE from 'three'
import { usePrefersReducedMotion } from '../../lib/useReducedMotion'
import { ThreeErrorBoundary } from './ThreeErrorBoundary'

const DRACO_PATH = '/draco/'
const HERO_MODEL_URL = '/models/hero_capsule.glb'

interface CapsuleRigProps {
  pointerRef: MutableRefObject<{ x: number; y: number }>
  reducedMotion: boolean
}

function CapsuleRig({ pointerRef, reducedMotion }: CapsuleRigProps) {
  const { scene } = useGLTF(HERO_MODEL_URL, DRACO_PATH)
  const groupRef = useRef<THREE.Group>(null)

  const clonedScene = useMemo(() => {
    const clone = scene.clone(true)
    clone.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh
        mesh.castShadow = false
        mesh.receiveShadow = false
        const mat = mesh.material
        if (mat instanceof THREE.MeshStandardMaterial) {
          const clonedMat = mat.clone()
          if (mesh.name === 'Capsule_Crimson_Cap') {
            clonedMat.color = new THREE.Color('#c81e2b')
            clonedMat.roughness = 0.1
            clonedMat.metalness = 0.04
          } else if (mesh.name === 'Capsule_White_Body') {
            clonedMat.color = new THREE.Color('#f2f4f5')
            clonedMat.roughness = 0.12
            clonedMat.metalness = 0.02
          }
          clonedMat.needsUpdate = true
          mesh.material = clonedMat
        }
      }
    })
    return clone
  }, [scene])

  useEffect(() => {
    return () => {
      clonedScene.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const mat = (child as THREE.Mesh).material
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
          else mat?.dispose()
        }
      })
    }
  }, [clonedScene])

  useFrame((state, delta) => {
    const grp = groupRef.current
    if (!grp) return
    const dt = Math.min(delta, 0.05)
    const t = state.clock.elapsedTime
    const px = reducedMotion ? 0 : pointerRef.current.x
    const py = reducedMotion ? 0 : pointerRef.current.y

    const targetRotX = 0.18 + py * 0.28
    const targetRotY = -0.35 + px * 0.42 + (reducedMotion ? 0 : t * 0.18)
    const targetY = reducedMotion ? 0 : Math.sin(t * 0.9) * 0.09

    grp.rotation.x = THREE.MathUtils.lerp(grp.rotation.x, targetRotX, 1 - Math.exp(-dt * 5))
    grp.rotation.y = THREE.MathUtils.lerp(grp.rotation.y, targetRotY, 1 - Math.exp(-dt * 5))
    grp.position.y = THREE.MathUtils.lerp(grp.position.y, targetY, 1 - Math.exp(-dt * 4))
  })

  return (
    <group ref={groupRef} scale={1.18}>
      <primitive object={clonedScene} />
    </group>
  )
}

interface HeroCapsuleSceneProps {
  className?: string
  pointerRef: MutableRefObject<{ x: number; y: number }>
}

export function HeroCapsuleScene({ className = '', pointerRef }: HeroCapsuleSceneProps) {
  const reducedMotion = usePrefersReducedMotion()

  return (
    <ThreeErrorBoundary fallbackTitle="Hero capsule preview requires WebGL. Open the workspace to inspect the 2D strip overlay.">
      <div className={`h-full w-full ${className}`} aria-hidden="true">
        <Canvas
          dpr={[1, 2]}
          camera={{ position: [0, 0.1, 4.1], fov: 34 }}
          gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
        >
          <ambientLight intensity={0.28} />
          <directionalLight position={[4, 5, 4]} intensity={2.2} color="#ffffff" />
          <directionalLight position={[-4, -2, -2]} intensity={0.95} color="#4a8b92" />
          <spotLight position={[0, 4, 2]} intensity={1.4} angle={0.6} penumbra={0.8} color="#f2f4f5" />
          <Environment resolution={256} frames={1}>
            <Lightformer
              form="rect"
              intensity={3.5}
              position={[4, 4, 3]}
              rotation={[0, -Math.PI / 4, 0]}
              scale={[3, 8, 1]}
              color="#ffffff"
            />
            <Lightformer
              form="rect"
              intensity={2.0}
              position={[-4, 1, 2]}
              rotation={[0, Math.PI / 3, 0]}
              scale={[2.5, 6, 1]}
              color="#6bb4bc"
            />
            <Lightformer
              form="ring"
              intensity={1.6}
              position={[0, -4, 2]}
              rotation={[Math.PI / 2, 0, 0]}
              scale={6}
              color="#c81e2b"
            />
          </Environment>
          <Suspense fallback={null}>
            <CapsuleRig pointerRef={pointerRef} reducedMotion={reducedMotion} />
          </Suspense>
        </Canvas>
      </div>
    </ThreeErrorBoundary>
  )
}

useGLTF.preload(HERO_MODEL_URL, DRACO_PATH)
