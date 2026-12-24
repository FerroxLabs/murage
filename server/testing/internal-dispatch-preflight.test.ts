// Owner: sc-safety-rd (production dispatcher fixture completeness).
// Owner: index.ts authority owners (real declarations, imports and registration).
import { afterEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import ts from "typescript";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ownToolGate } from "../outside-own.ts";
import { threadHumanPrincipal } from "../human-principals.ts";
import { consumingFixture, consumingResponseRecorder } from "./consuming-fixture.ts";
import { clearInternalAuthorityFixtures } from "./internal-authority-fixture.ts";
import { internalDispatchFixture, internalDispatchAuthorityFixture } from "./internal-dispatch-fixture.ts";
import { ancillaryFixturePorts, roomResends } from "./internal-ancillary-ports.ts";
import { realStore } from "./index-ports.ts";
import { database } from "../database.ts";
import type { InternalPortContext } from "./internal-port-context.ts";

const fixtures: ReturnType<typeof consumingFixture>[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  await clearInternalAuthorityFixtures();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

it("H-SCOPE-1 production internal dispatcher preflights its complete real dependency closure", async () => {
  const f=consumingFixture(undefined,{empty:true,botId:"preflight-bot",threadId:"preflight-thread"}); fixtures.push(f);
  const {botId,threadId,dispatchGeneration:generation}=f.binding.identity;
  const capabilities=new InternalCapabilities(),humanPrincipal=threadHumanPrincipal(threadId,f.f.db);
  capabilities.begin(botId,threadId,generation,humanPrincipal);
  const token=capabilities.mint({botId,threadId,generation,humanPrincipal,kind:"agents",depth:0,skillAuthoring:false});
  const plan=await internalDispatchFixture();

  // Prove the inspected closure contains the complete current production
  // branch, including every service path and the common admission checks.
  const file=new URL("../index.ts",import.meta.url);
  const source=ts.createSourceFile("index.ts",readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);
  let branch="";
  const visit=(node:ts.Node):void=>{
    if(ts.isIfStatement(node)&&node.expression.getText(source)==='path.startsWith("/api/internal/")')branch=node.thenStatement.getText(source);
    ts.forEachChild(node,visit);
  };
  visit(source);
  expect(branch.length).toBeGreaterThan(0);
  expect(plan.code).toContain(branch);

  const socket=new Socket();sockets.push(socket);
  const req=new IncomingMessage(socket);
  req.headers.authorization=`Bearer ${token}`;
  req.method="POST";req.url="/api/internal/agents";
  const response=consumingResponseRecorder();
  const requestScope={internalCapabilities:capabilities,req,res:response.raw,
    method:req.method,path:req.url,url:new URL(req.url,"http://fixture.invalid"),database:()=>f.f.db};
  // Resolve the production dispatcher before constructing the richer authority fixture.
  await expect(plan.preflight(requestScope)).resolves.toBeDefined();
  const setup=await internalDispatchAuthorityFixture(f,capabilities);
  const scope:Record<string,unknown>={...setup.scope,...requestScope};
  // Let preflight demonstrate the actual import resolution, even though other
  // acceptance cases explicitly supply the identity-equal production import.
  delete scope.ownToolGate;
  await setup.dispatchAuthoritySetup.run(async()=>{
    const preflight=plan.preflight(scope);
    await expect(preflight).resolves.toBeDefined();
    const result=await preflight;
    const unresolved=[...result.free].filter(([name,resolution])=>resolution.step!=="declaration"&&!Object.hasOwn(result.bound,name));
    expect(unresolved).toEqual([]);
    expect(result.free.get("issueDecisionAuthority")?.step).toBe("declaration");
    expect(result.free.get("internalTurnOwners")?.step).toBe("state");
    expect(["triageRefs", "triageProposals", "ownerOwnStartRuns", "archivingBots"].map((name) => result.free.get(name)?.step))
      .toEqual(["state", "state", "state", "state"]);
    expect(result.free.get("ownToolGate")?.step).toBe("import");
    expect(result.bound.ownToolGate).toBe(ownToolGate);
    expect(capabilities.resolve(req.headers.authorization)).not.toBeNull();
    expect(response.output).toHaveLength(0);
  });
});

it("H-SCOPE-1 the fixture's real speaker mirror keeps every room re-send it asks for", () => {
  const store=realStore();
  const room=store.createGroup("Fixture room",["mirror-bot"]),other=store.createGroupTask(room.id,"Second",false)!;
  expect(other.threadId).not.toBe(room.threadId);
  const context={store,database,state:new Map()} as unknown as InternalPortContext;
  const speakers=ancillaryFixturePorts(context).find(port=>port.name==="groupSpeakers")!.fresh() as Map<string,{botId:string;name:string;color:string}>;
  expect(roomResends(context)).toEqual([]);
  const speaker={botId:"mirror-bot",name:"Mirror",color:"blue"};
  // The open thread's speaker is a field of the room; a speaker anywhere else in the room is only seen by a re-send.
  speakers.set(room.threadId,speaker);
  expect(store.group(room.id)?.busyBotId).toBe("mirror-bot");
  expect(roomResends(context)).toEqual([]);
  speakers.set(other.threadId,speaker);
  expect(roomResends(context)).toEqual([room.id]);
  speakers.delete(other.threadId);
  expect(roomResends(context)).toEqual([room.id,room.id]);
  expect(store.group(room.id)?.busyBotId).toBe("mirror-bot");
});
