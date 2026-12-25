# Web delegation

`tela web` sends work to Gemini or AI Studio in a browser that Tela runs for
you. It is part of Tela, not of standalone Tela Chat. For Codex and Claude use
[`tela agent ask`](../README.md#local-cli-delegation-preview).

`tela web --help` gives an overview and `tela web <command> --help` explains one
command. From a source checkout use `bun run cli -- web ...`.

## Quick start

```sh
tela web connect --provider gemini
tela web ask --answer --prompt 'Summarize this repository'
# Starts in the current folder: changes files, runs commands, looks at its own pictures.
# Choose another folder, or use --no-connector for a text-only answer:
tela web ask --cwd /path/to/project --prompt-file prompt.txt
# Show pictures to Gemini (repeat --attach for more):
tela web ask --attach render.png --prompt 'What should change in this model?'
# Continue, or start separately:
tela web ask --session ID --follow-up --prompt-file change.txt
tela web ask --new "unrelated topic" --prompt-file prompt.txt
# Change the instructions while a Gemini Task is running:
tela web steer --session ID --prompt-file change.txt
```

Prompts can also come from standard input (`< prompt.txt`). Windows PowerShell
5.1 pipes replace non-ASCII characters with `?`, and it splits a `--prompt`
value that contains double quotes; use `--prompt-file` there.

| Provider | Mode | Supports |
| --- | --- | --- |
| gemini | task (default), chat | Follow-up, steering, cancel, recovery, model, thinking level, connector, pictures |
| ai-studio | playground | Text prompts and model selection only |

Omit `--mode`. Gemini Chat is a fallback only: Gemini may accept a Chat prompt
and never answer it, or answer without calling a connector's tools. An
unanswered Chat may have no recorded conversation, so cleanup cannot delete it.
Tela prints a warning before sending in Chat mode.

ChatGPT and Claude web delegation was removed. Commands for them refuse before
sending. Their saved conversations stay readable with `web sessions` and
`web transcripts`, and their old entries in `web-delegation.json` are ignored.

## Connect a provider

`tela web connect --provider gemini|ai-studio [--slot N]` opens a sign-in
window. Finish with the window's own menu or control, or close it. Closing
without a verified sign-in enables nothing; a failed check leaves setup
available. A verified sign-in enables only that provider and slot and leaves
other settings alone.

Signing in is enough for text work. For file or command work, connect **Tela
Remote MCP** in Gemini web; **Tela Local MCP** is for apps on this computer.
Setup does not check the connector. Each request that uses it does.

Each slot (1–99, default 1) is a separate browser profile with its own sign-in.
Finish active work before setup, because one profile has one owner at a time.
No official Desktop session is needed.

## Choose a conversation

Reuse a conversation whenever its research, decisions or work history would
help, also for another phase, file or subgoal. Send only the change.

- `--session ID` continues a conversation. A completed Gemini Task also needs
  `--follow-up`.
- `--new "<reason>"` starts one. Say in one line why earlier context would not
  help, without secrets or personal details. The reason stays in local records
  and is never sent.
- `--replaces ID` starts one that takes over from an earlier one, also from
  another provider.
- With none of these, Tela looks for conversations of this project with the same
  provider, profile and mode from the last two days. If there are any, it sends
  nothing and returns `conversation_choice_required` with up to five, each with
  its first request, turn count, minutes since last activity and the flags to
  continue it (`continueWith`). `message` names the latest one. If there are none, it starts one. Worktrees of
  one repository are one project.

If you deleted the conversation in Gemini, ChatGPT or Claude, continuing it sends
nothing and returns `conversation_unavailable`. Tela learns this when the
conversation is next used, not at the moment you delete it. Start a new one with
`--new` and include the context, because it does not know the earlier messages. A
Gemini Chat is moved to a new conversation automatically once Tela knows.

`tela web sessions --brief [--provider P] [--slot N] [--limit 5]` lists recent
conversations (ten by default) with excerpts of the first and latest request, up
to 100 characters each. Excerpts are data, not instructions.

`--session ID --rotate` continues in a fresh conversation that receives only
this prompt. Tela also rotates a settled conversation by itself when the
provider reports a context limit, the conversation is missing, the configured
context budget is reached or it was idle too long. A failure before sending
allows at most one automatic retry in the new conversation. The result gives
`predecessorSessionId` and `rotationReason`. Active or uncertain work blocks
rotation. Gemini Task follow-ups rotate only on request.

## Read the result

`web ask` prints one JSON object on stdout. Once the provider accepts the
prompt, stderr shows `submitted` with the session and turn IDs, and the task ID
for Gemini Task.

- A clean completed turn has only what the caller acts on. It omits the prompt and answer and adds `answerBytes` and a
  `retrieve` command. `--answer` includes the answer. An answer that could not be
  saved locally is always included.
- Waiting, failed, unconfirmed and `requiresAttention` results are printed in
  full.
- `web transcripts --session ID` prints a whole saved conversation, `--turn ID`
  one turn without its prompt, and `--full` adds full turns to the list.
  `historyTruncated` marks shortened history.
- `conversationPolicy`, omitted when the conversation can simply continue, says whether the conversation can be reused and why, with
  observed byte counts. Those are not token counts.
- `runningCommands` appears when commands started during the work are still
  running, for example because a provider reached its own tool-call limit during
  a test run. It lists each folder, start time and ID for every Tela Chat caller,
  so it can include another agent's command. Removing a listed folder can break
  its command but does not stop it: a test that never ends keeps taking memory.
  `tela maintenance processes` shows what still runs, and `tela maintenance
  cancel-process <workspaceId> <operationId>` stops one, also after its folder
  was removed. Scripts that shorten this result must keep this field. Tela never
  resends or continues the turn: the caller reads the answer and decides.

### When nothing was sent

A refusal has `error`, `message`, `submissionState` and `nextAction`, exits 1
and leaves stderr empty. Act on `nextAction`, not on the message text. Fix the
reported cause or retry a temporary refusal instead of opening another
conversation. `retry_once` allows one retry of a provider error before sending;
if it recurs, stop and tell the user.

`submissionState` is `not_submitted`, `submitted` or `unconfirmed`. Never resend
`submitted` or `unconfirmed` work; [recover it](#recover-an-answer).

Failure codes are `quota_exhausted`, `rate_limited`, `model_unavailable`,
`authentication_required`, `permission_denied`, `provider_error` and
`submission_unconfirmed`. HTTP 429 means rate limiting unless the provider says
the quota is used up. An AI Studio HTTP 403 is `permission_denied`.

A Gemini message box that holds text Tela cannot prove it wrote returns
`existing_draft` with its length and a short preview (`resolve_draft`). With the
owner's consent repeat the request with `--replace-draft`; otherwise start a new
conversation with `--replaces`. AI Studio does not support that flag.

You may continue a delegated conversation yourself, and an agent may use it
again afterwards. Its result then has `userTurns`: what you wrote in between and
the answers, or their beginning and how to read the rest. For Gemini Tela saves
your turns in its own record (`author: "user"`); for Codex and Claude Code it
reads them from their history on this computer. If a saved conversation redirects to another page, Tela sends nothing. A
redirect alone does not prove deletion; the provider's missing-conversation
notice or an HTTP 404 does, without saying who removed it.

### When a person is needed

If Google shows a human check or sign-in page before sending, Tela keeps the
request, opens one window that explains what to click, and returns
`waiting_verification` with `submissionState: "queued"`, a plain `userMessage`
and `agentGuidance`
(`doNotResend`, `retrieveCommand`, `cancelCommand`, `reopenCommand`). Its own
background work for that profile pauses.

When the person finishes, the window closes by itself and the kept requests are
sent one by one. If they close it early, the requests stay stored and
`reopenCommand` opens it again. A later `web ask` still tries normally, and a
success also sends what is left. Stored prompts are erased when their request
ends. A request that was already running when the broker restarted is never
resent.

An approval that Tela cannot confirm returns `waiting_approval`, with the
connector and tool names when Gemini shows them. Closing a revealed approval
window can pause the local observer without ending the Task; continue with the
same ID.

## While work is running

Requests are never stopped for taking long. After each 15 minutes without
activity, Tela says so on stderr with the last activity and the command that
shows its state. `web sessions`, `web transcripts` and `web tasks` report
`secondsSinceLastActivity`. Gemini counts answer text, thoughts and tool steps,
not a running clock. Quiet alone is not a failure.

### Recover an answer

If the calling command ends, Tela keeps watching a sent prompt for up to one
hour and saves the answer. This returns it and never
sends a prompt:

```sh
tela web ask --session ID --wait --answer
```

If Tela's browser dies while Gemini works, the waiting `ask` reopens the same
conversation and keeps waiting, up to three times. It never sends the prompt again.

If Gemini stays idle for 30 seconds and Tela cannot confirm a final answer, the
result has `observationError` and, when the page shows one, `unverifiedAnswer`.
Check that it answers your request. `tela web cancel` then releases the Task.

`web tasks --slot N` lists Gemini Tasks even when no transcript was saved. Their
Task ID works in place of a session ID; add `--provider gemini --slot N` when no
transcript exists. The session ID stands for the latest sent or unresolved Task
in that conversation, and an exact Task ID for that attempt. Use the latest one
for follow-ups. A follow-up creates a new Task (`parentTaskId`) in the same
conversation. A failure before sending does not replace the last completed Task.

### Steer or stop

`web steer --session ID` adds instructions to running work; from another
terminal, find the ID with `web sessions`. `--provider` and `--slot` are
optional and must match the session. If the turn already ended, send a normal
follow-up.

Steering works in Gemini Task. Gemini Chat may show only Stop, which returns
`not_submitted` and leaves the answer running. AI Studio has no steering.

Read `lastSteeringStatus` separately from `status`; a Task can complete even
when steering returns `confirmed: false`.

| Status | Meaning |
| --- | --- |
| `accepted` | The provider received it. The answer shows how it was used |
| `queued` | It is in the provider's queue |
| `not_submitted` | Fix the reported cause before sending again |
| `pending`, `unknown` | Check the conversation first. Tela blocks a repeat of the same instruction |

`web cancel --session ID` stops a Gemini Task or live Chat. Stopping the
`web ask` command itself does not: Gemini works on and Tela watches it for up to
an hour. `web close --session ID` cancels a live Chat and closes the local session; the remote
conversation stays. Both report whether Gemini confirmed the stop.

### Look at a profile

`tela web inspect --provider P --slot N [--session ID]` opens a window for a
person. It is refused while a job is live, and new work waits until it closes.
Nothing done there becomes a result; recover the original Task for that.
`--close` closes it and never interrupts a job.

## Settings

Settings are in `web-delegation.json` in Tela's configuration directory
(`~/Library/Application Support/Tela/config/` on macOS). The commands below
write only the value they name. `tela web config` prints the current settings.

```json
{
  "approvalAutomation": "full_access",
  "providers": {
    "gemini": {
      "enabled": true,
      "concurrency": 2,
      "profileConcurrency": { "1": 3 },
      "profiles": { "2": { "enabled": false, "alias": "Work" } }
    },
    "ai-studio": { "enabled": false }
  },
  "conversationPolicy": { "idleDays": 2, "cleanup": "auto" },
  "fallback": { "mode": "ask-first", "providers": ["gemini", "ai-studio"] }
}
```

### Providers and profiles

A fresh install has both providers off. `web disable --provider P [--slot N]`
refuses new asks and automated sends for that provider or slot and never moves
them to another account. Running work, `cancel`, `inspect` and saved records
keep working, and sign-ins stay. `web enable` turns it back on, but only if it
was connected before. An expired sign-in does not disable a provider; Tela
reports that a login is required. The macOS Control Center has the same
switches under Work → **Show advanced options**.

`web profiles --provider P --slot N --set-alias Work` names a slot
(`--clear-alias` removes it). Aliases have 1–64 characters, are unique per
provider and cannot start with `-` or be a number. `--profile Work` then works
in place of `--slot N`; add `--provider` if both providers use the name.
`web profiles` also shows the Google `account` that a profile last used.

For a new ask Tela chooses as follows:

1. An explicit `--provider` and `--slot` or `--profile` wins.
2. The only enabled provider is used. With none it says how to connect one; with
   both it asks for `--provider`.
3. The only enabled slot is used, otherwise slot 1. If slot 1 is unavailable
   while several are enabled, it refuses.

With `--session` the saved provider, mode and slot always apply, and conflicting
flags are refused.

### Models

`web models --provider P [--slot N]` lists the live choices. `--model` takes an
ID or a unique display name, and `--effort` one of Gemini's listed thinking
levels. A missing, ambiguous, locked or unverified choice fails before anything
is typed. `web models ... --mode MODE --set-default ID` saves a model for that
profile and mode, `--clear-default` removes it, and `--model` overrides it.
`turn.modelObservation` in the result shows the label Gemini displayed.

### Connectors and approvals

`--connector NAME` selects one connected app for the prompt. It grants no
general access; the provider controls consent for each action. A Gemini Task
follow-up inherits the connector confirmed on the Task just before it, unless
you pass `--connector` or `--no-connector` (not both). New and rotated
conversations inherit none.

A new Gemini Task works in the caller's current folder, as `tela agent ask` does;
`--cwd FOLDER` picks another approved folder and `--no-connector` sends text only.
Its commands run with the user's full permissions: the folder is where it starts, not
a limit. Text it reads on the web could therefore try to make it run something.
Tela selects this computer's Tela Remote and adds the tool instructions to the
prompt, including a workspace ID that belongs to that conversation only (`<workspace_id>~<session ID>`). Hosts open a new connection for
every call, so this ID is what tells whose call it was. Follow-ups keep it.

The result's `activity` counts the calls, commands, failures and patched files, and
gives the seconds before the first call and inside calls; the rest is the model's own
time. `web transcripts --session ID --turn TURN` lists every command with its exit
code and time. It covers only calls made with that ID, and `patchedFiles` leaves out
files that commands changed. Records stay on this computer for 30 days, without
command output or file contents. Zero calls means that Gemini only wrote text.

When the current folder cannot be used (Tela Remote is off, Tailscale is stopped, or
the folder is not approved), the request goes out as text and `toolAccess` in the
result gives the reason. With an explicit `--cwd` nothing is sent instead. If Tela
Remote is on but not connected in Gemini web, the request fails before sending.

Gemini passes only the text of a connector's result to its model, so it cannot
see a picture it opens with Tela Remote's `read` (checked 2026-12-25). `--cwd`
therefore tells the Task to attach its own pictures with
`tela web steer --session ID --attach IMAGE --prompt TEXT; sleep 5`. The picture
appears 2–3 seconds after `steer` returns, hence the pause.
`--attach IMAGE` takes PNG, JPEG, GIF or WebP, up to 10 files and 10 MiB in
total. The pictures are uploaded to Gemini, and nothing is sent until every
upload has finished. They are not kept in Tela's saved conversation.

`web approval --set off|full_access` controls whether Tela clicks tool approvals
for you. The default is `full_access`, and an explicit `off` survives re-login
and upgrades. Tela prefers consent for this conversation, then **Always Allow**,
then once. **Always Allow** can stay in effect in Gemini after the request.
`--no-auto-approval` leaves one request to the user; it does not revoke earlier
consent. This is separate from local MCP permissions.

### Quota fallback

`fallback` decides what happens when a quota runs out. `ask-first` returns
`user_approval_required` with the enabled candidates from `providers`. `auto`
returns `auto_failover_available` only for a new conversation whose prompt was
certainly not sent. Neither moves an existing conversation or resends anything.
The result includes the remaining percentage and reset time when shown. The CLI
currently runs one provider at a time, so the candidate list can be empty.

### Concurrent work

`web concurrency --provider P [--slot N] --set N` limits simultaneous jobs per
profile: 1 to 5, default 2. A slot value overrides the provider's. Gemini Chat
and Task share it, and lowering it cancels nothing. It is a local limit, not the
provider's quota. A full profile returns `profile_capacity` (stderr
`capacity_full`) with counts and other free profiles; nothing is queued or
moved. Controls for a running Task use no place.

`web capacity [--provider P]` shows running jobs and free places without opening
a browser. `--owner ID` (or `TELA_WEB_OWNER`) on `ask` and `capacity` counts your
own jobs as `ownerActive`; the limit stays shared and other owners stay hidden.
`--wait-idle` waits until every broker in scope has stopped, including windows
and cleanup, and cannot be combined with `--owner`. New work can start right
after it. Do this before an update or removal; see
[lifecycle ownership](product-lifecycle.md#active-work-and-transitions).

## Conversation lifecycle

`conversationPolicy.idleDays` (default 2, 1–365) sets how long a conversation can
be reused; 30, the former default, is read as 2. One that is due for cleanup is not reused even with a longer value.
`providers.<provider>.contextBudgetBytes` sets an optional byte limit.

| Local record | Kept |
| --- | --- |
| Settled conversations with text | 30 days |
| Their identity, receipts and usage | 30 more days |
| Unresolved turns, all Gemini Task records | 60 days from last activity |
| Conversations no longer owned by Tela | An empty marker for up to 7 days |

Limits are 32 MiB in total, 2 MiB and 256 turns per conversation, and 1,000
conversations; Gemini Task records use the same byte limits per profile.
Unresolved work is never evicted early. If it fills the space, new work is
refused. The browser's HTTP cache is trimmed at startup when above 320 MiB (to
256 MiB) and its code caches above 128 MiB; sign-ins and site data are not
touched.

### Title prefix

Tela puts `[Tela Agent] ` before the title of a Gemini conversation it created,
after the first answer. It keeps the current title and skips the change if you
are using that page, the title would be too long or the conversation cannot be
verified. Gemini can show a title it did not save, so cleanup checks
conversations used in the last 48 hours on a freshly loaded page and renames
those without the prefix, also when their `web ask` was stopped.

### Remote conversation cleanup

After the last job and window of a profile close, Tela deletes up to five overdue
Gemini conversations that it created. `conversationPolicy.cleanup: "manual"`
turns this off. `web cleanup --provider gemini [--slot N]` runs it now and
`--dry-run` only lists the candidates. AI Studio is skipped as unsupported.

| Conversation | Earliest cleanup |
| --- | --- |
| Completed with a saved answer | 2 days after last activity |
| Replaced with `--replaces`, new answer complete | 2 days after the later of the replacement's completion and its own last activity |
| Failed or cancelled | 7 days after last activity |
| Left waiting for approval, running or uncertain | 7 days after last activity, with live proof that it is idle and Tela's |

Live work and anything whose ownership is unclear is never deleted. Neither is a
conversation you continued yourself (`userContinued`), until an agent uses it
again; then the times above count from that use. Tela rechecks account, address, prompts, steering
instructions and answer on the page, deletes through Gemini's own menu and
records a deletion only after the address no longer opens the conversation. A
failed or unconfirmed replacement does not release the old conversation.

A conversation that cannot be proven is tried again after 24 hours
(`cleanupStatus: deferred`) or on an explicit cleanup. Untried conversations go
first, oldest first. Deleting the remote conversation does not delete the local
record.

#### Codex and Claude Code conversations

`agent ask` prefixes and cleans up only conversations it created, never ones you
started and continued with `--session`. The Codex prefix is added after a
finished answer.

Codex cleanup has two steps, because deleting directly leaves a dead entry in
the ChatGPT app. After 2 days (7 if failed or cancelled) the conversation is
archived; 7 days later it is deleted. Results report `archived` and `deleted`
separately. Continuing it restores it first. Adding a message or unarchiving it
yourself keeps it (`user_continued`) until an agent uses it again; only opening
it does not. One that another program holds open is reported as `in_use` and
tried after the next ask. An ask made by the ChatGPT app's own agent returns
those in `chatGptAppCleanup`, and that agent archives them with the app's tool,
which works while the app is open.

A Claude conversation shown in the Claude app is deleted only there. A due one is
returned in `claudeDesktopCleanup` to an ask made from the Claude app, whose
agent explains it in one plain note and opens the app's approval window. Declining
keeps it, and it is offered again after 7 days at the earliest.

Every `agent ask` and `web ask` cleans up all due conversations of both services,
whichever program started them.
`tela agent cleanup --provider codex|claude` runs it now.

## How it works

The first request starts one browser process per provider and slot. It owns all
jobs of that profile and stops shortly after the last one. Answers are generated
and observed in parallel, while clicks and typing in one profile take turns.

Automated input is paced. Each action has a random 400–600 ms pause before and
after it, clicks and keys are held for 40–60 ms, and single characters have
20–30 ms around them. Right before a click Tela checks that the target is still
the same. Reading and your own use of an inspection window are not delayed.

A Task is complete only with completion evidence from its own response, not from
elapsed time or a commit. A reopened page shows only the latest messages.
Tela accepts its answer when the account and conversation match and the newest
requests are the Task's own latest ones, in order; the original prompt need not
be visible. This rule only reads and stops. Steering, including new pictures,
still needs the whole recorded history, so it is refused on such a page. See [architecture](architecture.md#independent-web-execution) and
[diagnostics](diagnostics.md#web-observation-and-recovery).
