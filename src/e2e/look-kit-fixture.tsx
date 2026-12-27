// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page look-kit.human.spec.ts drives: every shared part (src/components/ui/README.md) in the shapes the first
// screens use. ?skin=light, ?side=1 (a sidebar beside the page), ?empty=1 (nothing needs the person).
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft, ArrowRight, Calendar, Check, Clock, Cpu, ListFilter, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { Answer } from "@/components/ui/Answer";
import { Badge } from "@/components/ui/Badge";
import { BOX_FRAME, BoxBody, BoxHead } from "@/components/ui/BoxShell";
import { ActionLine, Button, IconButton, useButtonAction } from "@/components/ui/Button";
import { Card, CardSubhead } from "@/components/ui/Card";
import { Chip, Chips } from "@/components/ui/Chip";
import { EmptyState } from "@/components/ui/EmptyState";
import { Field, Select } from "@/components/ui/Field";
import { Notice, QuietLine } from "@/components/ui/Notice";
import { Columns, PageArea, PageHead, Tiles } from "@/components/ui/PageArea";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { Segmented } from "@/components/ui/Segmented";
import { Skeleton } from "@/components/ui/Skeleton";
import { MorePage } from "./look-more-fixture";
import "@/styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.skin = query.get("skin") ?? "dark";
const opened: string[] = [];
let settle: (error?: string) => void = () => undefined;
Object.assign(window, { opened, settle: (error?: string) => settle(error) });

const LONG = "Review sweep of every open thread in the shared workspace did not finish because the site was down";

function Page() {
  const [view, setView] = useState<"calm" | "detailed">("calm");
  const [open, setOpen] = useState(false);
  const backup = useButtonAction(() => new Promise<void>((resolve, reject) => { settle = (error) => (error ? reject(new Error(error)) : resolve()); }), { working: "Backing up", done: "Backed up" });
  const say = (what: string) => () => { opened.push(what); };
  // a label longer than every word the button says while it works
  const check = useButtonAction(() => new Promise<void>((resolve, reject) => { settle = (error) => (error ? reject(new Error(error)) : resolve()); }), { working: "Checking", done: "Done" });
  const needs = (
    <Card title="Needs you" count={2} loud>
      <CardSubhead>Decide</CardSubhead>
      <Rows>
        <Row lead={<Lead icon={Cpu} />} title="Send 14 follow-up emails" meta="Atlas, Outreach, 4 min ago" onOpen={say("emails")} actions={<><Button icon={Check} onClick={say("approve")}>Approve</Button><Button onClick={say("deny")}>Deny</Button></>} />
        <Row lead={<Lead icon={TriangleAlert} tone="warn" />} title={LONG} meta={LONG} onOpen={say("sweep")} />
      </Rows>
    </Card>
  );
  return (
    <main className={`${BOX_FRAME} h-full min-w-0 flex-1 bg-app`} aria-labelledby="look-title">
      <BoxHead>
        <PageArea head>
          <PageHead id="look-title" title="Good evening, Alex." before={<Button kind="quiet" icon={ArrowLeft}>Back</Button>}>
            <Segmented label="How much this shows" value={view} onPick={setView} options={[{ value: "calm", label: "Calm" }, { value: "detailed", label: "Detailed" }]} />
            <IconButton icon={X} name="Close" onClick={say("close")} />
          </PageHead>
        </PageArea>
      </BoxHead>
      <BoxBody>
        <PageArea>
          <Chips label="Status"><Chip dot="ok">Flux connected</Chip><Chip on count={3}>Approvals</Chip><Chip on={false}>Decisions</Chip><Chip on={false}>Connections</Chip><Chip dot="plain">22 apps connected</Chip></Chips>
          <Answer tone="warn" icon={Clock} title="A scheduled backup is overdue." text="Your newest work is not backed up yet." actions={<Button kind="primary" icon={RefreshCw} action={backup}>Back up</Button>}><ActionLine action={backup} /></Answer>
          <Notice tone="bad" title="Claude is signed out" text="38 bots cannot answer until you sign in." action={<Button>Sign in</Button>} />
          <Columns
            first={query.get("empty") ? null : needs}
            second={<Card title="Your day" aside={<IconButton icon={ArrowRight} name="Open Routines" />}>
              <Rows><Row lead={<Lead icon={Check} tone="ok" />} title="Desk refresh" meta={`${LONG}. ${LONG}.`} wrap trail="07:00" onOpen={say("desk")} /><Row lead={<Lead icon={Cpu} />} title="Other engines" meta="20 that no bot uses" expanded={open} onOpen={() => setOpen(!open)}>{open && <p className="lk-meta">Codex, Grok</p>}</Row></Rows>
              <QuietLine icon={Calendar}>Nothing else is scheduled today.</QuietLine>
            </Card>}
            third={<Card title="Your team" pad>Eight bots.</Card>}
          />
          <Rows tiles label="What was checked">{["Fuigo", "Claude", "Backups", "Memory"].map((name) => <Row key={name} lead={<Lead icon={Cpu} />} title={name} meta="38 bots" trail={<Badge tone="ok" icon={Check}>Ready</Badge>} />)}</Rows>
          <Tiles><Card title="Office" count={1}><Rows><Row title="Moss" meta="Bookkeeper" trail={<Badge tone="warn">Waiting for you</Badge>} /></Rows></Card><Card title="Studio" count={9}><Rows><Row title="Wren" meta="Writer" trail={<Badge tone="ok">Ready</Badge>} /></Rows></Card></Tiles>
          <Card title="Find" pad><div className="flex flex-wrap gap-2"><Field label="Search all chats" icon={Search} placeholder="Search all chats" className="max-w-72" /><Select label="Bot" icon={ListFilter}><option>All bots</option><option>Moss</option></Select><Button kind="danger">Delete</Button><Button disabled>Off</Button><Button action={check}>Check again now</Button><Button after={ArrowRight} action={check}>Check every disk</Button></div></Card>
          <Skeleton shape="answer" label="Loading the answer" /><Skeleton shape="tiles" label="Loading the checks" />
          <EmptyState icon={Calendar} title="No routines yet" text="Tell Sable what you want done every day." actions={<Button>Make a routine</Button>} />
        </PageArea>
      </BoxBody>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<div className="flex h-full">{query.get("side") && <aside className="w-[600px] shrink-0 bg-panel">Bots</aside>}{query.get("page") === "more" ? <MorePage german={query.get("lang") === "de"} opened={opened} hold={(next) => { settle = next; }} /> : <Page />}</div>);
