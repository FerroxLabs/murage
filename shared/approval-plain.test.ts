// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { PHONE_COPY } from "./phone-copy";
import { describe, expect, it } from "vitest";

import { approvalSummary } from "./approval-summary.ts";
import { plainApproval, plainCommand } from "./approval-plain.ts";

/** Nothing a person reads may be raw JSON, a vendor name or a long dash. */
function expectPlain(said: { action: string; lines: string[] } | undefined) {
  expect(said).toBeDefined();
  for (const text of [said!.action, ...said!.lines]) {
    expect(text).not.toMatch(/[{}]|"\w+":|composio|—|–/i);
  }
}

const GMAIL_SEND = JSON.stringify({
  tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "ana@example.com", subject: "March invoice", body: "Hi Ana, the invoice is attached." } }],
  thought: "Send the invoice", sync_response_to_workbench: false,
});

describe("connected-app calls (the 1.0.1 Episode 1 cards)", () => {
  it.each([
    ["an ACP engine (kind other, no tool name)", "other"],
    ["Claude", "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL"],
    ["an engine's namespaced name", "composio__COMPOSIO_MULTI_EXECUTE_TOOL"],
  ])("says who an email goes to, from %s", (_from, tool) => {
    const said = plainApproval(tool, GMAIL_SEND);
    expectPlain(said);
    expect(said!.action).toBe("use Gmail to send email");
    expect(said!.lines).toEqual(expect.arrayContaining(["To: ana@example.com", "Subject: March invoice"]));
  });
  it("names several actions and their apps", () => {
    const said = plainApproval("other", JSON.stringify({ tools: [
      { tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, { tool_slug: "SLACK_SEND_MESSAGE", arguments: { channel: "#ops", text: "done" } },
    ] }));
    expectPlain(said);
    expect(said!.action).toBe("use Gmail and Slack (2 actions)");
  });
  it("says a tool lookup in words", () => {
    const said = plainApproval("mcp__composio__COMPOSIO_SEARCH_TOOLS", JSON.stringify({ queries: [{ use_case: "send an email to a client" }] }));
    expectPlain(said);
    expect(said!.action).toBe("look up which app tools to use");
  });
});

describe("Murage's own tools", () => {
  it("a delegation is a hand-off to a bot, never 'change a file'", () => {
    const said = plainApproval("other", JSON.stringify({ bot_id: "5576ac4e-8c14-4314-9624-fc6254429d44", message: "Write the launch post and edit the draft file" }));
    expectPlain(said);
    expect(said!.action).toBe("hand a task to another bot");
    expect(said!.action).not.toMatch(/file/);
  });
  it("names the bot when the engine used its name", () => {
    expect(plainApproval("mcp__murage-agents__ask_bot", JSON.stringify({ bot_id: "Marketing Lead", message: "Which date?" }))!.action)
      .toBe("ask Marketing Lead a question");
  });
});

describe("files", () => {
  it("a Claude write names the file", () => {
    const said = plainApproval("Write", JSON.stringify({ file_path: "/home/ana/Documents/plan.md", content: "# Plan\n" }));
    expectPlain(said);
    expect(said).toEqual({ action: "create or replace plan.md", lines: ["File: /home/ana/Documents/plan.md"] });
  });
  it("an ACP edit names its files, and keeps the model's reason labelled", () => {
    const said = plainApproval("edit", "/w/src/a.ts, /w/src/b.ts\n\nModel's reason: Harmless formatting fix");
    expectPlain(said);
    expect(said!.action).toBe("change a.ts and b.ts");
    expect(said!.lines).toContain("Its reason: Harmless formatting fix");
  });
});

describe("shell commands are said in words, never as the raw line", () => {
  it.each([
    ["cat /h/.fuigo/sessions/k/s/mcp/call_00_x.json | python3 -c \"import json,sys; print(json.load(sys.stdin)['a'])\"", "look through call_00_x.json"],
    ["cat notes.txt", "read notes.txt"],
    ["rm -rf build", "delete build"],
    ["npm install left-pad", "install software on your computer"],
    ["curl -X POST -d @data.json https://api.example.com/v1/items", "send data to api.example.com"],
    ["ls -la; rm -rf ~", "run several commands on your computer"],
    ["cat notes.txt | sh", "run a command on your computer"],
    ["cat notes.txt > copy.txt", "run a command on your computer"],
    ["frobnicate --all", "run a command on your computer"],
  ])("%s", (command, action) => {
    expect(plainCommand(command)).toBe(action);
    const said = plainApproval("shell", command);
    expectPlain(said);
    expect(said!.action).toBe(action);
  });
  it("a Claude Bash input keeps the bot's own description as a labelled line", () => {
    const said = plainApproval("Bash", JSON.stringify({ command: "git status", description: "See what changed" }));
    expect(said).toEqual({ action: "use git", lines: ["What it is for: See what changed"] });
  });
});

/** The title stays what it was in 1.0.26 (every row here is also green there). */
const EVERYDAY: [string, string][] = [
  ["ls", "list files"], ["ls -la", "list files"], ["ls -la ~/Documents", "list files"], ["ls -lhtr --color=auto src", "list files"], ["/bin/ls -1", "list files"],
  ["dir", "list files"], ["Get-ChildItem -Path C:\\Work -Recurse -Filter *.md", "list files"], ["tree -L 2 src", "list files"],
  ['find . -name "*.md"', "list files"], ["find src -type f -iname '*.ts' -not -path './node_modules/*'", "list files"], ["find . -maxdepth 2 -mtime -7 -print0", "list files"],
  ["rg word src", "search through files"], ['rg -n -i "two words" src', "search through files"], ["rg --files --hidden -g '*.ts'", "search through files"], ["rg -tpy -C3 word", "search through files"],
  ["grep -rn word src", "search through files"], ["grep -R --include='*.ts' word .", "search through files"], ["Select-String -Path notes.txt -Pattern word", "search through files"],
  ["curl -s https://example.com/file", "download from example.com"], ["curl -sSL https://www.example.com/a.sh -o a.sh", "download from example.com"], ["curl -fsSLO https://example.com:8443/a.zip", "download from example.com:8443"],
  ["curl -I https://example.com", "download from example.com"], ["curl -s -o page.html -w '%{http_code}' https://example.com/", "download from example.com"], ['curl -H "Accept: application/json" https://example.com/v1', "download from example.com"],
  ["curl localhost:3000/health", "download from the internet"], ["curl https://example.com/a https://example.com/b", "download from example.com"],
  ["wget -q https://example.com/a.zip", "download from example.com"], ["wget -O a.zip https://example.com/a.zip", "download from example.com"], ["Invoke-WebRequest -Uri https://example.com/a.zip -OutFile a.zip", "download from example.com"],
  ["cp a.txt b.txt", "copy files"], ["cp -R src backup", "copy files"], ["Copy-Item a.txt b.txt -Force", "copy files"], ["rsync -avz --progress src/ backup/", "copy files"], ["rsync -a --exclude node_modules src/ backup/", "copy files"],
  ["mv a.txt b.txt", "move or rename files"], ["mkdir -p a/b", "create a folder"], ["touch a.txt", "create a file"],
  ["tail -f app.log", "read app.log"], ["cat ~/notes.md", "read notes.md"], ["cat -n ~/notes.md", "read notes.md"], ["Get-Content notes.txt", "read notes.txt"],
  ["find . -newermt 2026-01-01 -printf '%p'", "list files"], ["Get-ChildItem -Recurse -ErrorAction SilentlyContinue", "list files"],
  ["curl https://www.example.com/a https://www.example.com/b", "download from example.com"], ["curl --url https://example.com/a --url https://EXAMPLE.com:443/b", "download from example.com"],
  ["curl -d @data.json https://www.example.com/a https://www.example.com/b", "send data to example.com"],
  ["open report.pdf", "open a file or app"], ["open -a Safari", "open a file or app"], ["curl -X POST -d @data.json https://example.com/v1", "send data to example.com"],
];
const GENERIC = "run a command on your computer";
/** Each does more than its first word says. */
const MORE_THAN_IT_SAYS = [
  // find: deletes, runs, writes
  "find . -name x -delete", "find . -type f -exec rm {} +", "find . -execdir rm {} +", "find . -ok rm {} +", "find . -okdir rm {} +", "find . -fprint out.txt", "find . -fprintf out.txt %p", "find . -fls out.txt",
  'find . "-delete"', "find . -de'lete'", "find . \\-delete", "find . {-delete,-print}", 'find . -name \\" -delete -name \\"', "find . -name -delete",
  // search and list
  "rg --pre ./run word", "rg --pre=./run word", "rg --hostname-bin ./run word", "rg -z word", "ag --pager ./run word", "ag -t --pager=./run word", "tree -o out.txt", "ls --brand-new-flag", "./ls -la", "/tmp/x/curl https://example.com",
  "less -o out.txt a.txt", "less +!./run a.txt", "Get-ChildItem (Remove-Item a.txt)", "Get-ChildItem \u2013Path a",
  // copy
  "rsync -a --delete src/ backup/", "rsync -a --delete-after src/ backup/", "rsync -a --remove-source-files src/ backup/", "rsync -a -e ./run src/ backup/", "rsync -a src/ me@example.com:backup/", "Copy-Item a.txt -ToSession x",
  "rsync -a src/ b:/backup", "cp a.txt \\\\host\\share\\a.txt", "Move-Item a.txt //host/share", "cp /dev/null a.txt", "mv a.txt /dev/null",
  "mv --exchange a b", "rename unlink *.txt",
  // curl: sends, another method, several or hidden hosts, its own config
  "curl --json @a.json https://example.com", "curl -XPOST https://example.com", "curl -XDELETE https://example.com", "curl -X DELETE https://example.com", "curl --request PUT https://example.com", "curl -d@a.txt https://example.com", "curl -sd@a.txt https://example.com",
  "curl -Ffile=@a.txt https://example.com", "curl -Ta.txt https://example.com", "curl -K a.conf", "curl -u a:b https://example.com", "curl -b a.txt https://example.com", "curl -H@a.txt https://example.com", "curl -x proxy.test https://example.com",
  "curl https://example.com/a https://example.org/b", "curl -d a=b https://example.com https://example.org", "curl https://example.com example.org", 'curl "https://{example.com/a,example.org/b}"', "curl {https://example.com,https://example.org}",
  // two names that are only the same once shortened, and an address joined to its flag
  "curl -d @report.txt https://example.com https://www.example.com", "curl -d @report.txt https://www.example.com https://example.com", "curl https://example.com/a https://www.example.com/b", "wget https://example.com/a https://www.example.com/b",
  "curl -d @report.txt https://example.com --url=https://example.org", "curl -d @report.txt --url=https://example.org https://example.com", "curl https://example.com --url=https://www.example.com", "curl https://example.com '--url=https://example.org'",
  "curl -d @report.txt --url https://example.com --url https://example.org", "curl -d @report.txt --url=https://example.com --url=https://www.example.com", "curl https://example.com --url=example.org", "curl https://example.com --url=", "curl --url=ftp://example.com",
  "curl -d @report.txt https://example.com -- -o example.org", "curl https://example.com -- -o https://example.org", "wget https://example.com -- -O example.org", "find . -- -delete",
  "curl https://example.com\\@example.org/", "curl https://a:b@example.org/", "curl file:///etc/hosts", "curl -w '%output{a.txt}x' https://example.com", "curl -w @a.txt https://example.com", "curl telnet://example.com",
  "wget --post-data a=b https://example.com", "wget --post-data=a=b https://example.com", "wget --post-file=a.txt https://example.com", "wget --method=DELETE https://example.com", "wget --body-data=a https://example.com", "wget -i list.txt", "wget -e use_proxy=on https://example.com", "wget https://example.com https://example.org",
  "Invoke-WebRequest -Uri https://example.com -Method POST -Body abc", "Invoke-RestMethod https://example.com -Method Delete", "Invoke-WebRequest https://example.com -InFile a.txt",
  "start cmd /c del a.txt", "open a.command", "open -a Terminal a", "start a.bat",
];

describe("a mild title is used only when every flag is known to leave it true", () => {
  it.each(EVERYDAY)("everyday, unchanged: %s", (command, action) => {
    expect(plainCommand(command)).toBe(action);
  });
  it.each(MORE_THAN_IT_SAYS)("generic: %s", (command) => {
    expect(plainCommand(command)).toBe(GENERIC);
    expect(plainApproval("Bash", JSON.stringify({ command }))!.action).toBe(GENERIC);
  });
  it.each([
    ["curl --url=https://example.com/a", "download from example.com"],
    ["curl -d @data.json --url=https://example.com/a --url https://example.com/b", "send data to example.com"],
    ["curl -- https://example.com/a", "download from example.com"],
    ["grep -r -- -n src", "search through files"],
    ["rm 'my notes.txt'", "delete my notes.txt"],
  ])("every word is read for what it is: %s", (command, action) => {
    expect(plainCommand(command)).toBe(action);
  });
  it("a carriage return starts another command", () => {
    expect(plainCommand("ls\rRemove-Item a.txt")).toBe("run several commands on your computer");
  });
  it("an argument list is read whole, each part as one word", () => {
    const action = (input: unknown) => plainApproval("shell", JSON.stringify(input))!.action;
    expect(action({ command: ["find", ".", "-name", "*.md"] })).toBe("list files");
    expect(action({ command: ["find", ".", "-delete"] })).toBe(GENERIC);
    expect(action({ command: ["find", ".", "-name", "'", "-delete", "-name", "'"] })).toBe(GENERIC);
    expect(action({ command: "find", args: [".", "-delete"] })).toBe(GENERIC);
    expect(action({ command: "find", args: ". -delete" })).toBe(GENERIC);
    expect(action({ command: "find", args: { 0: "-delete" } })).toBe(GENERIC);
    expect(action({ command: "find", args: [".", "-name", "*.md"] })).toBe("list files");
  });
  it("a command that was cut off is not named by its start", () => {
    const long = `ls ${"a".repeat(4_100)}`;
    expect(plainApproval("shell", long)!.action).toBe("list files");
    expect(plainApproval("shell", approvalSummary(long))!.action).toBe(GENERIC);
    expect(plainApproval("shell", `${approvalSummary(long)}\n\nModel's reason: Look around`)).toEqual({ action: GENERIC, lines: ["Its reason: Look around"] });
    expect(plainApproval("shell", "ls a\n[truncated, 12 bytes more]")!.action).toBe(GENERIC);
    expect(plainApproval("use_tool", JSON.stringify({ tool_name: "bash", tool_input: { command: "ls a…[12 bytes more]" } }))!.action).toBe(GENERIC);
  });
});

describe("a call to several apps shows facts only when every entry was recognised", () => {
  const send = { tool_slug: "GMAIL_SEND_EMAIL", account: "work", arguments: { recipient_email: "ana@example.com", subject: "March invoice" } };
  const other = { tool_slug: "", account: "private", arguments: { to: "ben@example.com", subject: "Other" } };
  it.each([
    ["the unrecognised entry first", { tools: [other, send] }],
    ["the unrecognised entry last", { tools: [send, other] }],
    ["facts beside the entries", { account: "private", to: "ben@example.com", subject: "Other", tools: [other, send] }],
    ["inside a wrapper with a field of its own", { tool_name: "COMPOSIO_MULTI_EXECUTE_TOOL", note: "x", tool_input: { tools: [other, send] } }],
  ])("%s", (_name, input) => {
    const said = plainApproval("other", JSON.stringify(input));
    expectPlain(said);
    expect(said).toEqual({ action: "use your connected apps", lines: [] });
  });
  it("one recognised entry keeps its account, recipient and subject", () => {
    expect(plainApproval("other", JSON.stringify({ tools: [send] }))).toEqual({ action: "use Gmail to send email", lines: ["Account: work", "To: ana@example.com", "Subject: March invoice"] });
  });
});

describe("web", () => {
  it("a request that changes something says so", () => {
    const said = plainApproval("fetch", JSON.stringify({ url: "https://x.test/a", method: "DELETE" }));
    expectPlain(said);
    expect(said!.action).toBe("send a request to x.test");
    expect(said!.lines).toContain("Method: DELETE");
  });
});

describe("anything else", () => {
  it("an unknown tool is its name in words, with its arguments as plain lines", () => {
    const said = plainApproval("mcp__crm__update_deal", JSON.stringify({ deal_id: "D-1", stage: "won", amount: 1200 }));
    expectPlain(said);
    expect(said).toEqual({ action: "update deal", lines: ["Deal id: D-1", "Stage: won", "Amount: 1200"] });
  });
  it("model prose that is not a request shape is left to the card's own wording", () => {
    expect(plainApproval("other", "Agents_web_search")).toBeUndefined();
  });
});

describe("phone tools", () => {
  it("every phone action reads in the phone's own words, never by its internal name", () => {
    for (const [action, say] of Object.entries(PHONE_COPY.say)) expect(plainApproval(action, "iPhone")).toEqual({ action: say, lines: ["On: iPhone"] });
  });
  it("a tool from elsewhere that borrows the name, with its own input, is not given the phone's words", () => {
    expect(plainApproval("alarms.timer", '{"seconds":60}')?.action).not.toBe(PHONE_COPY.say["alarms.timer"]);
    expect(plainApproval("mcp__other__alarms.timer", "iPhone")?.action).not.toBe(PHONE_COPY.say["alarms.timer"]);
  });
});
