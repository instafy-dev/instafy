import { Component, Suspense, type ReactNode } from "react";

/** Keep a lazy child’s loading and failure states local. Change its key for a new attempt. */
export class LazyBoundary extends Component<{
  children: ReactNode;
  loading?: ReactNode;
  error: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return this.props.error;
    return <Suspense fallback={this.props.loading ?? null}>{this.props.children}</Suspense>;
  }
}
