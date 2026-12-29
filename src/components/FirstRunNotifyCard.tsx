import { useEffect, useRef, useState } from "react";

import { FIRST_RUN_COPY } from "@/lib/first-run-copy";
import { FIRST_RUN_CHIP, FIRST_RUN_FOCUS, FirstRunBubble, FirstRunFailure, FirstRunLine, settleSetupCard } from "./FirstRunChrome";

const copy = FIRST_RUN_COPY.notify;

export function FirstRunNotifyCard({ settled }: { settled: boolean }) {
  const [failure, setFailure] = useState("");
  const settling = useRef(false);

  const settle = async () => {
    if (settling.current) return;
    settling.current = true;
    try {
      await settleSetupCard("flux:notify");
      setFailure("");
    } catch {
      setFailure(copy.failure);
    } finally {
      settling.current = false;
    }
  };

  // Keep the existing setup record, including for a desktop that upgraded mid-flow.
  useEffect(() => {
    if (!settled) void settle();
  }, [settled]);

  return (
    <FirstRunBubble>
      {!settled && failure ? (
        <>
          <FirstRunFailure message={failure} />
          <button type="button" className={`mt-2 ${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`} onClick={() => void settle()}>{copy.retry}</button>
        </>
      ) : <FirstRunLine quiet>{copy.settled}</FirstRunLine>}
    </FirstRunBubble>
  );
}
