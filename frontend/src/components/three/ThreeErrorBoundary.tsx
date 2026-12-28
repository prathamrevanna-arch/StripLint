import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  fallbackTitle?: string
}

interface State {
  hasError: boolean
}

export class ThreeErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is contained to the 3D viewport so the 2D audit workflow remains functional.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full w-full flex-col items-center justify-center rounded-2xl border border-hairline bg-surface/80 p-6 text-center">
          <p className="font-mono text-xs tracking-wider text-amber uppercase">3D Viewport Unavailable</p>
          <p className="mt-2 max-w-xs text-sm text-muted">
            {this.props.fallbackTitle ??
              'WebGL could not initialize in this browser context. Use the 2D SVG overlay for exact inspection.'}
          </p>
        </div>
      )
    }
    return this.props.children
  }
}
