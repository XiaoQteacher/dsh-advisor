<p align="center">
  <img src="./assets/banner.svg" alt="DSH Advisor — 独立评审者顾问" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/XiaoQteacher/dsh-advisor"><img alt="version" src="https://img.shields.io/badge/version-0.1.0-1D6FA5?style=flat-square" /></a>
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.3.0--rc.2%2B-7C3AED?style=flat-square" />
  <img alt="tests" src="https://img.shields.io/badge/tests-142%20passed-059669?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square" />
  <a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" /></a>
</p>

> **为 DeepSeek Harness 随时待命的独立评审模型。** 主模型只需调用零参数工具 `consult_advisor`，当前会话证据便会被自动投影、脱敏、按预算裁剪并转发给一个**没有任何工具权限**的独立 reviewer——它只返回文字建议，**永远不会阻断主循环**。

**目录导航** · [方案定位](#方案定位) · [核心亮点](#核心亮点) · [系统架构](#系统架构) · [咨询时序与主流程](#咨询时序与主流程) · [路由策略与安全边界](#路由策略与安全边界) · [快速开始](#快速开始) · [配置说明](#配置说明) · [工程验证与实测数据](#工程验证与实测数据) · [运维回滚与已知限制](#运维回滚与已知限制) · [许可证](#许可证)

---

## 方案定位

自主 Coding Agent 最危险的时刻，往往是它**自信地犯错**的时候。如果只靠单个模型自我检查，闭环推理会不断放大三个结构性偏差：

1. **自我确认偏差** —— 模型评的是自己的总结，而不是一手证据。
2. **路径依赖** —— 一旦选定路线，后续工具结果总被解读成支持原方案的依据。
3. **完成幻觉** —— 在长上下文和压缩之后，“看起来做完了”替代了真实验证。

`dsh-advisor` 提供一条**解耦的评审通道**（顾问语义参考 MiniMax Code）。Reviewer 只接收客观转录快照并输出纯文字建议：不能读文件、不能跑命令、不能改代码——**判断权留在主 Agent 手里，责任永远不离开主循环**。

<p align="center">
  <img src="./assets/overview-comparison.svg" alt="封闭自评闭环与独立顾问通道对比图" width="100%" />
</p>
<p align="center"><sub>图 1 — 从封闭的自我反馈闭环，升级为带证据转发与“无工具、不阻断”评审者的独立顾问通道。</sub></p>

---

## 核心亮点

| 核心亮点 | 能力承诺 |
|---|---|
| **零参数调用** | 模型调用 `consult_advisor()` 无需传参，上下文自动从会话仅追加事件日志快照获取。 |
| **全日志 + PTC 证据保真** | 既保留 compaction 压缩前的历史，又标注摘要节点；展开 `run_code` 的 `tool/ptc-dispatch` 内层调用与错误，并折叠历史成功顾问建议防止自我锚定。 |
| **解耦的 reviewer 路由** | 可指向更强的模型、更高的 `reasoningEffort` 或完全不同的 provider；未配置时优雅回退到会话当前模型。 |
| **设计层面不阻断主流程** | 预期的超时、取消、鉴权失败、上下文溢出与空回复全部返回标准结构 `{ ok: false, error, hint, meta }`——插件自身从不将其置为 `isError`。 |
| **提示注入纵深加固** | `<transcript>` 围栏配合闭合标签中和、始终追加在内置或自定义 prompt 之后的不可覆盖安全契约，以及零工具权限的评审者。 |
| **成本与资源纪律** | 线性时间脱敏、同会话在途请求合并、流式达到 `maxAdviceChars` 即提前中止生成，以及卸载/热替换时干净的 Cordis effect 注销。 |

人工操作侧还提供配套的 `/advisor [question]` 命令：结果只展示给用户，不改动模型上下文（`recordInput: false`）。

---

## 系统架构

插件将轻薄的 Cordis 接入层与纯确定性内核分离。运行期只导入 `defineTool` 与 Schemastery 的 `Schema`，其余能力均通过窄结构接口交互。

<p align="center">
  <img src="./assets/architecture.svg" alt="dsh-advisor 分层系统架构图" width="100%" />
</p>
<p align="center"><sub>图 2 — 分层设计：Cordis 适配层 → 编排引擎 → 纯核心模块，底部连接会话事件日志与隔离的 reviewer LLM 流。</sub></p>

| 模块 | 职责 |
|---|---|
| `src/index.ts` | Cordis 生命周期注册（`tools`、`systemPrompt`、`ctx.inject(['commands'])`）、展示卡片与规范输出 schema |
| `src/advisor.ts` | 有界会话快照读取、路由协调、在途请求合并、截止时间传递与标准 `AdvisorValue` 组装 |
| `src/reviewer.ts` | LLM 流消费（`text-delta` / `block-end` 文本、usage、finish 原因）、联动取消、`Promise.race` 保护与标签中和 |
| `src/transcript.ts` | 官方事件投影、PTC 内层调度展开、单条上限、预算选择与单次遍历统计 |
| `src/redact.ts` | 线性双指针 PEM 块配对，以及有序凭据规则（带引号/转义赋值、JWT、Bearer、URL 密码、厂商 key 形态） |
| `src/route.ts` | 五级 reviewer 路由解析、类型化的 `source` 来源标签与安全回退 |
| `src/prompts.ts` | 评审者安全契约、引导文本、JSON 输出 schema、续行提示与结果渲染 |
| `src/config.ts` / `src/types.ts` | Schemastery schema、默认值、运行期校验与无损元数据压缩 |

**为什么读原始日志而不直接用 `deriveMessages()`？** 模型可见的 surface 会有意隐藏被 compaction 遮蔽的旧消息。Advisor 读取原始日志，让压缩前的证据仍然可审计并显式标注摘要；随后由预算优先保留“最早任务 + 最新进展”，避免远古噪声挤掉当前状态。

---

## 咨询时序与主流程

每次咨询都经过六道防护关卡，并最终收敛为两种规范结果之一。

<p align="center">
  <img src="./assets/consultation-flow.svg" alt="一次顾问咨询的六道防护时序图" width="100%" />
</p>
<p align="center"><sub>图 3 — 端到端六阶段防护流水线：每阶段的保护栏与返回给主 Agent 的两种标准结果。</sub></p>

- **有界上下文快照** —— `readEvents()` 外层包了一层定时器与调用方 signal 竞速；即使日志读取本身挂住，也会按时返回 `TIMEOUT` 或 `ABORTED` 而不是无限等待。调用开始时截取的快照不受后续追加事件影响。
- **头尾预算，绝不塌缩** —— 先做脱敏再做单条截断。超预算时保留最早的 task 锚点，并从日志末尾向前收集非锚点条目；当锚点靠后或会话没有人工 `user` 条目时自动向前回填早期上下文。
- **流式预算与截止时间** —— 剩余咨询预算约束 reviewer 模型流；累计文本一旦达到 `maxAdviceChars` 立即中止生成，返回部分建议并标记 `adviceTruncated: true`，避免为完整输出继续烧 token。
- **两种入口，两套契约** —— 模型工具返回带规范 JSON 的文本（`Advisor advice:` 或 `Advisor unavailable (<CODE>)`）；`/advisor` 返回人类可见的命令结果，既不注入模型上下文也不唤醒模型。

---

## 路由策略与安全边界

Reviewer 的路由选择与提示词安全是两件独立的事，下图左右并排呈现。

<p align="center">
  <img src="./assets/route-and-safety.svg" alt="评审者路由优先级与四层安全边界图" width="100%" />
</p>
<p align="center"><sub>图 4 — 左：五级 reviewer 路由优先级；右：将不可信会话数据与评审指令分离的四层纵深防线。</sub></p>

**路由规则** —— 显式 `provider` 与 `model` 必须成对配置（半配置会在插件加载时直接响亮报错）。回退时若指定了 `config.reasoningEffort` 会覆盖回退路由的 effort；`fallbackToSessionModel: false` 则只允许使用显式配置路由。

**标准失败契约** —— 所有预期失败都返回 `{ ok: false, error, hint, meta }`，附带脱敏的 `meta.errorDetail`（≤ 600 字符）以及一行已脱敏的 `warn` 日志：

| `error` code | 触发原因 | 续行提示行为 |
|---|---|---|
| `TIMEOUT` | 咨询或模型流超过 `timeoutMs` | 按自己的判断继续，不要在本步阻塞或继续等它 |
| `ABORTED` | 调用方取消了执行 | 若任务仍在进行则按自己判断继续 |
| `NO_TRANSCRIPT` / `NO_ADVISOR_SESSION` | 没有会话或暂无可转录的对话内容 | 直接用自己的判断继续 |
| `NO_REVIEWER_ROUTE` | 关闭回退或回退全部落空且无显式路由 | 继续工作；必要时报告配置问题 |
| `EMPTY_RESPONSE` | reviewer 只有 reasoning 而没有正文文本 | 按自己的判断继续 |
| `CONTEXT_WINDOW_EXCEEDED` | 转录超出 reviewer 上下文窗口 | 继续工作并提及本次咨询失败（调小预算） |
| `NO_ADAPTER` / `AUTH` / `RATE_LIMIT` / 厂商错误码 | 上游路由或模型服务返回稳定错误码 | 继续工作，不要只为顾问而盲目重试 |

> **宿主超时边界**：`consult_advisor` 同时向 DSH 宿主的 `dsh-tool-call-timeout-policy` 声明了 `timeoutMs + 5s`。插件自身从不设置 `isError`；只有宿主外层策略因调用未能协同收尾而兜底触发时，DSH 才会把结果替换为 `TOOL_TIMEOUT`（此时 `isError: true`）。

---

## 快速开始

前置要求：**DeepSeek Harness `0.3.0-rc.2` 及后续 `0.3.x` 版本**（已按 `0.3.0-rc.2` 契约开发与单元测试，并按 `0.3.0-rc.4` 源码/运行契约交叉验证）与 `pnpm`。清单中 `engines.dsh: "^0.3.0-rc.2"` 在 DSH 的 `includePrerelease: true` 规则下等价于 `>=0.3.0-rc.2 <0.4.0-0`。

### 方式 A · 从本地源码目录安装

```sh
pnpm install
pnpm build
dsh plugin --profile <profile> add ./dsh-advisor
```

`dsh plugin` 会通过 `link:` 链接目录，并把 `dsh-advisor-plugin` 追加进 profile 的 `dsh.profile.bundles`。从 git 安装或打包时，唯一的 `prepare` 脚本会自动构建一次 `lib/`。

### 方式 B · 直接从 GitHub 安装

```sh
dsh plugin --profile <profile> add github:XiaoQteacher/dsh-advisor
```

> 在 pnpm ≥ 10 下若提示授权构建脚本，请在 profile 的 `pnpm-workspace.yaml` 中加一次：
> `allowBuilds: { dsh-advisor-plugin: true }`。DSH 本身要求 Node ≥ 22.18（支持原生类型剥离）。

### 验证插件已生效

```sh
dsh --profile <profile> --dump-config
```

输出中应包含以下 bundle 层：

```yaml
# == dsh-advisor-plugin
- id: advisor
  name: dsh-advisor-plugin
```

打开一个**新会话**，让模型调用 `consult_advisor`，或直接人工输入 `/advisor 这个修法方向对吗？`。

### 本地开发 overlay（无需安装到 profile）

先执行一次 `pnpm build`，再通过 `--patch` 加载：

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

## 配置说明

在 profile 的 `cordis.patch.yml` 中按 `id: advisor` 覆盖。patch 条目会整体替换该行的 `config` 对象，未写的字段由 schema 默认值补齐。

```yaml
- id: advisor
  config:
    enabled: true
    provider: <REVIEWER_PROVIDER_ID>   # 与 model 成对设置；都省略则回退会话模型
    model: <REVIEWER_MODEL_ID>
    reasoningEffort: high
    fallbackToSessionModel: true
    maxTranscriptChars: 60000
    timeoutMs: 90000
    maxAdviceChars: 20000
    includeReasoning: false
    reviewerSystemPrompt: |            # 可选风格覆盖；安全契约始终强制追加
      重点指出正确性风险与未经验证的假设。
    maxToolResultChars: 4000
    maxToolArgsChars: 2000
    includeInjectedContext: false
    reviewerMaxTokens: 4096
    registerCommand: true
    debug: false
```

| 字段 | 默认值 | 校验与含义 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时不注册任何入口 |
| `provider` / `model` | 未设置 | reviewer 路由 id 与模型 id；**必须成对配置** |
| `fallbackToSessionModel` | `true` | 是否允许回退到会话/Agent/日志/默认模型路由 |
| `reasoningEffort` | 未设置 | 显式推理强度；回退路由时覆盖会话 effort |
| `maxTranscriptChars` | `60000` | 整数 ≥ 1,000；转录总字符预算 |
| `timeoutMs` | `90000` | 整数 1,000–3,600,000 ms；整个咨询的截止预算 |
| `maxAdviceChars` | `20000` | 整数 ≥ 200；流式建议输出字符预算 |
| `includeReasoning` | `false` | 是否把 assistant 的 reasoning 块转发进转录 |
| `reviewerSystemPrompt` | 未设置 | 替换默认评审指令；安全契约始终强制追加在后 |
| `maxToolResultChars` | `4000` | 整数 ≥ 100；单条工具结果上限（头 70% + 尾 30%） |
| `maxToolArgsChars` | `2000` | 整数 ≥ 100；单次工具参数上限（保留头部） |
| `includeInjectedContext` | `false` | 是否包含 user 角色的运行时/技能/指令注入上下文 |
| `reviewerMaxTokens` | 未设置 | 可选正整数 `maxTokens` 传给 reviewer 调用 |
| `registerCommand` | `true` | 可用时通过 `ctx.inject(['commands'])` 注册 `/advisor` |
| `debug` | `false` | 成功咨询也额外打印一行干净日志 |

**路由隐私说明**：默认配置（回退到会话模型）下，转录只会发给**当前会话已经在用的同一 provider 路由**。只有当你显式配置了不同的 `provider`/`model` 时，会话数据才会发往那个独立 provider。

---

## 工程验证与实测数据

本轮加固重点针对“用简单 fixture 测不出来”的真实失效模式：PTC 内层工具流、锚点靠后导致的预算塌缩、带引号/转义密钥的半脱敏泄漏，以及正则平方级回溯。图 5 汇总了实测前后对比数据。

<p align="center">
  <img src="./assets/engineering-hardening.svg" alt="加固前后实测性能与覆盖对比图" width="100%" />
</p>
<p align="center"><sub>图 5 — 本地合成基准测试、真实会话日志离线回放与本地验证矩阵的实测结果。</sub></p>

**验证方法与证据边界**

- **只读、离线回放**：在本地解压审计了 80 个真实 DSH 会话（26,868 条事件），发现 **2,446 次 `tool/ptc-dispatch` 内层执行**（其 `subCallId` 与 `tool/call` 重叠数为 0，含 83 次内层错误），并在真实日志上复现了预算塌缩。随后对最大的 40 个会话在内存中重跑 `buildTranscript`，全程**零外部 LLM 请求**。
- **单元与集成测试**：7 个 Vitest 测试套件共 142 个测试，覆盖脱敏绕过与线性耗时、PTC 展开、预算回填、路由优先级、流式上限、读日志超时与取消、并发在途合并、logger 异常容错、`ctx.inject` 晚挂载/重启及 effect 注销。
- **类型与运行契约兼容**：开启 strict + `noUncheckedIndexedAccess` 的 `tsc --noEmit` 在 `0.3.0-rc.2` 包声明与已安装 `0.3.0-rc.4` TypeScript 源码声明下均零错误；另用真实 Cordis `Context` 实测了晚挂载命令与卸载注销。
- **打包卫生**：`npm pack --dry-run` 验证 tarball 内含 README 配图、`README.zh-CN.md`、`locale/` 与生成的 `.d.ts` 类型声明。

```sh
pnpm typecheck      # tsc --noEmit（strict + noUncheckedIndexedAccess）
pnpm test           # vitest run（7 个套件，142 个测试）
pnpm build          # lib/*.js + lib/*.d.ts（lib/ 不入库，由 prepare 自动构建）
```

---

## 运维回滚与已知限制

### 卸载与回滚

```sh
dsh plugin --profile <profile> remove dsh-advisor-plugin
```

- 如果你在 profile 的 `cordis.patch.yml` 中手动加过 `- id: advisor` 配置块，请一并删除（移除插件只删除 bundle 层，不会清理用户覆盖层）。
- 如果用过 `--patch` overlay，删除对应 insert 条目或下次启动不再传该 `--patch` 即可。
- 插件**不写入任何持久状态**、从不修改 profile 文件。卸载时工具、引导段（附带 retirement 通知）与命令注册都会被注销。历史会话里已经产生的工具调用记录按 DSH 正常历史保留。

### 已知限制

- **按字符而非 token 计预算**：中文 token 密度更高，在小上下文 reviewer 上请留出余量或调小 `maxTranscriptChars`。
- **脱敏是尽力而为**：模式规则无法识别任意自定义格式、跨行拆分或编码后的密钥。不要把脱敏当作防止密钥外泄的唯一防线。
- **部分块类型不转发**：图片/文件渲染为占位说明；`system/message`、`developer/message` 与失败的 `assistant/attempt` 轨迹会跳过。历史成功的顾问建议会被有意折叠。
- **模型目录不做白名单拦截**：reviewer `model` 沿用 DSH 核心的非目录白名单行为；无效模型在调用时返回结构化 provider 错误码。
- **限流作用域**：并发合并只覆盖同会话、同取消信号的零参数工具调用；不提供跨会话的全局限流器。

---

## 许可证

MIT 许可证 —— 详见 [LICENSE](./LICENSE)。
