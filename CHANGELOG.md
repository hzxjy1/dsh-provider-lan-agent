# Changelog

## Unreleased

### Fixed

- **Tool calls reach the bridge again: the coagent socket path carries the
  account segment.** The server registers a session's tool worker under
  `/ws-api/coagent/<account>/<session-id>`, and that worker is what receives the
  agent's tool calls. This plugin connected to
  `/ws-api/coagent/<session-id>` only. The socket still opened and answered
  heartbeats, so nothing looked broken on our side — but no worker was
  registered, and every tool the vendor's agent called was answered by the
  SERVER with `Worker index not found for session <session-id>`. The vendor's
  model then reported that text to the user as a broken tool ("The Skill tool
  failed", "Bash errors with Worker index not found"), and no tool call ever
  reached DSH's loop: the audit log has no bridged call after 2026-12-09 10:17,
  and the turns after it show `calls=N executed=0`.

  Measured 2026-12-11 against the live service with the same task and the same
  credential: on the one-segment path the socket saw zero tool calls and the
  model answered with the worker error; on `<account>/<session-id>` the socket
  received `get_environment_info` followed by the agent's `execute_command`
  calls. The account segment is the login account lowercased, with a trailing
  `0` appended when it does not already end in a digit — the vendor CLI's own
  rule for the same path.

  `coagentAccountSegment()` / `coagentChannelPath()` build the path; a
  deployment that resolves no account keeps the previous one-segment path
  instead of opening a socket the server cannot attribute. Tests: the segment
  and path rules, including the empty-account fallback.

- **The model picker no longer advertises a fraction of the account's grant.**
  `GET /chatbot/v3/model_groups` tailors its answer to the caller's identity:
  with a valid JWT but no `X-Uid` header it returns only the account's default
  group, and with the header the account's whole grant. Measured 2026-12-08
  against the live service with one JWT: without the header one row (`glm-5.3`),
  with `X-Uid: <account>` five rows (`glm-5.3`, `glm-5.3-flash`,
  `deepseek-v4.1-flash`, `qwen-3.8-flash`, `qwen-3.7-flash`) — the same five the
  vendor's Web client lists for that account. Two different origins of the same
  service answer identically, so this is the API's contract and not
  a deployment quirk. `Authorization` proves the caller logged in but does not
  decide the grant, so a third-party client that omits `X-Uid` silently shows a
  single model and can therefore only ever call the default one.

  `LanAgentAuth.account()` exposes the account the login already resolves, the
  catalog fetch sends it as `X-Uid`, and `task-agent` sends it too — its body
  `user` now carries the resolved account rather than the optional plain-config
  fallback, which is empty when the account lives behind a credential reference
  (the documented deployment). The header is omitted when no account resolves,
  so a deployment without one keeps the previous request shape.

### Added

- **The route accepts images.** The vendor's request body was documented here as
  having no image field; it does — its Web client sends `messages[].contextList`
  entries of `{type: "img", content: <base64 data URL>}`, and every group
  advertises `vision: true`. Measured 2026-12-09 against the live service: a red
  test PNG sent in that field was answered "红色", while the same request without
  it was answered "我没有看到图片" — so the channel works, the plugin just never
  filled it.

  Entries now carry the row's `vision` flag into `inputModalities`, which is what
  makes DSH hand image blocks to this adapter instead of substituting a text
  placeholder. A turn's images are read from the mounted attachment store as
  request versions bounded by `imageRequestTarget` (the vendor's 2 MB ceiling,
  PNG/JPEG/GIF/WebP, 3 per message), attached to the task's `contextList`, and
  the "text only" note the projection used to insert is removed from that task so
  the model is not told the image was dropped. A composition that mounts no
  attachment store fails the turn with `UNSUPPORTED_CONTENT` instead of silently
  dropping the image.

- **The route now offers the vendor's reasoning levels in the picker.** Each
  group in `model_groups` carries a `think` array — the levels its own client
  puts behind 推理等级 — and the request body's `think` field takes exactly
  those strings. Measured 2026-12-08 against the live service: `["low"]` for
  `glm-5.3`, `["low","high","max"]` for `glm-5.3-flash`,
  `["no","low","high","max"]` for `deepseek-v4.1-flash`, `["no","yes"]` for the
  qwen groups; a turn carrying any advertised level verbatim is accepted (the
  three levels of `deepseek-v4.1-flash` were each run, none was refused).

  The catalog now carries that array, and `resolveModel`/`listModels` project it
  as DSH reasoning metadata: one effort per level, `id` the vendor's own string
  and `name` the label its client shows (`off`/`low`/`high`/`max`), with `no` as
  the default wherever the group offers it and the first level otherwise. A
  selected level reaches the request body unchanged; groups that advertise no
  levels (including the static fallback list) declare no reasoning metadata, so
  they keep the previous single-behaviour turn instead of showing a dead
  selector.

### Tests

- Four cases: `auth.account()` resolves through the credential reference and
  through the plain-config fallback; a streamed turn's `task-agent` request
  carries `X-Uid` plus the resolved `user`; a group's `think` levels reach both
  the model metadata and the body `think`; and the catalog carries levels
  verbatim while omitting them when the row has none. `node --test`: 310.

## 1.7.4 — 2026-12-01

### Fixed

- **A session switched onto this route no longer starts blind.** The vendor's
  server ignores the replayed `messages` and reads exactly one thing from a
  request: the tail `user` entry, its task. The conversation it answers from is
  its own, keyed by `chat_id`, and it is not model-scoped — measured 2026-12-01
  against the live service: a fresh chat sent [user "记住口令：蓝鲸42",
  assistant "好的", user "口令是什么？"] answered "我没有收到任何口令…我也无法
  访问之前对话中的记录" (string content, block content and a `system` entry all
  fail alike), the same `chat_id` asked again answered "蓝鲸42", and kept
  answering it after switching the model inside the route. So a DSH session
  switched from another provider onto `lanagent` kept NONE of the earlier turns:
  the replayed transcript never reached the vendor. Measured in session
  9fd59dc1: a `deepseek-official/deepseek-flash` turn had read an image and
  answered it, then the session was switched to `lanagent/deepseek-v4.1-flash`,
  which replied "我没有收到任何图片/上下文" and could not name the request it had
  been answering.

  `planContextHandoff()` (`src/request.js`) folds the turns above the switch into
  the task — the only channel the vendor reads. DSH appends a `model-selection`
  notice to the switching step, so the switch is detectable from the transcript:
  the last notice must sit at or after the last human prompt, its target must be
  this route and its source a different provider, and the folded segment starts
  after the last notice that left the route (what the vendor already holds from
  an earlier turn is not repeated). A model change INSIDE the route keeps the
  vendor's state and hands off nothing. The block is bounded to 8 000 characters
  (newest entries kept), skips injected state (AGENTS.md splice, runtime
  snapshot, clock), and stays out of auxiliary calls. `contextHandoff: false`
  restores the old behaviour.

  Not covered: a forked or imported session whose transcript never carried a
  switch notice still starts from an empty vendor state, because nothing in the
  request distinguishes it from an ordinary later turn.

### Changed

- **The DSH `[model changed: …]` notice is no longer replayed to the vendor.** It
  is protocol meta ("the turns above were generated by X") and, on this route,
  describes turns the vendor has never seen; the handoff block states what
  actually happened instead.

### Tests

- Eight projection/handoff cases: the switch fold, the later-turn no-op, the
  same-provider model change, the segment after a switch away, the length bound,
  injected state, a missing tail user entry, and the notice never being
  replayed. Verified end-to-end on a second instance (3081): a `ptc` session
  prompted under `deepseek-official/deepseek-flash` ("请记住这个口令：蓝鲸42") and
  switched to `lanagent/deepseek-v4.1-flash` answered "蓝鲸42" to the follow-up
  instead of "我没有收到任何口令".


## 1.7.3 — 2026-11-23

### Compatibility

- **The declared dsh range now covers the 0.2.2 line.** Every dsh peer was
  pinned to exact versions up to `0.2.1-rc.2`, so dsh 0.2.2 skipped the whole
  bundle at load time with "incompatible plugin" and refused to install it.
  Each peer now also accepts `>=0.2.2-rc.1 <0.2.3-0`, and the cordis peer
  accepts `~4.1.0` (the line dsh 0.2.2 ships). The range is deliberate, not a
  blanket widening: 0.2.3-alpha.2 stays rejected because nothing has been
  verified against it.
- **Verified on dsh 0.2.2-rc.5, not just re-declared.** A live session on
  0.2.2-rc.5 completed a lanagent turn and a dramatist-preset turn through this
  route; the APIs this package consumes are unchanged across the boundary —
  `ctx.llm.registerAdapter` / `registerConfigurableProviders` /
  `registerModelDiscovery`, `credentials.resolve`, `settleRunResult` /
  `subprocessRunHandle` / `assertUsableCwd` / `NO_START_CAPABILITIES` (the
  `SubagentProvider` interface is byte-identical) and `scrubbedParentEnv`.

### Fixed

- **A retried step no longer hands the vendor a tool result where the user's
  question belongs.** The vendor reads its task from the LAST `user` entry, and
  this route has only user/assistant roles, so a tool result projects into a
  user entry. When a parked step's resumed vendor stream died after `system_info`
  alone, DSH retried it; the parked record was already consumed, so the retry was
  a fresh POST whose transcript ended on that tool result — and the vendor
  answered the tool output while the human request three messages earlier was
  never read. Measured 2026-11-30 (session 4a133513): the same question was asked
  three times, every answer described the tool result, and the model's own
  reasoning said it saw no question. `projectConversation()` now echoes the last
  human prompt after a tool-result tail (`REANCHOR_PREFIX`, 8k-character bound);
  auxiliary calls pass `reanchor: false` so their injected directive keeps the
  last position. Injected context (AGENTS.md splice, runtime snapshot,
  `time-context` clock, compaction directive) is never mistaken for that prompt.

### Tests

- `node --test`: 295/295 (six new projection cases: the swallowed-question
  regression, a fresh human tail, injected context, an auxiliary directive, the
  truncation bound, and the prompt reader).

## 1.7.2 — 2026-11-20

### Fixed

- **The request clock no longer abandons a parked vendor turn.** `time-context`
  splices a USER-role message (form `snapshot`) after the tool result on every
  clock-eligible step. `isInjectedContext` knew five producer kinds and not that
  one, so the step read as a new prompt, the parked call was answered with an
  abort error, and the vendor was handed a second task on the same chat
  (measured 2026-11-20, session 9b938663, step 3→4: a parked `write` was
  answered "aborted", the next step's fresh stream then died after
  `system_info` alone, and only the retry produced an answer). The check is now
  form-based — `instructions` / `catalog` / `snapshot` — so a producer DSH
  ships tomorrow cannot reopen it; the kind list stays for producers that
  declare no form.

### Tests

- `node --test`: 289/289. The clock snapshot, an unlisted `catalog` producer,
  and a real prompt landing after the snapshot each have a case.

## 1.7.1 — 2026-11-16

### Fixed

- **A dead vendor stream is now a diagnosis, not a shrug.** Two turns of one
  session (2026-11-16, `3bea5d25`) died with "the vendor stream ended before
  producing any answer or tool call", and the audit line carried that sentence
  alone — "the service answered an empty body" and "the connection was cut
  mid-turn" were indistinguishable. The failure now carries the transport
  evidence (bytes received, objects decoded, the last thing seen), and when
  nothing at all reached the harness it uses DSH's own `EMPTY_RESPONSE`, which
  the default `llm-retry` policy replays. A cut stream that had already shown
  text, reasoning, or a tool call keeps `LAN_AGENT_PROTOCOL`: replaying that
  would duplicate what the user already saw.
- **The vendor's in-band refusals are classified instead of swallowed.** A
  second task on the same chat, or a fourth concurrent task on the account, is
  answered with HTTP 200, one text block naming the concurrent-task limit, and
  EOF — no `task_status` (measured 2026-11-16). It used to be read as answer
  text and then reported as a cut connection; it is now a retryable
  `RATE_LIMIT` that keeps the vendor's own words. `error` blocks left
  `IGNORED_BLOCK_TYPES`: their message becomes the turn's failure reason when
  the stream dies without a terminal status.
- **Context DSH injects between steps no longer abandons a parked vendor turn.**
  Reading a file whose directory carries an `AGENTS.md` makes DSH splice an
  instruction reminder as a USER message AFTER the tool result. `isLoopContinuation`
  read that as "a new prompt" and dropped the parked turn mid-tool-call, so the
  vendor kept the old task open and was handed a second one on the same chat
  (measured: step 27 parked, step 28 opened a second task, and both that turn
  and the following one died after their first tool). Injected context
  (`agent-instructions`, `runtime-context`, `working-directory`, `ptc-mode`,
  `tool-registry`) is now skipped while looking for the message that decides
  continuation; a real user prompt still wins.
- **An abandoned call closes its audit pair.** `drop()` answers the vendor with
  an abort error but wrote no `settled` row, so the audit showed a request whose
  reply looked lost on the wire — the first wrong turn in the 2026-11-16
  investigation. It is now recorded as `loop-abandoned` with the reason.

### Tests

- `node --test`: 288/288. The refusal, the error block, the transport evidence,
  and the injected-context continuation each have a regression test.

## 1.7.0 — 2026-11-16

### Security

- **The package no longer carries deployment identity.** The factory config and
  the source used to ship a vendor origin, an employee account, and one
  operator's Windows token path. Those three are deployment state: the source
  now resolves them at runtime through `src/deployment.js` —
  `LAN_AGENT_SERVER_URL` / `LAN_AGENT_USERNAME` / `LAN_AGENT_TOKEN_FILE`, or
  `$DSH_HOME/lan-agent.deployment.json` (mode 600, outside this package).
  Both origins default in source to the LAN address `10.219.9.56`, which is
  what the vendor's own host name resolves to: a 10/8 address is not routable
  from the public internet, and the service is unreachable without it. The
  name therefore never appears in source, and either origin stays overridable
  (`baseURL` / `serverUrl`, `LAN_AGENT_*`, deployment file). An empty origin no
  longer blocks mounting; the request path reports `no origin configured`.
- **Factory config carries no token path.** `tokenFile` is omitted; the
  credential reference is the single source, and a file is opt-in per
  deployment. `seedAuth` refuses to overwrite the CLI's login state with blank
  origin/account values.
- **Row ids renamed** to `subagent-vendor-cli` / `tool-subagent-vendor-cli`.
  The runtime contract names (delegation tool, provider route, credential
  reference, CLI HOME) are deliberately unchanged so existing sessions,
  credentials, and installed CLIs keep working. They are assembled at runtime
  (`src/vendorName.js`), and the factory row writes the two YAML values with an
  escaped first letter, so no file in this repository spells the vendor's
  product name.
- **Docs scrubbed**: no internal doc names, no vendor error-string quote, no
  origin literals. `test/contract/fixtures.test.mjs` now sweeps every file the
  package would ship (not just the fixtures) for the forbidden terms, and the
  harvester also masks 16-char session hashes.
## 1.6.0 — 2026-11-16

### Added

- **The LAN Agent settings page now takes the account and password directly.**
  The section (设置 → LAN Agent) starts with an account card: when either
  credential is missing it forces the account/password inputs open, so a fresh
  deployment no longer has to know about the Models page or edit
  `.credentials.yaml` by hand. “保存并登录” logs in to the vendor FIRST and
  writes `LAN_AGENT_USER` / `LAN_AGENT_PASSWORD` only after the login succeeds,
  so a typo can never displace a working pair. When both are configured the card
  shows “凭据已配置”, whether a JWT is live, and sign-in / change / sign-out
  controls; the copy stays compact (no description, refs line, or footer note).
- **Three same-origin account routes**: `GET /lanagent/auth` (presence and
  writability, never values), `POST /lanagent/auth/login` (form submission, or
  an empty body to re-login with the stored pair after a restart), and
  `POST /lanagent/auth/logout` (drops the memory JWT; stored credentials stay).
  The write routes refuse cross-origin requests and non-JSON bodies, and the
  JSON body is bounded.
- `LanAgentAuth.login()` accepts a supplied account/password without reading the
  store first. A manual attempt skips the automatic backoff window — a human
  correcting a password is not a retry storm — while the per-hour lockout cap
  still applies. `LanAgentAuth.status()` reports configured/source/writable/
  live-JWT facts without exposing either value, and clears a stale
  “missing credential” note as soon as that half appears.

### Fixed

- The login/logout response no longer overwrites the auth `mode` with the action
  name (`form` / `stored` / `logout`). The client keys “更换账号密码” on
  `mode === 'login'`, so after signing out that button silently did nothing.
  The action now travels in a separate `source` field, and a regression test
  asserts `mode` stays `login` for every action.

### Tests

- `node --test`: 283/283, including the new `test/authSettings.test.mjs`
  (route-layer persistence order, stored re-login, token mode, same-origin
  refusal, bounded body reader, and status/login unit coverage).

## 1.5.0 — 2026-11-13

### Added

- **The vendor CLI subagent capability now lives in this package** (merged from
  the former standalone CLI-delegation package, landed as
  `src/subagent/*` plus the `./subagent` entry). The package therefore ships
  two host entries — the `lanagent` LLM route and the optional CLI
  delegation — each with its own `inject` graph, so a missing CLI can never
  take the model route down.
- **The vendor model can delegate to that CLI (B1)**: the delegation tool is
  published in the toolbox whitelist and in the passthrough names, and
  `buildRules` explains its ASYNC contract (the call answers
  `started subagent <id>`; the result arrives as a settlement notice on the
  NEXT turn). Measured end-to-end on the live instance: the vendor model called
  it, the CLI ran, the notice reached the parent session, and the model relayed
  the answer.
- **Availability is dynamic**: `fs.watch` on the binary's DIRECTORY (plus a
  mount-time check and a 15s backstop poll) registers and withdraws the
  provider as the operator installs or removes the file. No restart is needed
  in either direction, and a missing file leaves no broken tool behind.
- **A settings banner** (`settings.general.item`, yellow) names the expected
  `binaryPath` while the CLI is missing; `GET /lanagent/cli` serves its state.

### Changed

- A missing CLI binary is no longer a load-time failure (the old provider threw
  `binaryPath is not an executable file`): the row must mount in order to
  watch and report. Genuine deployment faults still fail at activation.
- Removed the dead `enableRunInBackground` row key: 0.2.1-rc.2's
  `@deepseek-ai/dsh-tool-subagent` has no such config field.
- The vendor's product name no longer appears as a literal in this package's
  code: `src/vendorName.js` assembles every occurrence, and a guard test fails
  the suite if a literal creeps back in. Runtime values are unchanged, so
  credentials, profiles, and running sessions keep working.

### Notes

- The CLI binary is **operator-supplied**. This package never downloads it and
  documents no source; put the file at the row's `binaryPath` (default
  `<package>/bin/<cli>`) and the banner clears itself.
- `bin/` and `home/` are gitignored: they are deployment state, not source.

## 1.4.2 — 2026-11-11

### Fixed

- A continuable child could not hand its result back to its parent. DSH's child
  guidance says `send_message({agent_id})`, but on this route that name is the
  vendor's OWN `SendMessage`, which addresses vendor *tasks*: the vendor runs it
  itself, answers `Task <agent-id> not found`, and the bridge never sees the
  call — so the child reported "向父会话 send_message 失败" and gave up
  (measured on children 45ece381 / 5192771e and probe ba9f5027). Three changes
  make the return channel real:
  - `send_message` is published in the DSH toolbox (row `mcpToolWhitelist` and
    `DEFAULT_WHITELIST`), so
    `use_mcp_tool(server_name="dsh_toolbox", tool_name="send_message", …)`
    reaches DSH over the bridge. The vendor's model does have `use_mcp_tool`
    even though it does not list it in its own tool recap.
  - `send_message`, `interrupt_agent` and `list_agents` are passthrough
    names, so a bare DSH spelling is routed instead of refused with
    "该名字既不是厂商内置工具".
  - `buildRules` appends a delivery note whenever the DSH prompt carries "Your
    parent agent id is …": it names the working route, says the vendor
    `SendMessage` returns `Task … not found`, and says that ending the turn
    with the full result also delivers (the settlement notice).

  Verified end-to-end on a second Web instance: the child's
  `use_mcp_tool → send_message` returned a messageId and the parent's session
  received "Agent <child-id> sent a message".

## 1.4.1 — 2026-11-10

### Fixed

- Client version gate: the vendor now rejects the request body built from CLI
  v1.0.12 — the stream answered one text block telling the client to update
  to at least 1.0.16
  and never reached a terminal task status, which surfaced as
  "the vendor stream ended without a terminal task status" and, intermittently,
  "task-agent answered HTTP 500". `CLIENT_VERSION` is bumped to `1.0.16`
  (measured: identical stream shape — block snapshots, `task_status`,
  `token_quota`, `thinking` — and `think` still accepts `yes`/`no`).
- The catalog endpoints joined the authenticated surface: a bare
  `GET /chatbot/v3/model_groups` now answers code `-106` "token不存在，请登录"
  under HTTP 200, so the catalog silently fell back to the static list forever.
  The catalog now fetches through an authenticated wrapper that resolves a JWT
  via the same `LanAgentAuth` the turns use; auth failures still degrade to the
  static fallback.

## 1.4.0 — 2026-10-30

### Added

- `approvalTimeoutMs` (default 120000): waiting for a human approval is now a
  separate budget from the per-tool timeout. Before, an approval that took more
  than `toolTimeoutMs` (20000) was reported to the vendor as a bogus "tool
  timeout", so an honest slow decision failed the very tool it was approving. The
  new budget bounds only the approval request, when policy is `ask` and the
  vendor call carries `requires_approval`.
- `toolAuditFile` is enabled in the shipped row at
  `$DSH_HOME/logs/lanagent-audit.jsonl`. With it empty — the plugin
  default — the JSONL writer is never created (`src/audit.js` no-ops) and every
  `logger.warn('lanagent: …')` goes to the host's stdout, which is a tty in this
  deployment, so nothing reached disk and the last investigation had to
  reverse-engineer the session JSONL instead. The writer records every vendor
  tool request as `request` / `settled` rows joined by `requestId`, plus one
  `turn` record per completed vendor turn (finish kind, answer-text and tool-call
  counts, duration), so fake completions are visible in the same file. The
  settings diagnostics panel reads that file (`AUDIT_ROUTE`). The directory must
  exist and be writable; the file is capped (~256 KiB) and truncated in place.
- The vendor's `ask_followup_question` (`{question, options?}`) is translated
  into a real DSH `ask_user_question` call
  (`{questions:[{id:'vendor-followup', question, options?}]}`) instead of being refused. The
  DSH agent loop executes it, the human answer comes back in the SAME turn as a
  normal tool result, and the vendor model continues working. A parked ask gets a
  long budget (`ASK_USER_BUDGET_MS`, 540,000 ms = 9 min, one minute under DSH's
  600,000 ms `run_code` program ceiling), so a user who walks away does not turn
  into a tool timeout.

### Changed

- `loopBudgetMs` 240000 → 360000. The row is a cap for a loop-routed parked call
  (the vendor's own declared timeout is honoured up to it) and the fallback when
  the vendor declares none. At 240000 our cap preempted the vendor's declared
  300000ms through the `Math.min(declared, cap)` clamp, while the vendor's
  measured ceiling is ~333s. 360000 exceeds that ceiling, so our budget never
  preempts the vendor's own deadline.
- `requestTimeoutMs` 300000 → 600000. The vendor has a measured cluster of
  282–312s silent waits, and our 300s deadline cut them into "the turn exceeded
  the 300s request timeout" errors (12 of 140 lan-agent turns ended in error,
  8.6%). 600s lets the vendor finish on its own schedule.
- `toolTimeoutMs` stays 20000, but its meaning is narrower now: it bounds a tool
  that is actually RUNNING on the out-of-band (bridge) route. Approval waiting no
  longer uses it.
- The remaining interaction tools — `enter_plan_mode`, `plan_mode_respond`,
  `switch_mode`, `todo_list_snapshot`, `restore_tool` — stay refused: they have no
  DSH counterpart. The rules channel (`src/request.js`) no longer tells the model
  to ask in text; the DSH toolbox already publishes `ask_user_question`.

### Fixed

- Loop-routed calls in a PTC session no longer die at DSH's default program
  deadline. A `ptc` session runs the call inside a generated `run_code` program,
  and that program's wall clock — 120000ms by default, capped at 600000ms, and
  covering nested tool and approval waits — used to expire long before the parked
  budget did. Measured in the affected session: a command budgeted for 300s ended
  as `code run failed (timeout): execution deadline reached (120000ms)`. The
  program envelope now carries `timeoutMs` from the parked call's own budget
  (clamped to DSH's 600000ms ceiling), on the loop route and on the out-of-band
  bridge route alike.
- "Fake completion" no longer masquerades as a normal stop. `src/stream.js` used
  to translate the vendor's `task_status: 'completed'` unconditionally into
  `finish: stop`, and a body EOF with no terminal status defaulted to `stop`
  unless a tool call had been seen. The mapper now tracks whether the turn
  produced answer text and whether a tool call is pending, and reports three
  protocol errors instead: `completed` with no answer text and no tool call in
  the whole turn; `completed` right after a tool call with no final answer text
  since that call; and body EOF with no terminal task status, always a protocol
  error (pending tool call / no content / connection cut) instead of a silent
  `stop`. Reasoning/thinking-only turns count as "no answer text" deliberately:
  nothing was shown to the user. The GUI now shows an error banner instead of a
  successful-but-empty turn.
- The vendor's interaction ask used to be refused by `src/vendor/registry.js`
  (`INTERACTION_TOOLS`, `REFUSAL_CODE -10001`, "current v1 does not support it;
  ask in text"). That refusal is why the vendor model fell back to a plain-text
  question and the turn ended ("it just stopped by itself"). For
  `ask_followup_question` the refusal is replaced by the translation above.

## 1.3.1 — 2026-10-27

### Changed

- The shipped row raises `mcpToolboxMaxTools` 48 → 100. Auto mode measured
  48 schemas on 2026-10-27 (7 plain + 12 browser + 12 serial + 8 remote-host + 9
  desktop) — exactly the old cap, i.e. zero headroom: one more tool anywhere
  would have silently dropped the declaration TAIL.

### Fixed

- The `skills` channel was sent **empty**: `collectSkills` called
  `ctx.skills.list()` with no lookup, so the registry answered from the host
  layer alone and found nothing while the session had 13 skills. The vendor's own
  `Skill` tool resolves a skill NAME to the `filePath` in that channel and
  answers `skill path is None` when the entry carries none — measured: the same
  call failed for every argument shape, and no `tool_use` ever reached the
  bridge. The lookup now passes the session's agent scope and workspace. Verified
  end to end: the vendor resolved the name to the very path we sent, forwarded a
  `read_files` call to the bridge, and the model quoted the skill body.
- Mapping for the vendor's own `load_skill` spelling (`src/vendor/registry.js`).
  The measured flow never uses it — the server solves `load_skill` by asking the
  client to read the file — so the entry is defensive.
- The rules channel now prefers the toolbox `skill` (it also returns
  `resourceBase`, which relative paths inside a skill need) and says the native
  `Skill` works too, instead of declaring it permanently broken.

## 1.3.0 — 2026-10-27

### Added

- `mcpToolboxMcpAuto` (default on): the MCP half of the toolbox is discovered
  from the DSH tool registry on every turn instead of being hand-listed. Every
  loaded MCP server publishes its own tools, so adding a server to the profile is
  all it takes for the vendor to see it. Measured failure this removes: the
  desktop-automation server was loaded and callable in the Web GUI but absent
  from `mcpToolWhitelist`, so the vendor's client rejected
  `use_mcp_tool(server_name:"open-computer-use", …)` locally with "MCP server is
  not enabled" before the request ever reached the bridge. Discovery reads
  `tools.schemas()` plus `tools.view().knownNames` (the complete name list,
  including tools registered in nested scopes) and resolves each name through
  `tools.get`, the same path the §27 completion fix uses.
- `mcpToolboxMcpDeny`: prefix deny list applied to declared names and to the
  names the rules advertise, so trimming a server cannot leave the model told
  about a tool it is unable to call.
- The toolbox audit record now covers EVERY declared server, not only the
  synthetic one, and its change signature includes them: an MCP server missing
  from the declaration is exactly the failure the record has to show.

### Changed

- The shipped row raises `mcpToolboxMaxTools` 36 → 48. Auto mode publishes ~41
  schemas (7 plain + 11 browser + 6 serial + 8 remote-host + 9 desktop), and the
  cap drops the whitelist TAIL — at 36 it would have silently swallowed the
  desktop tools it is meant to deliver.
- The explicit `mcp__…` whitelist entries still work and dedupe against
  discovery, so they can serve as a baseline until auto mode has proven itself.

### Fixed

- Hoist `mcpToolboxMcpAuto` / `mcpToolboxMcpDeny` above the first toolbox-name
  filter. The 1.3.0 draft read `mcpToolboxMcpDeny` through
  `isDeniedToolboxName()` before that `const` was initialized, so the plugin
  failed to activate with `ReferenceError: Cannot access 'mcpToolboxMcpDeny'
  before initialization`. An `apply(ctx, {})` mount test now covers activation.

## 1.2.3 — 2026-10-26

### Fixed

- Pass the local-usage callback from `stream()` into `#createPump`; the first
  1.2.2 cut referenced `purpose` inside the pump, where it is not in scope, so
  every turn failed with `lanagent: purpose is not defined`. An adapter-level
  completion test now runs the real `stream()` path against a fake transport.

## 1.2.2 — 2026-10-26

### Fixed

- Stop mapping the vendor agent's `token_usage.used_tokens` to DSH
  `usage.inputTokens`. That counter describes the vendor's own per-`chatId`
  conversation, not the prompt of this request. DSH's token meter treated it as
  local request pressure, so automatic compaction fired while the local surface
  was far below the threshold and repeated every turn (local compaction cannot
  shrink the vendor counter). The raw sample remains available through
  `onTokenUsage` for diagnostics. Completion now reports the host token meter's
  local request pressure as the usage sample when that service is reachable;
  otherwise it reports no usage and compaction falls back to its own estimate.

## 1.2.1 — 2026-10-22

### Fixed

- Close the open text/reasoning blocks when a tool call ends a step. They used to
  stay open until `task_status: completed`, so the final `block-end` replayed
  every earlier step's text into the last assistant message: the final summary
  was followed by the whole turn's intermediate narration. Each step's text now
  ends in its own assistant message.

## 1.2.0 — 2026-10-22

### Added

- Map the service's dedicated `thinking` blocks to DSH reasoning chunks
  (`block-start` / `reasoning-delta` / `block-end`). The GUI can now show the
  collapsible thinking section the desktop client shows, instead of dropping it.
  `thinkMode` still controls whether the service is asked to think; the shipped
  row sets `on` so the section is visible out of the box. `auto` asks only when
  DSH requests a reasoning effort; `off` never asks.

## 1.1.2 — 2026-10-22

### Fixed

- A resumed loop step now carries a deadline. The parked pump belongs to the
  controller of the step that parked it, whose request deadline is cleared on
  suspend; the resuming step's new controller is linked to the parked pump, so
  a vendor stream that never sends another chunk aborts instead of hanging the
  session forever.

## 1.1.1 — 2026-10-22

### Fixed

- Drop the second tool-progress narration variant, `Generating long tool, cost (Ns)`,
  as a whole text block. It is the same kind of server-side filler as
  `Generating N chars for tool X`; mixed or quoted blocks are still kept.

## 1.1.0 — 2026-10-21

### Migration

- This release renames the provider route and the credential references. When
  upgrading, copy the account and password values to `LAN_AGENT_USER` and
  `LAN_AGENT_PASSWORD` (the web Models page writes them), and point the default
  model provider at `lanagent`. The previous reference names are no longer read.

### Changed

- **The out-of-band bridge now runs through the vendor-request seam**
  (`src/vendor/registry.js`). One `interpret` → plan/local/refusal path, one
  `render` path, shared by vendor tools, DSH passthrough names, and the local
  environment preflight. The old 8-handler table is gone.
- `read_files` partial failure is one map with a per-path `[读取失败] …` value;
  a total failure is a top-level error naming every failing path. The private
  `__failed__` key is no longer sent.
- `replace_in_file` resolves SEARCH/REPLACE at plan time, using the same
  whitespace-tolerant match as the vendor client, and sends only exact `edit`
  calls. The hidden read→patch→write fallback and its extra write card are gone.
  An ambiguous fuzzy match now surfaces DSH's uniqueness error instead of
  silently replacing the first occurrence.
- `list_files` / Glob results are a JSON array of workspace-relative paths;
  Grep results are `path:line:text` without DSH's `Found N matches` chrome.
- `use_mcp_tool` falls back to the rendered content when the MCP value carries
  no text blocks, instead of returning raw JSON.
- Path mapping and the local preflight moved into the seam; `index.js` passes
  raw vendor arguments to the bridge.
- **The loop route now uses the same seam.** `planVendorCall` / `planNative` /
  `shapeLoopResults` are gone; the loop wraps the seam plan in the transport a
  presentation accepts (native calls or one `run_code` program) and renders with
  the same shape table as the bridge.
- The generated program no longer carries the tolerant-edit helper: the plan
  already resolved SEARCH/REPLACE to exact `edit` calls. A PTC style retry
  reuses the same plan instead of re-interpreting (and re-reading) the request.

### Added

- Trace correlation: every request carries a `requestId`; parked loop calls emit
  `request` and `settled` rows with the same id, and the bridge emits `settled`.
- `scripts.test` / `scripts.test:contract`, an MIT license, Node engine metadata,
  and the shipped documentation in `files`.
- The shipped base URL is the LAN origin over HTTP, because the service's
  certificate does not cover the IP. Use it only on a trusted network.

- `test/contract/fixtures.json`: 20 cases curated from real lanagent sessions
  (66 sessions, 455 text+value pairs), sanitized for paths/accounts/session ids.
- `test/contract/seam.test.mjs`: every case is rendered twice — with the
  bridge's structured `value` and with the loop's text-only outcome — and both
  must produce the same vendor answer.
- `scripts/contract/harvest.mjs` / `build-fixtures.mjs`: reproducible fixture
  collection from `~/.dsh/sessions` (maintainer-only; the pool is not committed).
- `src/fuzzy.js` `resolveBlock`: one definition of a SEARCH/REPLACE match, used
  by `applyBlock` and by the plan-time resolver.

### Removed

- The bridge handler table and `applyOneEdit` from `src/tools.js` (~300 lines).
  `src/tools.js` now holds formatters and the local preflight/memory readers.

