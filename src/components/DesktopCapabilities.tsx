import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { cacheDesktopCapabilities, initialDesktopCapabilities, loadDesktopCapabilities } from "@/lib/desktop";

type DesktopState = {
  capabilities: DesktopCapabilities;
  ready: boolean;
  /** Asks the computer again. */
  reload?: () => void;
};

const DesktopContext = createContext<DesktopState>({
  capabilities: initialDesktopCapabilities(),
  ready: typeof window === "undefined" || !window.muragebox,
});

export function DesktopCapabilitiesProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DesktopState>(() => ({
    capabilities: initialDesktopCapabilities(),
    ready: !window.muragebox,
  }));
  const [windowChrome, setWindowChrome] = useState<DesktopCapabilities["windowChrome"]>();
  useEffect(() => window.muragebox?.onWindowChromeChanged?.(setWindowChrome), []);

  useEffect(() => {
    let alive = true;
    let eventRevision = 0;
    const unsubscribe = window.muragebox?.onCapabilitiesChanged?.((capabilities) => {
      eventRevision += 1;
      if (alive) setState({ capabilities: cacheDesktopCapabilities(capabilities), ready: true });
    });
    const initialRevision = eventRevision;
    void loadDesktopCapabilities().then((capabilities) => {
      if (alive && eventRevision === initialRevision) {
        setState({ capabilities, ready: true });
      }
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  const value = useMemo(() => ({
    ...state,
    capabilities: windowChrome ? { ...state.capabilities, windowChrome } : state.capabilities,
    reload: () => void loadDesktopCapabilities().then(capabilities => setState({ capabilities, ready: true })),
  }), [state, windowChrome]);
  return <DesktopContext.Provider value={value}>{children}</DesktopContext.Provider>;
}

export function useDesktopCapabilities(): DesktopState {
  return useContext(DesktopContext);
}
