import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  readonly children: ReactNode;
}

interface ErrorBoundaryState {
  readonly errorMessage: string | null;
}

/** Top-level React ErrorBoundary preventing unhandled UI/WebGL exceptions from blanking the app (P2-14). */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { errorMessage: error instanceof Error ? error.message : String(error) };
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Error is surfaced cleanly in the fallback card with a reset action.
  }

  private handleReload = (): void => {
    this.setState({ errorMessage: null });
    if (typeof window !== 'undefined') window.location.reload();
  };

  override render(): ReactNode {
    if (this.state.errorMessage === null) return this.props.children;
    const isDe = typeof document !== 'undefined' && document.documentElement.lang === 'de';
    return (
      <div className="hs-webgl-fallback" role="alert">
        <h2>{isDe ? 'Unerwarteter Darstellungsfehler' : 'Unexpected Display Error'}</h2>
        <p>{this.state.errorMessage}</p>
        <button type="button" className="hs-btn" onClick={this.handleReload}>
          {isDe ? 'Simulator neu laden' : 'Reload Simulator'}
        </button>
      </div>
    );
  }
}
