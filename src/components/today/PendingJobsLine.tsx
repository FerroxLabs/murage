// FIRSTRUN-1019 D2: "Setting up 2 more: X, Y", with a Stop on each. Mounted in Today's first-run branch and in the
// normal Calm and Detailed views alike (it is also where the queue runs from while Today is on screen).

import { FIRST_RUN_COPY, settingUpMoreLine } from "@/lib/first-run-copy";
import { jobTitle } from "@/lib/first-run-pending";
import { Button } from "@/components/ui/Button";
import { Row, Rows } from "@/components/ui/Row";
import "@/components/ui/look.css";
import { usePendingJobs } from "./use-pending-jobs";

export function PendingJobsLine() {
  const { ids, failed, stop, retry } = usePendingJobs();
  if (ids.length === 0) return null;
  const copy = FIRST_RUN_COPY.chat.jobs;
  const running = ids.filter((id) => !failed.has(id));
  return (
    <div data-today="pending-jobs" className="lk-card">
      {running.length > 0 && <p role="status" className="px-4 pt-3">{settingUpMoreLine(running.map(jobTitle))}</p>}
      <Rows>
        {ids.map((id) => (
          <Row key={id} wrap title={jobTitle(id)} meta={failed.has(id) ? copy.failed : undefined}
            actions={<>
              {failed.has(id) && <Button onClick={() => retry(id)}>{copy.tryAgain}</Button>}
              <Button kind="quiet" aria-label={`${copy.stop} ${jobTitle(id)}`} onClick={() => void stop(id)}>{copy.stop}</Button>
            </>} />
        ))}
      </Rows>
    </div>
  );
}
