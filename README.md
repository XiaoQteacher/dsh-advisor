<p align="center">
  <img src="./assets/banner.svg" alt="DSH Advisor — Independent Reviewer Intelligence" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/XiaoQteacher/dsh-advisor"><img alt="version" src="https://img.shields.io/badge/version-0.1.0-1D6FA5?style=flat-square" /></a>
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.3.0--rc.2%2B-7C3AED?style=flat-square" />
  <img alt="tests" src="https://img.shields.io/badge/tests-142%20passed-059669?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square" />
  <a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" /></a>
</p>

> **An independent reviewer model on call for DeepSeek Harness.** Call the zero-parameter `consult_advisor` tool and your session evidence is projected, scrubbed, budgeted and forwarded to a separate reviewer that has **no tools** — returning written second opinions that **never block your main loop**.

**Contents** · [Positioning](#positioning) · [Core Highlights](#core-highlights) · [Architecture](#architecture) · [Consultation Lifecycle](#consultation-lifecycle) · [Routing and Security](#routing-and-security) · [Quick Start](#quick-start) · [Configuration](#configuration) · [Engineering Verification](#engineering-verification) · [Operations and Limits](#operations-and-limits) · [License](#license)

---

## Positioning

Autonomous coding agents are most dangerous when they are **confidently wrong**. Left to self-evaluate, a single model loop compounds three structural biases:

1. **Self-confirmation bias** — the model grades its own summary instead of the primary evidence.
2. **Path dependency** — once committed to an approach, new tool outputs are interpreted to defend it.
3. **Completion hallucination** — "looks done" replaces verification under long context and compaction.

`dsh-advisor` introduces a **decoupled review channel** inspired by MiniMax Code's advisor semantics. The reviewer receives an objective transcript snapshot and returns text-only advice. It cannot read files, run commands or modify code — **judgment stays with the agent, and responsibility never leaves the main loop**.

<p align="center">
  <img src="./assets/overview-comparison.svg" alt="Closed self-review loop versus independent advisor loop" width="100%" />
</p>
<p align="center"><sub>Figure 1 — From a closed self-feedback loop to an evidence-forwarding review channel with a tool-less, non-blocking reviewer.</sub></p>

---

## Core Highlights

| Highlight | What it guarantees |
|---|---|
| **Zero-parameter invocation** | The model calls `consult_advisor()` with no arguments; context capture is automatic from the session's append-only event log. |
| **Whole-log + PTC fidelity** | Sees pre-compaction history plus explicit compaction summaries, expands `tool/ptc-dispatch` inner `run_code` calls and errors, and folds prior advisor outputs to prevent self-anchoring. |
| **Decoupled reviewer route** | Point reviewer at a stronger model, a higher `reasoningEffort`, or an entirely different provider; gracefully falls back to the session model when unconfigured. |
| **Non-blocking by design** | Expected timeouts, cancellations, auth failures, context overflows and empty replies return canonical `{ ok: false, error, hint, meta }` values — the plugin never turns them into `isError`. |
| **Prompt-injection hardening** | `<transcript>` fence with tag neutralization, an invariant safety contract appended after any custom prompt, and a reviewer model with zero tool authority. |
| **Cost & resource discipline** | Linear-time secret redaction, per-session in-flight call coalescing, streaming `maxAdviceChars` early abort, and clean Cordis effect disposal on unload or hot reload. |

Human operators also get a companion `/advisor [question]` command whose result is shown to the user without altering model context (`recordInput: false`).

---

## Architecture

The plugin separates a thin Cordis integration layer from a pure, dependency-light deterministic core. Only `defineTool` and Schemastery's `Schema` are imported at runtime; everything else crosses narrow structural interfaces.

<p align="center">
  <img src="./assets/architecture.svg" alt="dsh-advisor layered architecture" width="100%" />
</p>
<p align="center"><sub>Figure 2 — Layered design: Cordis adapter → orchestration engine → pure core modules, backed by the session log and an isolated reviewer LLM stream.</sub></p>

| Module | Responsibility |
|---|---|
| `src/index.ts` | Cordis lifecycle registration (`tools`, `systemPrompt`, `ctx.inject(['commands'])`), presentation cards and canonical output schema |
| `src/advisor.ts` | Bounded session snapshot, route coordination, in-flight coalescing, deadline propagation and canonical `AdvisorValue` assembly |
| `src/reviewer.ts` | Streaming LLM consumption (`text-delta` / `block-end` text, usage, finish reason), linked cancellation, `Promise.race` guards and tag neutralization |
| `src/transcript.ts` | Official event projection, PTC dispatch expansion, per-entry caps, budget selection and single-pass statistics |
| `src/redact.ts` | Linear PEM block pairing plus ordered credential pattern rules (quoted/escaped values, JWT, Bearer, URL userinfo, provider key shapes) |
| `src/route.ts` | Five-level reviewer route resolution with typed `source` labels and safe fallbacks |
| `src/prompts.ts` | Reviewer system contract, guidance text, JSON output schema, continuation hints and value rendering |
| `src/config.ts` / `src/types.ts` | Schemastery schema, defaults, runtime validation and lossless metadata compaction |

**Why the raw append-only log instead of `deriveMessages()`?** The model-visible surface intentionally hides messages shadowed by compaction. The advisor reads the raw log so pre-compaction evidence remains auditable and labels replacement summaries explicitly; the budget then prioritizes the earliest task plus the newest progress so ancient noise does not crowd out current state.

---

## Consultation Lifecycle

Every consultation follows six guarded stages and terminates in one of two structured outcomes.

<p align="center">
  <img src="./assets/consultation-flow.svg" alt="Six guarded stages of an advisor consultation" width="100%" />
</p>
<p align="center"><sub>Figure 3 — End-to-end guarded pipeline with per-stage guard rails and the two canonical outcomes returned to the main agent.</sub></p>

- **Bounded context snapshot** — `readEvents()` is wrapped in a timer and caller-signal race, so even a stalled log read resolves cleanly as `TIMEOUT` or `ABORTED`. A snapshot captured at call start never changes under concurrent appends.
- **Head + tail budget, never collapsed** — Per-entry caps apply after credential scrubbing. When over budget, the builder keeps the earliest task anchor plus newest non-anchor entries collected from the end, backfilling earlier context if the anchor sits late or no human `user` entry exists.
- **Streaming budget & deadline** — Remaining consultation time bounds the model stream; once collected text reaches `maxAdviceChars`, generation is aborted early and the partial advice is returned with `adviceTruncated: true` rather than burning tokens to completion.
- **Two surfaces, two contracts** — The model tool returns plain text (`Advisor advice:` or `Advisor unavailable (<CODE>)`) wrapped around canonical JSON; `/advisor` returns human-visible command results and never steers or wakes the model.

---

## Routing and Security

Reviewer routing and prompt safety are independent concerns and are visualized side by side below.

<p align="center">
  <img src="./assets/route-and-safety.svg" alt="Reviewer route precedence and four-layer security boundary" width="100%" />
</p>
<p align="center"><sub>Figure 4 — Left: five-level reviewer route precedence. Right: four defense-in-depth layers separating untrusted session data from reviewer instructions.</sub></p>

**Route rules** — Explicit `provider` + `model` must be set together (half-configured routes fail loudly at plugin load). When falling back, `config.reasoningEffort` overrides the fallback effort if provided. `fallbackToSessionModel: false` restricts resolution to explicit configuration only.

**Canonical failure contract** — Every expected failure returns `{ ok: false, error, hint, meta }` with a scrubbed `meta.errorDetail` (≤ 600 chars) and a one-line scrubbed warning log:

| `error` code | Trigger | Continuation hint behavior |
|---|---|---|
| `TIMEOUT` | Consultation or model stream exceeded `timeoutMs` | Continue on your own judgment; do not block or re-wait in this step |
| `ABORTED` | Caller cancelled the execution | Continue if the task is still active |
| `NO_TRANSCRIPT` / `NO_ADVISOR_SESSION` | No session or no conversation content to review | Proceed directly on your own judgment |
| `NO_REVIEWER_ROUTE` | Fallback disabled or exhausted with no usable route | Continue and report configuration issue if it matters |
| `EMPTY_RESPONSE` | Reviewer emitted only reasoning / no final text | Continue on your own judgment |
| `CONTEXT_WINDOW_EXCEEDED` | Transcript exceeded reviewer context window | Continue and mention consultation failure (tighten budgets) |
| `NO_ADAPTER` / `AUTH` / `RATE_LIMIT` / provider codes | Upstream route or provider failure surfaced as code | Continue without retrying solely for the advisor |

> **Host timeout boundary**: `consult_advisor` also declares `timeoutMs + 5s` to DSH's host `dsh-tool-call-timeout-policy`. The plugin never sets `isError` itself; only if the host's outer policy fires because the call failed to settle cooperatively does DSH substitute `TOOL_TIMEOUT` (`isError: true`).

---

## Quick Start

Prerequisites: **DeepSeek Harness `0.3.0-rc.2` or newer `0.3.x`** (developed and unit-tested against `0.3.0-rc.2` contracts and cross-checked against `0.3.0-rc.4` source/runtime contracts) and `pnpm`. The manifest declares `engines.dsh: "^0.3.0-rc.2"`, which DSH evaluates with `includePrerelease: true` as `>=0.3.0-rc.2 <0.4.0-0`.

### Option A · Install from local source directory

```sh
pnpm install
pnpm build
dsh plugin --profile <profile> add ./dsh-advisor
```

`dsh plugin` links the directory via `link:` and appends `dsh-advisor-plugin` to the profile's `dsh.profile.bundles`. The single `prepare` script builds `lib/` automatically when installing from git or packing.

### Option B · Install directly from GitHub

```sh
dsh plugin --profile <profile> add github:XiaoQteacher/dsh-advisor
```

> With pnpm ≥ 10, authorize the dependency's build script once in the profile's `pnpm-workspace.yaml` if prompted:
> `allowBuilds: { dsh-advisor-plugin: true }`. DSH itself requires Node ≥ 22.18 (native type stripping).

### Verify activation

```sh
dsh --profile <profile> --dump-config
```

Expected bundle layer in the dump:

```yaml
# == dsh-advisor-plugin
- id: advisor
  name: dsh-advisor-plugin
```

Open a **new session** and either ask the agent to call `consult_advisor` or type `/advisor Is this fix on the right track?`.

### Local development overlay (no profile install needed)

Build once (`pnpm build`), then load via `--patch`:

```yaml
# cordis.overlay.yml
- insert:
    - id: advisor
      name: '/absolute/path/to/dsh-advisor/lib/index.js'
```

```sh
dsh web --patch ./cordis.overlay.yml
```

---

## Configuration

Override settings in your profile's `cordis.patch.yml` by targeting `id: advisor`. A patch entry replaces that row's `config` object; omitted keys are filled by schema defaults.

```yaml
- id: advisor
  config:
    enabled: true
    provider: <REVIEWER_PROVIDER_ID>   # pair with model; omit both to use session fallback
    model: <REVIEWER_MODEL_ID>
    reasoningEffort: high
    fallbackToSessionModel: true
    maxTranscriptChars: 60000
    timeoutMs: 90000
    maxAdviceChars: 20000
    includeReasoning: false
    reviewerSystemPrompt: |            # optional style override; safety contract stays appended
      Focus on correctness risks and unverified assumptions.
    maxToolResultChars: 4000
    maxToolArgsChars: 2000
    includeInjectedContext: false
    reviewerMaxTokens: 4096
    registerCommand: true
    debug: false
```

| Field | Default | Validation / meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` registers nothing |
| `provider` / `model` | unset | Reviewer route id and model id; **must be configured together** |
| `fallbackToSessionModel` | `true` | Allow session/agent/log/profile-default route fallback |
| `reasoningEffort` | unset | Explicit effort; overrides fallback effort when falling back |
| `maxTranscriptChars` | `60000` | Integer ≥ 1,000; total transcript character budget |
| `timeoutMs` | `90000` | Integer 1,000–3,600,000 ms; full consultation deadline budget |
| `maxAdviceChars` | `20000` | Integer ≥ 200; streaming output character budget |
| `includeReasoning` | `false` | Forward assistant reasoning blocks into transcript |
| `reviewerSystemPrompt` | unset | Replaces default review instructions; invariant safety contract always appended |
| `maxToolResultChars` | `4000` | Integer ≥ 100; per-tool-result cap (head 70% + tail 30%) |
| `maxToolArgsChars` | `2000` | Integer ≥ 100; per-tool-call argument cap (head) |
| `includeInjectedContext` | `false` | Include user-role runtime/skill/instruction injections |
| `reviewerMaxTokens` | unset | Optional positive integer `maxTokens` for reviewer call |
| `registerCommand` | `true` | Register `/advisor` via `ctx.inject(['commands'])` when available |
| `debug` | `false` | Also log one clean line per successful consultation |

**Privacy note on routes**: with default settings (session model fallback) the transcript goes to the **same provider route** the session already uses. Only when you explicitly configure a different `provider`/`model` does session data travel to that separate provider.

---

## Engineering Verification

Recent hardening focused on the exact failure modes that unit tests using simple fixtures miss: PTC inner tool traffic, late-anchor budget collapse, quoted/escaped secret leaks, and quadratic regex backtracking. Figure 5 summarizes the measured before/after numbers.

<p align="center">
  <img src="./assets/engineering-hardening.svg" alt="Measured hardening benchmarks before and after" width="100%" />
</p>
<p align="center"><sub>Figure 5 — Measured results on local synthetic benchmarks, offline replay of real session logs, and local verification runs.</sub></p>

**Methodology & evidence scope**

- **Offline, read-only replay**: 80 local DSH sessions (26,868 events) were decompressed locally for structural audit — finding 2,446 `tool/ptc-dispatch` inner executions (`subCallId` overlap with `tool/call` = 0, 83 inner errors) and reproducing budget collapse on real logs. The 40 largest sessions were re-run through `buildTranscript` in memory with **zero external LLM calls**.
- **Unit & integration suite**: 142 tests across 7 Vitest suites covering redaction edge cases and linearity, PTC expansion, budget backfill, route precedence, streaming caps, session-read timeouts/cancellation, in-flight coalescing, logger resilience, `ctx.inject` late mount/restart and effect disposal.
- **Type & runtime compatibility**: `tsc --noEmit` with strict + `noUncheckedIndexedAccess` passes against `0.3.0-rc.2` package types and against installed `0.3.0-rc.4` TypeScript source declarations. A real Cordis `Context` load/unload test confirmed late `commands` mount and disposal behavior.
- **Package hygiene**: `npm pack --dry-run` verifies README assets, `README.zh-CN.md`, `locale/` and generated `.d.ts` files are all included in the tarball.

```sh
pnpm typecheck      # tsc --noEmit (strict, noUncheckedIndexedAccess)
pnpm test           # vitest run (7 suites, 142 tests)
pnpm build          # lib/*.js + lib/*.d.ts (lib/ is gitignored; built by prepare)
```

---

## Operations and Limits

### Uninstall and rollback

```sh
dsh plugin --profile <profile> remove dsh-advisor-plugin
```

- Remove any custom `- id: advisor` config blocks you added to the profile's `cordis.patch.yml` (plugin removal only removes the bundle layer).
- If you used `--patch` overlays, remove that insert entry or omit `--patch` on next start.
- The plugin writes **no persistent state** and never edits profile files. Unloading disposes tool, guidance (with retirement notice) and command registrations cleanly. Existing historical tool calls remain in past session logs as normal DSH history.

### Known limitations

- **Character budget, not token meter**: CJK text has higher token density; leave margin or lower `maxTranscriptChars` on small-context reviewers.
- **Redaction is best-effort**: pattern rules cannot catch arbitrary custom formats, cross-line splits or encoded secrets. Never rely on scrubbing as the sole guard against secret exposure.
- **Non-forwarded block types**: images/files render as placeholders; `system/message`, `developer/message` and failed `assistant/attempt` traces are skipped. Prior successful advisor advice is folded by design.
- **Route validation timing**: reviewer `model` is not catalog-whitelisted (matches DSH core); invalid routes fail cleanly at call time with structured provider codes.
- **Rate-limit scope**: in-flight coalescing merges concurrent same-session, same-signal tool calls; there is no cross-session global rate limiter.

---

## License

MIT — see [LICENSE](./LICENSE).
