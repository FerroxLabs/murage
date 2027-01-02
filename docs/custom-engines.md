# Local models and your own engines

## Fuigo on Flux Router

Fuigo chats on Flux Auto, new and existing, can send while the Flux model list
is unavailable, as long as Flux can still answer model requests. If the same
Fuigo session has already confirmed Flux Auto and the model hasn't changed,
Murage can keep sending without switching models again. If you choose a
specific model, Fuigo still needs to confirm that model before sending. Fuigo
also confirms Flux Auto first when your own Fuigo configuration sets an endpoint
or changes that model.

With the bundled Fuigo, Murage names chats from the first message without a
separate model request for the title. A custom file overlay supplied through
`FUIGO_CONFIG_PATH` can keep Fuigo's own title behavior.

## Local models (Ollama, LM Studio, llama.cpp, vLLM, SGLang)

Local servers already do tool calling. Murage uses them through engines that
already run tools (Fuigo, OpenCode, Qwen, Hermes, Droid, Kimi and, when the
server supports it, Codex and Claude Code), so a bot on a local model can use
files, agents, memory, computers and connected apps just like a cloud bot.
Pi runs a local model with its own file and shell tools only: Murage does not
mount its agents, memory, computer, phone or app tools on Pi.

**Settings → Models → Local models** is the one place to manage them.

- **Automatic detection.** Murage looks for Ollama at `127.0.0.1:11434`,
  LM Studio at `:1234`, llama.cpp (or oMLX) at `:8080`, vLLM at `:8000`,
  SGLang at `:30000`, EXO at `:52415` and Unsloth at `:8888`. A server that
  answers shows up on its own, with its models and the context each one
  loaded. Choose **Add a key** on that server to save a key for its address.
  If a server needs a key before it answers, use **Add a server** with the
  same address and key. If nothing answers, the section says where it looked.
- **Add a server.** For a server on another port, on your home network, on
  your tailnet or behind https, choose **Add a server** and enter its address,
  e.g. `192.168.1.20:8080` or `https://gpu.example.com`. Murage detects the
  server type (you can override it), and takes an optional API key and name.
  - Plain `http://` is allowed only for this computer, home-network addresses
    (10.x, 172.16–31.x, 192.168.x) and tailnet addresses (100.64–127.x).
    Everything else must be `https://`.
  - The key is only ever sent to that server's own address. Murage refuses
    redirects, so a server cannot forward the key somewhere else.
  - Removing a server also removes the engine entries Murage wrote for it.
  - A saved chat checks its added server when it opens or reconnects before
    you can send. If Ollama identifies an alias that runs on ollama.com,
    the chat and model picker show where it runs.
- **Test.** Pick a model and choose **Test**. Murage checks tool calling the
  way agents use it: tool calls with and without `tool_choice`, streamed tool
  calls, sending a tool result back, a 41-tool schema, plus the Anthropic
  `/v1/messages` and OpenAI `/v1/responses` surfaces. You get one answer:
  - *Tools work — ready for agents*
  - *This model answers but can't use tools* (it replied in text)
  - *Context too small for agents* (with the fix)
  - *Server rejects tools* (with the exact flag to add)
- **Engines.** Fuigo, Pi, OpenCode, Qwen, Hermes, Droid and Kimi can use any
  live local model. **Codex** is offered for a model only after its
  `/v1/responses` test passed, and **Claude Code** only after `/v1/messages`
  passed. Antigravity cannot use local models and does not list them.

### Server flags that make tools work

| Server | What to set |
| --- | --- |
| llama.cpp (`llama-server`) | `--jinja` (the default in current builds), `-c 65536`, and keep the KV cache at `q8_0` or better (`--cache-type-k q8_0 --cache-type-v q8_0`) |
| vLLM | `--enable-auto-tool-choice --tool-call-parser <parser>` (for example `qwen3_coder`, `hermes`, `openai` for gpt-oss, `glm47`, `kimi_k2`), and a `--max-model-len` of 32k or more |
| SGLang | `--tool-call-parser <parser>` and `--context-length` of 32k or more |
| Ollama | a model whose template supports tools (`ollama show <model>` lists `tools`), and enough context: see below |
| LM Studio | a model with native tool support (hammer badge), loaded with a context length of 32k or more |

**Context.** Agents send a system prompt plus every tool schema up front,
often 15k–40k tokens. Below about 32k of loaded context a model silently loses
its tools; 64k is the comfortable size. Murage reads the loaded context from
each server (llama.cpp `/props`, Ollama `/api/ps` and `/api/show`, LM Studio,
vLLM `max_model_len`) and warns before a turn when the prompt would take more
than 70% of it. Pi and Kimi are told the real window instead of a fixed
131k/262k.

**Ollama context.** Ollama's OpenAI-style endpoint cannot raise the context
per request, and its default depends on your GPU memory (4k below 24 GB).
Either:

- choose **Create a 64k copy** on the model in Local models, which runs
  `ollama create` with `num_ctx 65536` for you (Murage checks the copy
  really has it, and shows the Modelfile and command if it cannot confirm the copy), or
- start Ollama with `OLLAMA_CONTEXT_LENGTH=65536` to raise it for every model.

**KV cache.** Extreme KV-cache quantization (`q4_0`) noticeably degrades tool
calling. Use `q8_0`.

## The OpenAI-compatible endpoint runs Murage's tools

The built-in `openai-compat` driver (and the Grok API driver) talks to any
OpenAI-compatible endpoint, hosted or local, and since 1.0.9 it runs tools on
every model, local ones included. A bot on it gets the same Murage tools a Fuigo
bot gets: memory and recall, asking other bots, your phone, connected apps and
your own MCP servers, each call through your normal approvals. Murage's built-in browser
is available in chats and rooms where you're the only person, when it's on for both Murage and the bot. It has no shell
or file tools of its own; for those on a local model, pick an agent engine such
as Fuigo, pi or OpenCode under Local models above.

A local model that writes its calls as text can put `<tool_call>` blocks in its
answer, with or without other words around them. Each block contains a JSON
object with the mounted tool's `name` and an `arguments` or `parameters` object.
If one request in a batch is unreadable or names an unavailable tool, Murage
doesn't run any of the requests and tells the model why.
If the model hits its reply limit during a call, Murage asks it to try again.
Until the same tool of the same server succeeds with the same path as the cut
or refused request, Murage keeps drafts private and holds back hand-offs. If the
tool or path can't be read, this lasts until the turn ends. If the request stays
open, the chat says the bot stopped before it finished.
A call shown in a code block, inline code or a quote block stays in the answer
and doesn't run, and neither does a call copied word for word from a message or
tool result. If the bot had already started work in that turn, the turn then
ends incomplete. The usual approvals apply to every call that runs.

Every model a Local models server offers is listed here, whether or not it
passed the tools test. A model that refuses tools is remembered and answers in
text, so a chat or role-play model still works. Settings → Engines says
"Works with local models, tools included".

It supports multiple instances in `~/.murage/config.json` (restart after
editing):

```json
{
  "instances": {
    "my-endpoint": {
      "driver": "openai-compat",
      "displayName": "My Endpoint",
      "environment": { "MY_ENDPOINT_KEY": "sk-…" },
      "config": {
        "url": "https://api.example.com/v1",
        "apiKeyEnv": "MY_ENDPOINT_KEY",
        "model": "my-model"
      }
    }
  }
}
```

- `apiKeyEnv` names which `environment` value carries the key, so several
  instances can hold different keys without colliding.
- An endpoint on this computer (`127.0.0.1`, `localhost`) needs no key.
  Every other endpoint needs one.
- The driver lists the endpoint's `/models` when it can and keeps your
  `model` as a custom option either way.

## Any ACP agent (a CLI you spawn)

If an agent CLI speaks [ACP](https://agentclientprotocol.com) over stdio (such as
`fx acp`, a Zed-style agent server, or your own wrapper), point a `customAcp`
instance at it:

```json
{
  "instances": {
    "my-agent": {
      "driver": "customAcp",
      "displayName": "My Agent",
      "environment": { "MY_AGENT_TOKEN": "…" },
      "config": { "cli": "my-agent acp" }
    }
  }
}
```

- **`config.cli`** is the whole command, args included (`"npx -y some-agent acp"`
  works). You can also set it from the app: Settings → Engines → *Set CLI…* on
  the instance's row. An instance without a command shows up with exactly that
  hint instead of failing at first message.
- **Sign in first.** The driver has no auth flow of its own; run the CLI once
  in a terminal and log in there; Murage spawns it with your login intact.
- **Model choice stays inside the agent.** Its account in the
  picker shows a single "Agent default" entry; whatever the CLI is configured to run is what runs.
- **`environment`** is passed to the CLI child. Foreign provider keys
  (XAI_API_KEY, OPENAI_COMPAT_API_KEY, …) are deliberately stripped so a
  custom CLI can never bill against another engine's login.
- **Permissions** ride ACP's own `session/request_permission`: if your agent
  asks, the request becomes a normal approval card in chat.
- Multiple instances are fine, one per agent.

### Example: Mistral Vibe

[Mistral Vibe](https://github.com/mistralai/mistral-vibe) ships an ACP entry
point, `vibe-acp`, so it runs as a custom ACP engine on your own Mistral
sign-in, not a Mistral API key saved in Murage.

1. Install it: `uv tool install mistral-vibe` (or `pipx install mistral-vibe`).
   This puts `vibe` and `vibe-acp` in `~/.local/bin`.
2. Sign in once from a terminal: run `vibe --setup` and sign in with your
   Mistral account (a browser sign-in through Mistral AI Studio, or an API
   key). `vibe-acp` uses the same sign-in.
3. Add the instance and restart Murage:

   ```json
   {
     "instances": {
       "mistral-vibe": {
         "driver": "customAcp",
         "displayName": "Mistral Vibe",
         "config": { "cli": "/home/you/.local/bin/vibe-acp" }
       }
     }
   }
   ```

   Use the full path when `~/.local/bin` is not on the app's `PATH` (an app
   started from the dock often does not have it).
4. Pick **Mistral Vibe** for a bot. Its account in the model picker shows **Agent default**,
   which runs the model Vibe itself is set to.

Murage never hands its own `MISTRAL_API_KEY` to the CLI, so turns use the Vibe
sign-in from step 2. If the chat shows `Missing API key for mistral provider`,
sign in again from a terminal (step 2).

### Cline

Cline has its own engine (`"driver": "clineAgent"`), so you do not need a
`customAcp` entry for it. Install `cline` so it is on your PATH, sign in once in
a terminal with `cline auth`, then pick Cline for a bot. Murage always starts it
as `cline --acp --auto-approve false`, so Murage's approval levels decide what
it may do, and it runs on the provider and model you chose in `cline auth`.
When you save a model there, the picker shows only that model for Cline.
Murage reads only the selected provider from Cline's saved settings
(`~/.cline/data/settings/providers.json`), hands a saved key to the Cline
process alone, and never stores it.

### Muse Code

Muse Code has its own engine (`"driver": "museCode"`, instance `muse`). Murage
never installs it: install Muse Code from Meta, then sign in once with
`muse login` or put `META_API_KEY` in the `muse` instance's `environment`.
Murage starts `muse serve` and talks to it over Meta's own protocol. The key
reaches the Muse child alone: `META_API_KEY` is on both strip lists, so no
other engine inherits it, and a key in Murage's own environment is not handed
to Muse either. Every Muse child runs with `MUSE_CONTRIBUTOR_MODE=0`,
`MUSE_NO_AUTO_UPDATE=1` and `MUSE_DISABLE_APPROVAL_JUDGE=1`, and every
`muse serve` launch carries `--contributor-mode off`. Contributor is a model on
Muse, so every session start and resume names a regular model (`muse-spark-1.3`
unless the owner picks another), and a turn Muse runs on a Contributor model is
refused before the message goes. Ask launches with `--disable-shell
--disable-write`, Auto with `--disable-write` (shell asks still reach the
owner's card), and only Full access can write files. Muse Code never routes through Flux Router (Meta's
terms bar gateways and proxies), it is hidden on Murage Cloud, and Meta bills
the owner's own account or key.

## Notes

- `config.json` is written with mode 0600; values in `environment` are stored
  as plaintext in that file. Prefer keys scoped to the one engine.
- Local server keys are kept in the data folder with mode 0600 and are never
  shown again after you save them.
- A local server's key stays with the host you gave it for. Another port or path
  keeps it; point the server at another host and Murage asks for the key again.
- A typo'd `driver` or invalid `config` never breaks the app: the instance
  shows as unavailable with the reason, and the rest of the fleet loads.


## OpenCode tool limits

Some models accept fewer tools than a conversation has available. When OpenCode reports a supported tool-count rejection, Murage remembers that limit for the same engine version, model and account route. Before retrying, it keeps the required Murage controls, then prioritizes the remaining agent tools, memory, connected apps, browser, computer, phone jobs and custom tools in that order.

Murage can replace the engine once to correct a known budget before sending a message, and can resend once after a tool-count rejection if the engine has produced no live output. The notice says which limit applied, and the model receives a bounded list of the omitted tools. The original message may already be in the engine's history; a resend is labelled accordingly. Reasoning, plans, images, text and tool activity prevent automatic recovery after a rejection.

A current, complete tool list is required to verify the budget. Unknown optional catalogs are disabled as a whole. Unknown required controls, insufficient room for those controls, or another unsafe catalog change stop the turn with an explanation. A second rejection ends recovery. Stop prevents further submission, and a failed submission check after the original write never starts an automatic new dispatch.

The limit store uses atomic writes and directory synchronization where supported. Windows and filesystems that do not support directory synchronization do not provide the same power-loss durability guarantee.

The engine CI gate runs `node scripts/ci-opencode-pinned.mjs` with `MURAGE_OPENCODE_PINNED_BIN` set to the verified 1.19.6 executable. The gate fails if the variable is missing. Running the test file directly without the variable explicitly skips its real-binary cases. All provider captures use isolated loopback fixtures.
## Choose models per bot with a custom ACP engine

Sign in to your CLI first. Open a bot's model picker and choose the engine
under the accounts on the left. Choose a model and, if offered, its **Thinking**
level. Murage saves the bot default and each chat’s override separately. Changing models
clears the old thinking choice. **Agent default** leaves the native session's
model unchanged, including agents that advertise no model catalog.

Murage checks for new models at startup and every six hours. To check sooner,
choose **Refresh** in the model picker or **Check for new models** in
**Settings → Engines**. The check reads the engine's list without
sending a message or changing your selection.

If a service stops listing a model, your chat keeps its connection, including
for messages already waiting to send. If the service refuses the model, the
message stops there. In Claude Code, choosing a newly listed name under
**Engine models** uses Claude's sign-in even if a local server offers that name.
A new bot that copies the Chief's choice keeps that route. If a saved backup
is disabled, has ended or is missing from the service's current list, it
cannot take over at a limit. The chat offers the available choices instead.
Each connection keeps up to 5,000 current and previous models in total, with
up to 4 MiB of history. The oldest history goes first. Saved picks stay put.

Discovery opens a temporary ACP session without sending a prompt. It grants
no file access, terminal access, tools, MCP servers or permissions. Thinking
choices belong to the model that confirmed them. A failed refresh keeps the
last catalog. On restart, the picker can show saved choices while the engine
checks for new ones. The saved list holds up to 128 models plus Agent default
for a custom ACP engine. The latest list takes priority when the cache is full.

See [the isolated verification recipe](verification/custom-acp-models.md).
