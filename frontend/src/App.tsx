import { useCallback, useEffect, useState } from 'react'
import { LandingPage } from './components/landing/LandingPage'
import { ReviewWorkspace } from './components/workspace/ReviewWorkspace'
import type { AppView, FixtureKey } from './types/contract'

function parseInitialState(): { view: AppView; fixture: FixtureKey } {
  const params = new URLSearchParams(window.location.search)
  const rawView = params.get('view')
  const rawDesign = params.get('design')
  const view: AppView = rawView === 'workspace' ? 'workspace' : 'landing'
  const validFixtures: FixtureKey[] = ['cg', 'cgj', 'beg', 'cg-photo-triage']
  const fixture: FixtureKey = validFixtures.includes(rawDesign as FixtureKey)
    ? (rawDesign as FixtureKey)
    : 'cg'
  return { view, fixture }
}

function syncUrl(view: AppView, fixture: FixtureKey) {
  const url = new URL(window.location.href)
  url.searchParams.set('view', view)
  if (view === 'workspace') url.searchParams.set('design', fixture)
  else url.searchParams.delete('design')
  window.history.pushState({}, '', url)
}

export function App() {
  const [view, setView] = useState<AppView>(() => parseInitialState().view)
  const [fixture, setFixture] = useState<FixtureKey>(() => parseInitialState().fixture)

  useEffect(() => {
    const onPopState = () => {
      const next = parseInitialState()
      setView(next.view)
      setFixture(next.fixture)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const openWorkspace = useCallback(
    (nextFixture?: FixtureKey) => {
      const target = nextFixture ?? fixture
      setFixture(target)
      setView('workspace')
      syncUrl('workspace', target)
      window.scrollTo({ top: 0 })
    },
    [fixture],
  )

  const backToLanding = useCallback(() => {
    setView('landing')
    syncUrl('landing', fixture)
    window.scrollTo({ top: 0 })
  }, [fixture])

  const handleFixtureChange = useCallback((next: FixtureKey) => {
    setFixture(next)
    syncUrl('workspace', next)
  }, [])

  if (view === 'workspace') {
    return (
      <ReviewWorkspace
        initialFixture={fixture}
        onBackLanding={backToLanding}
        onFixtureChange={handleFixtureChange}
      />
    )
  }

  return <LandingPage onOpenWorkspace={openWorkspace} />
}

export default App
