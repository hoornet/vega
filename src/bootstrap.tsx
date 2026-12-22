// Everything the app is, loaded by `main.tsx` once storage has been brought
// up to date (`src/lib/cacheVersion.ts`). The stores read storage as they are
// created, so nothing here may be imported by `main.tsx` statically.
import { StrictMode, Component, type ReactNode } from "react";
import { debug } from "./lib/debug";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
// The reading face for articles, with its italic. Weight axis only: the
// optical-size axis would double the files for a face shown at one size range.
import "@fontsource-variable/literata/wght.css";
import "@fontsource-variable/literata/wght-italic.css";
import { useUserStore } from "./stores/user";

// Error boundary to catch React error #31 and show details instead of blank screen
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    debug.error("[Vega] React error boundary caught:", error, info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 20, color: "#ff6b6b", fontFamily: "monospace", fontSize: 13 }}>
          <h2>Vega crashed</h2>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
            {this.state.error.message}
          </pre>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", color: "#aaa", marginTop: 10 }}>
            {this.state.error.stack}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

// Start disk diagnostics immediately — before any async work — so data reaches
// ~/vega-diag.log even if the app crashes in the first few seconds. No-ops
// unless the user switched the log on; also clears up after the builds that
// wrote it unconditionally.
import("./lib/feedDiagnostics").then(({ startDiagFileFlusher, cleanupLegacyDiagLog, cleanupLegacyDiagMirror }) => {
  startDiagFileFlusher();
  cleanupLegacyDiagMirror();
  cleanupLegacyDiagLog();
});

// Restore session — pubkey (read-only) or nsec via OS keychain
useUserStore.getState().restoreSession();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
