# Bridge 架构、部署与回滚

一个项目绑定一个飞书群和工作目录。多话题项目按话题隔离会话，单会话项目按群复用会话。当项目配置了不同的管理员和成员权限时，两类发送人各用独立的后端会话。

## 消息如何走到回答

```mermaid
flowchart TD
    In[飞书长连接] --> Gate[核对会话、发送人和项目权限]
    Gate -->|需要响应| Context[读取正文、引用、转发和话题附件]
    Context --> Session[恢复或创建会话]
    Session --> Agent[Codex 或 Claude]
    Agent --> Run[更新运行卡]
    Agent -->|Codex 项目开启写审批| Check{命令分类和身份检查}
    Check -->|需审批| Pending[原话题审批卡，结束本次尝试]
    Pending -->|管理员批准| Resume[授权续跑]
    Resume --> Agent
    Pending -->|拒绝| Stop[结束]
    Check -->|放行| Execute[执行命令并返回结果]
    Execute --> Agent
    Run --> Final[收起阶段性记录，展示结果和文件入口]
    Final --> Extra[按需发送文本卡，再追加至多一张图表卡]
    Extra --> Notify[按提醒设置通知本轮发信人]
    In --> Mentions[可选的个人提及检查]
    Search[个人授权检索] --> Mentions
    Mentions -->|明确提及本人，且不含全员提及| Draft[生成草稿，私聊所有者]
```

### 关键模块

| 环节 | 入口 | 行为与边界 |
| --- | --- | --- |
| 消息分发 | [bridge.ts](../../src/bot/bridge.ts)、[handle-message.ts](../../src/bot/handle-message.ts) | 每条消息单独识别发送人。以项目策略决定是否回复，按会话协调排队和运行中补充。 |
| 话题资料 | [context-weave.ts](../../src/bot/context-weave.ts)、[media.ts](../../src/bot/media.ts)、[ocr.ts](../../src/bot/ocr.ts) | 按上次读取时间补读消息和附件，包括未触发回答的用户消息。新建或恢复失败时重新读取。历史附件每轮上限为 50 张图片和 20 个文件。OCR 依赖 macOS Vision 和 Swift，失败时仍可传递已下载的原图。 |
| 运行与恢复 | [session-store.ts](../../src/bot/session-store.ts)、[Codex 后端](../../src/agent/codex-appserver/backend.ts) | 手动压缩按轮次匹配完成事件。成功后接续排队的消息，失败时提示重发。工具调用链损坏时移除该会话绑定，下次重新建立。 |
| 调查与进度 | [tool-loop-guard.ts](../../src/bot/tool-loop-guard.ts)、[reasoning-guard.ts](../../src/bot/reasoning-guard.ts) | 连续 20 次无正文的工具调用或 4 次相同调用触发一次进度提示。待审批时暂缓提示。切换模型后追问根因或明确要求确认结论时，提示复核证据。 |
| 回答与图表 | [run-card.ts](../../src/card/run-card.ts)、[answer-cards.ts](../../src/card/answer-cards.ts) | 业务模式对阶段性文本做路径遮蔽，终态将过程折叠。模型在同一次回答中决定是否提供图表。文本卡使用 `feishu-card`，`feishu-chart` 只取第一份有效的 VChart JSON，单份上限 64 KiB。没有文本卡就跳过图表。 |
| 文件交付 | [outbound-files.ts](../../src/bot/outbound-files.ts) | 本地文件按点击上传，最多 10 个入口，单文件上限 30 MiB。点击时复核群、项目目录、成员权限及发起人或管理员身份。能点击下载的人和发送后能看到群附件的人范围可能不同。 |
| 写操作 | [command-gate.ts](../../src/agent/command-gate.ts)、[write-gate.ts](../../src/bot/write-gate.ts) | 管理员发起的命令直接放行。其他人触发审批时，本次命令先拒绝，审批卡不设点击超时。点击时复核卡片、群和管理员身份。批准触发管理员授权的续跑，续跑中的后续写操作自动放行。待审批记录保存在进程内，重启后旧卡失效。 |
| 私人建议 | [service.ts](../../src/mentions/service.ts)、[开通和验收](../configuration/mention-assistant.md) | 默认关闭。群事件与个人授权检索去重。通过本机 Responses 网关生成草稿，首张私聊卡提及所有者。开启代发也需要本人点击。 |

## 配置与数据边界

机器人实例的 `config.json` 管理应用、所有者和个人建议设置。`projects.json` 管理各群的工作目录、回答风格、权限、后端及模型。`sessions.json` 保存会话映射。配置位置由 [paths.ts](../../src/config/paths.ts) 决定。升级或回滚前将配置和状态备份到私有位置，仓库只保存结构与示例。

下面的字段可合并到已有项目记录。请保留原有的群、目录和权限字段。

```json
{
  "answerStyle": "business",
  "clarifyBeforeAct": true,
  "writeGate": true,
  "autoCompact": true,
  "agentInstructions": "回答统计问题时注明时间范围和单位。"
}
```

- `answerStyle` 默认是 `business`。技术模式 `technical` 会展示工具详情，启用前请核对群成员范围。业务模式下，项目若已安装 ELI5，可自动加载。
- `clarifyBeforeAct` 控制提问指引。`writeGate` 控制 Codex 命令审批，分类范围以代码和测试为准。项目读写权限仍由 `mode`、`guestMode` 和后端执行环境决定。
- 审批卡只对展示文本遮蔽常见凭据和路径，执行使用原命令。任意脚本中的自定义敏感字段可能无法识别。凭据优先由运行环境注入。诊断日志可能包含完整会话及用户标识，请限制访问，分享前脱敏。
- 私人建议通过本机网关转发到所选模型。启用前核对个人授权、可处理的消息范围和上游数据政策。模型标识、真实地址、密钥、聊天记录与个人定时任务均保留在部署环境。

## 从源码部署

使用 Node.js 20 或更新版本。在独立检出目录选中目标提交，先进行离线功能验证。安装依赖时需要可访问 npm 或具备完整缓存。

```sh
git rev-parse HEAD
npm ci
npm run typecheck
npm test
npm run build
node bin/feishu-codex-bridge.mjs --version
node bin/feishu-codex-bridge.mjs doctor --help
```

macOS 上入口会加载当前用户的 `.profile`（如存在）。使用可信账号并核对环境。首次部署可用 `node bin/feishu-codex-bridge.mjs run` 在前台初始化。已有服务应先核对入口指向，等活动任务结束后再安排切换，避免两个实例同时接收同一机器人的事件。仅推送 Git 提交不会替换运行中的进程。

上线后可在已授权的测试会话检查普通回答、转发附件、阶段性记录、图表顺序和完成提醒。用模拟依赖测试写审批与代发。个人建议可用 `node bin/feishu-codex-bridge.mjs doctor --mentions` 核验账号和读取权限，该检查会访问飞书。

## 回滚

1. 记录当前部署提交和上次已验证提交。用 `git log --oneline` 定位需要回退的模块，核对后续提交是否依赖它。
2. 要恢复上一套部署，可用 `git worktree add --detach ../bridge-rollback <已验证提交>` 准备独立目录。按上面的安装、检查和构建步骤验证，再在维护窗口将服务入口切回该目录。
3. 要在共享分支撤销单项改动，可用 `git revert <提交>` 生成反向提交。重新运行测试并普通推送，保留分支历史。
4. 核对实例配置、会话和已发送的文件。Git 回滚不会撤回飞书消息或逆转已执行的外部写入。对状态不明的写入先核对实际结果。
