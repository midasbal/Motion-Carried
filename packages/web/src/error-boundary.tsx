import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Catches a page that failed while drawing, so what the person sees is one sentence and a way
 * back, never an empty white page. Nothing a page was doing is hidden by this: the sentence says
 * the page stopped drawing, and that anything sent to the network before it is on the chain.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("A page stopped drawing:", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main data-state="crashed">
        <h1>This page stopped working</h1>
        <p role="alert" data-testid="page-crashed">
          Something on this page failed while it was being drawn. Nothing was signed or sent by the
          failure itself; anything already sent to the network before it is on the chain, and the
          treasury's page shows it. Reload the page to start again.
        </p>
        <p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </p>
      </main>
    );
  }
}
