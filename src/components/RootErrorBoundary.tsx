import { ErrorCard } from "./ui/ErrorCard";
import { Button } from "./ui/Button";
import { t } from "@/lib/i18n";
import { CircleAlert } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * The one boundary above the whole tree.
 *
 * React 19 unmounts the entire root when a render throws and nothing catches
 * it. `#root` empties, `body` paints `--color-app` over the window, and the
 * app is a black rectangle with no message, no console for a packaged user to
 * open, and nothing to report but "it broke". The app had exactly one
 * boundary before this — `MessageBoundary`, around individual messages — so
 * every throw outside a transcript ended that way.
 *
 * This does not make the error recoverable. It makes it VISIBLE: the thrown
 * message, where it came from, and a way back. A crash that says what it was
 * is a bug report; a black window is a mystery.
 */
export class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; stack: string }> {
  state: { error: Error | null; stack: string } = { error: null, stack: "" };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep the component stack — it names the subtree, which the error's own
    // stack usually does not once the bundle is minified.
    this.setState({ error, stack: info.componentStack ?? "" });
    console.error("Murage failed to render", error, info.componentStack);
  }

  render() {
    const { error, stack } = this.state;
    if (!error) return this.props.children;
    // Keep recovery usable even if loading the active language failed.
    const words = (key: Parameters<typeof t>[0], fallback: string) => {
      try { return t(key) || fallback; } catch { return fallback; }
    };
    return <div role="alert" className="flex h-full overflow-y-auto bg-app p-4">
      <div className="m-auto w-full max-w-[560px]">
        <ErrorCard standalone tone="bad" icon={CircleAlert}
          title={words("ux.face-g6c.err.window.title", "This window stopped working")}
          text={words("ux.face-g6c.err.window.text", "Your saved chats and settings stay. Unfinished edits may be lost.")}
          details={[String(error?.stack || error?.message || error), stack].filter(Boolean).join("\n")}
          detailsLabel={words("providerError.details", "Technical details")}
          action={<Button kind="primary" onClick={() => window.location.reload()}>{words("ux.face-g6c.err.reload", "Reload")}</Button>} />
      </div>
    </div>;
  }
}
