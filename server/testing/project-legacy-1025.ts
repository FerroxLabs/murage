// SPDX-License-Identifier: AGPL-3.0-or-later
// Only historical engine suites use these 1.0.25 entry points. The upgrade, delivery,
// retirement and recovery tests always boot with the shipped dispatch rules.
function historicalRoutes(changes: Record<string, [string, string][]>): string {
  return `{
    const { registerHooks } = await import("node:module");
    const changes = ${JSON.stringify(changes)};
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      const edits = changes[url.split("/server/")[1]];
      if (!edits) return loaded;
      let source = String(loaded.source);
      for (const [anchor, replacement] of edits) {
        if (!source.includes(anchor)) throw new Error("Missing historical fixture anchor in " + url + ": " + anchor);
        source = source.replaceAll(anchor, () => replacement);
      }
      return { ...loaded, source };
    }});
  }`;
}

export const CARD_1025_INSTRUMENTATION = historicalRoutes({
  "index.ts": [
    ['const retired = name === "assign" || name === "review-assign" || (name === "card-manage" && body.action !== "cancel");', "const retired = false;"],
    // No card-executor retire entry: P04d (q1026-fpfixD1, 706d944829d) put the 1.0.25 hook `ready: request => !holdStagedAssignment(request)`
    // back in index.ts, so the old anchor is gone and a stale anchor stops the server before it is ready.
    // Keep the pending Stop check when the train also retires owner sends here.
    [`    if (request.verb !== "routine" || !request.workItemId) return false;
    retireQueuedProjectRequest(request, Date.now());
    return true;`, "    return false;"],
    [", dispatchReviews: false", ""],
    [`const outcome: EnvelopeOutcome = status === "assign" || status === "review"
      ? { ok: false, status, reason: BOARDS_REPLACED }
      : projectHooks.applyGoalEnvelope`, "const outcome = projectHooks.applyGoalEnvelope"],
  ],
  "project-routes.ts": [
    ['case "reassign": case "start": case "retry": return refused(cards.BOARDS_REPLACED);',
      `case "start": { const result = cards.enqueueCardRun(db, base); return result.ok ? ok({ card: records.projectCardById(db, card.id), requestId: result.requestId }) : outcome(result); }
      case "retry": return outcome(cards.retryProjectCard(db, base));
      case "reassign": return typeof body.assigneeBotId !== "string" ? error(400, "assigneeBotId is required.") : outcome(cards.reassignProjectCard(db, { ...base, assigneeBotId: body.assigneeBotId }));`],
    // No goal-plan entry: acdb3fe883 refuses every goal write before the card switch (MAIN :31925), so the 1.0.25 approve_plan and
    // send_back lines have nothing left to replace, and a stale anchor stops the server before it is ready.
  ],
  "project-routines.ts": [
    ['import type { DatabaseSync }', 'import { createProjectCard } from "./project-cards.ts"; import type { DatabaseSync }'],
    ["  const requestId = insertRoomRequest", `  let cardId: string | null = null;
  if (!goal && settings.mode === "ongoing") {
    const made = createProjectCard(db, { groupId: input.groupId, title: input.name.slice(0, 120), description: input.prompt.slice(0, 2000), assigneeBotId: input.botId, actor: { kind: "server" }, createdBy: "server", createKey: admissionKey, memberIds: input.memberIds, now: input.now });
    if (!made.ok) throw new Error(made.reason);
    cardId = made.card.id;
  }
  const requestId = insertRoomRequest`],
    ["projectGoalId: goal?.id, toBotId:", "projectGoalId: goal?.id, workItemId: cardId, toBotId:"],
    ['kind: "routine_run", actor: "server", goalId:', 'kind: "routine_run", actor: "server", workItemId: cardId, goalId:'],
  ],
});

export const PROPOSAL_1025_INSTRUMENTATION = historicalRoutes({
  "index.ts": [
    ['import { ChiefProposalTurns,', 'import { newProposalServerAlias, proposalEngine, proposalSettings, proposalToolCall, ChiefProposalTurns,'],
    ['import { createProjectRows,', 'import { projectProposalFolderSignals, projectProposalInput, proposeProject, createProjectRows,'],
    [`    if (path === "/api/projects/new-options" && method === "GET") {
      const members = store.bots.filter(bot => bot.hidden !== true && !inertBot(bot) && isWorkspaceOwner(threadHumanPrincipal(bot.threadId)));
      return json(res,200,{members:members.map(({id,name}) => ({id,name}))});
    }
    if (path === "/api/projects/proposal" && method === "POST") return json(res,404,{error:"no such route"});`, `    if (path === "/api/projects/new-options" && method === "GET") {
      const members = store.bots.filter(bot => bot.hidden !== true && !inertBot(bot) && isWorkspaceOwner(threadHumanPrincipal(bot.threadId)));
      // the Chief is offered only when its engine can propose: no dead button
      const chief = members.find(bot => isWorkspaceChief(bot) && proposalEngine(registry.get(bot.modelSelection.instanceId)) !== null);
      return json(res,200,{members:members.map(({id,name}) => ({id,name})),...(chief ? {chief:{id:chief.id,name:chief.name}} : {})});
    }
    if (path === "/api/projects/proposal" && method === "POST") {
      const parsed = projectProposalInput.safeParse(await readBody(req));
      if (!parsed.success) return json(res,400,{error:"Provide a purpose up to 2000 characters and valid project fields."});
      const members = store.bots.map(bot => ({id:bot.id,name:bot.name,hidden:bot.hidden === true || inertBot(bot),contactBound:!isWorkspaceOwner(threadHumanPrincipal(bot.threadId))}));
      const chief = store.bots.find(bot => isWorkspaceChief(bot) && bot.hidden !== true && !inertBot(bot) && isWorkspaceOwner(threadHumanPrincipal(bot.threadId)));
      const instance = chief ? registry.get(chief.modelSelection.instanceId) : undefined;
      const ownerAudience = !!chief && turnAudienceIsOwner(chief.threadId,{origin:"desktop"});
      const facts = members.filter(member => member.hidden !== true && !inertBot(member) && !member.contactBound).map(member => ({...(projectBotFacts(member.id) ?? {...member,tags:[],apps:[],limits:[]}),role:"member" as const,now:projectBotNowAnywhere(database(),member.id,id => store.group(id)?.name,Date.now())}));
      let signals: unknown;
      try { if (parsed.data.folder) signals = projectProposalFolderSignals(parsed.data.folder,scoutProject); } catch { return json(res,400,{error:"Choose a folder Murage can read."}); }
      // A draft-only Chief (DRAFT-ONLY-ALLOWLIST-104 R3): its proposal runs only as a turn through the registry decorator, never
      // on Claude's separate one-shot spawn, and with no propose tool mounted; on an engine mode that does not qualify the
      // owner gets the line.
      if (chief?.draftOnly && instance) {
        const judged = draftOnlyQualifies({ driverKind: instance.driverKind, cloudHome: isCloudHome() });
        if (!judged.ok) return json(res,409,{error:judged.line,code:"draft_only_engine"});
      }
      const offered = chief ? proposalEngine(instance) : null;
      const fuigoRefusal = chief && offered && ownerAudience ? pendingFuigoTurn(chief.modelSelection) : undefined;
      if (fuigoRefusal) return json(res, 200, { reason: fuigoRefusal.message });
      const engine = offered && chief?.draftOnly ? { kind: "turn" as const, tool: null } : offered;
      const tool = engine?.kind === "turn" ? engine.tool : null;
      // Fuigo and Grok Build mount the agents server under a per-turn alias no configured server can share.
      const server = tool ? tool.serverAlias ? newProposalServerAlias() : "agents" : null;
      // The owner closing the request (the dialog, a second submit) stops the Chief's turn.
      const closed = new AbortController();
      const onClose = () => { if (!res.writableFinished) closed.abort(); };
      res.once("close", onClose);
      return json(res,200,await proposeProject(parsed.data,{members,chiefId:chief?.id,ownerAudience:chief ? ownerAudience : true,roster:projectRosterBlock(facts,ownerAudience,4000),signals,signal:closed.signal,
        ...(engine?.kind === "turn" ? {timeoutMs:proposalSettings.turnTimeoutMs} : {}),
        run:engine?.kind === "one-shot" && chief ? (prompt,signal) => instance!.proposeProject!(prompt,signal,chief.modelSelection.model,chief.id,chiefProposalFolder(chief)) : undefined,
        turn:engine?.kind === "turn" && chief && instance ? {...(tool && server ? {call:proposalToolCall(instance.driverKind,server)} : {}),run:(prompt,signal,validate) => runChiefProposalTurn(chief,prompt,signal,validate,server)} : undefined}));
    }`],
  ],
});

export const PROPOSAL_1025_PRELOAD = "data:text/javascript," + encodeURIComponent(PROPOSAL_1025_INSTRUMENTATION);
