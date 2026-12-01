/**
 * Lazy view registration for heavy app views.
 *
 * The lazy chunk declarations live in `src/App.tsx` (composition root) and are
 * injected into `ContentArea` through the `lazyViews` prop on `AppLayout`.
 * Each view is wrapped once here with a named `<Suspense>` fallback and a
 * `LazyViewErrorBoundary` that offers a "retry" action, so a failed chunk
 * load (e.g. a bad update over the wire) recovers without a full app reload.
 */
import {
  Component,
  Suspense,
  type ComponentType,
  type ReactNode,
} from "react"
import i18n from "@/i18n"

export interface LazyViewRegistry {
  chat: ComponentType
  settings: ComponentType
  graph: ComponentType
}

/** Named fallback shown while a lazy view's chunk is downloading. */
export function LazyViewFallback({ label }: { label: string }) {
  return (
    <div
      className="flex h-full items-center justify-center bg-background text-sm text-muted-foreground"
      data-testid={`lazy-view-fallback-${label.toLowerCase()}`}
    >
      <span className="flex items-center gap-2">
        <span
          className="h-4 w-4 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-primary"
          aria-hidden="true"
        />
        {i18n.t("common.loading", "Loading")} {label}…
      </span>
    </div>
  )
}

interface LazyViewErrorBoundaryProps {
  label: string
  children: ReactNode
}

interface LazyViewErrorBoundaryState {
  hasError: boolean
  error: Error | null
  /** Bumped on every retry so the lazy subtree remounts from scratch. */
  remountKey: number
}

/**
 * Error boundary for a single lazy view chunk. Catches render errors thrown
 * by the lazily-loaded component and offers a "retry" that remounts the view
 * (forcing the lazy module to be re-evaluated) instead of blanking the work
 * area.
 */
export class LazyViewErrorBoundary extends Component<
  LazyViewErrorBoundaryProps,
  LazyViewErrorBoundaryState
> {
  constructor(props: LazyViewErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, error: null, remountKey: 0 }
  }

  static getDerivedStateFromError(error: Error): Partial<LazyViewErrorBoundaryState> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(
      `[lazy-view:${this.props.label}] render error:`,
      error,
      info.componentStack,
    )
  }

  handleRetry = () => {
    // Reset the error and bump the remount key so the lazy subtree is a
    // fresh mount on the next render, re-triggering the chunk import.
    this.setState((prev) => ({
      hasError: false,
      error: null,
      remountKey: prev.remountKey + 1,
    }))
  }

  render() {
    const { label } = this.props
    if (this.state.hasError) {
      return (
        <div
          className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground"
          data-testid={`lazy-view-error-${label.toLowerCase()}`}
        >
          <p className="text-destructive font-medium">{i18n.t("errors.generic")}</p>
          <p className="max-w-md text-center text-xs">{this.state.error?.message}</p>
          <button
            type="button"
            className="rounded border px-3 py-1 text-xs hover:bg-muted"
            onClick={this.handleRetry}
          >
            {i18n.t("common.retry")}
          </button>
        </div>
      )
    }
    return (
      <div key={this.state.remountKey} className="h-full min-h-0">
        {this.props.children}
      </div>
    )
  }
}

/**
 * Build the per-view
 * `<ErrorBoundary label><Suspense fallback={<LazyViewFallback/>}>Lazy</Suspense></ErrorBoundary>`
 * tree that `ContentArea` renders for each lazily-loaded view.
 */
export function lazyViewNode(
  View: ComponentType,
  label: string,
): ReactNode {
  return (
    <LazyViewErrorBoundary label={label}>
      <Suspense fallback={<LazyViewFallback label={label} />}>
        <View />
      </Suspense>
    </LazyViewErrorBoundary>
  )
}
