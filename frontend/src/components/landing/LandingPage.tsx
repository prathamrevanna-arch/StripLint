import Lenis from 'lenis'
import { useEffect } from 'react'
import { usePrefersReducedMotion } from '../../lib/useReducedMotion'
import type { FixtureKey } from '../../types/contract'
import { ClinicalAuditTable } from './ClinicalAuditTable'
import { FloatingPillNav } from './FloatingPillNav'
import { HeroSection } from './HeroSection'
import { KeyPillarsDiamond } from './KeyPillarsDiamond'
import { LifecycleStepper } from './LifecycleStepper'
import { StripApertureSection } from './StripApertureSection'

interface LandingPageProps {
  onOpenWorkspace: (fixture?: FixtureKey) => void
}

export function LandingPage({ onOpenWorkspace }: LandingPageProps) {
  const reducedMotion = usePrefersReducedMotion()

  useEffect(() => {
    if (reducedMotion) return
    const lenis = new Lenis({
      duration: 1.05,
      smoothWheel: true,
    })

    let rafId = 0
    const raf = (time: number) => {
      lenis.raf(time)
      rafId = requestAnimationFrame(raf)
    }
    rafId = requestAnimationFrame(raf)

    return () => {
      cancelAnimationFrame(rafId)
      lenis.destroy()
    }
  }, [reducedMotion])

  return (
    <div className="min-h-screen bg-obsidian text-ceramic">
      <FloatingPillNav onOpenWorkspace={onOpenWorkspace} />
      <main id="main-content">
        <HeroSection onOpenWorkspace={onOpenWorkspace} />
        <StripApertureSection />
        <KeyPillarsDiamond onOpenWorkspace={onOpenWorkspace} />
        <LifecycleStepper />
        <ClinicalAuditTable onOpenWorkspace={onOpenWorkspace} />
      </main>
    </div>
  )
}
