import { Component, ErrorInfo, ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled application error:', error, info.componentStack);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleReset = (): void => {
    window.location.assign(window.location.pathname);
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="w-full h-[100dvh] bg-dark text-white font-sans flex flex-col items-center justify-center gap-4 px-6 text-center">
          <div className="bg-red-900/20 border border-red-500/30 rounded-xl px-6 py-5 max-w-md">
            <h1 className="text-lg font-bold text-red-400 mb-2">
              მოხდა მოულოდნელი შეცდომა
            </h1>
            <p className="text-sm text-gray-300 mb-4">
              გვერდის ჩვენებისას დაფიქსირდა ხარვეზი. გთხოვთ განაახლოთ გვერდი.
            </p>
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={this.handleReload}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
              >
                გვერდის განახლება
              </button>
              <button
                type="button"
                onClick={this.handleReset}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-white/10 text-gray-200 border border-white/15 hover:bg-white/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
              >
                საწყისი ხედი
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
