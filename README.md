# Hermes Memory & Skill Board

![Memory & Skill Board cover](assets/cover.png)

A review board plugin for Hermes Desktop. Inspect, edit, and restore the agent's memory and skills from one sidebar page, with git style diffs for every pending write. Approval decisions stay on Hermes surfaces: the board shows copy ready slash commands, and you send them in chat or the CLI.

English | [中文说明](#中文说明)

## What it does

1. Pending review. Every staged memory or skill write appears as a read only record with a per operation diff. Each record carries copy ready commands such as `/memory approve <id>`, `/skills reject <id>`, and `/skills diff <id>`. Records can also be ticked into an approve basket and a reject basket on the right, one by one or with a basket-header button that adds the whole listed batch at once; one click copies the whole command pack. Every pack lists explicit record IDs, even for a complete selection, so a write queued between copying and sending can never be swept into the decision. You make the decision in Hermes chat or the CLI, exactly like the official flow; the board never decides for you, and a copied pack is still sent by you one command per message. A red count badge at the right of the header's second row (and the status bar chip) shows how many writes await approval; clicking it jumps to the Pending tab.
2. Memory editor. View both builtin memory targets with character budget gauges. Add, replace, or remove entries through the public tool registry. Every edit freezes a hash of the on disk base it was reviewed against; if the file changed since, the save is refused as a conflict instead of overwriting. With the write gate on, edits are staged by the core and the board shows the new pending id plus its approve command.
3. Skill manager. Browse skill packages and their sub files. Read source or rendered preview, edit files, create new skills, or delete, all through published APIs. Supporting file writes follow the core contract and are limited to `assets/`, `references/`, `scripts/`, and `templates/`. Skill frontmatter is YAML checked on save. Gate on writes are staged with an approve command, same as memory.
4. History. A unified timeline built from the skill curator ledger and the plugin's own memory journal. Open any change as a diff and restore typed per target snapshots. Restores pre-validate every target and every snapshot blob before any dispatch: a target that changed or was deleted after the snapshot, a missing or corrupt blob, or a member whose bytes the published text write cannot land exactly refuses the whole record. There is no force option and no partial restore. A record whose snapshot members fall outside the contract, or whose package is gone, is shown as not restorable together with the reason instead of offering a restore that could only fail.
5. Write gates. Read only badges show `memory.write_approval` and `skills.write_approval` per profile, with copy ready toggle commands (`/memory approval on|off`, `/skills approval on|off`). Toggling happens on Hermes surfaces, not in the plugin.

## Design guarantees

1. Zero core modifications. The plugin registers no tools and no hooks. All writes go through published plugin APIs: the public tool registry dispatch for memory and skill management, and the dashboard skill content APIs. Approval handling is removed entirely; decisions belong to the official slash command surfaces.
2. One disclosed private reference. The public `memory` tool dispatch contract requires the caller to inject the on disk store, and no public store factory exists. The plugin therefore uses exactly one private import, `tools.memory_tool.load_on_disk_store`, solely to bind that store. This is disclosed in the catalog PR.
3. Reviewed revision binding. Edits freeze the base hash of the content they were reviewed against; restores apply typed per target snapshots with conflict checks and whole-record pre-validation. Incompatible records are refused, never silently rebased, forced, or partially applied.
4. Atomic skill batches. Skill operations run through the core executor with snapshot and rollback on failure. A failed record stays in the queue.
5. Profile isolation. Each profile serves its own data through its own plugin host. The board follows the profile you are viewing.
6. Native look. Built with the Hermes Desktop UI kit and theme tokens, including the standard diff colors. It inherits the desktop artwork background and veil panels.
7. Disclosed data reads. The board reads three Hermes data locations directly, read-only: the pending queue records under `<home>/pending/{memory,skills}/*.json`, the skill curator ledger `<home>/skills/.curator_ledger.jsonl`, and its snapshot blobs under `<home>/.curator_backups/blobs/`. It writes none of them.

## Requirements

1. A Hermes installation with unified plugin package support, where a plugin lives at `plugins/<id>/` with `plugin.yaml`, `dashboard/`, and `desktop/`.
2. The gateway running, and Hermes Desktop installed.

## Installation

1. Copy this folder to `<HERMES_HOME>/plugins/memory-skill-board`.
2. For each named profile you want covered, also copy it to `<HERMES_HOME>/profiles/<name>/plugins/memory-skill-board`. Profiles keep independent plugin directories.
3. Enable the backend per profile:

   ```bash
   hermes plugins enable memory-skill-board
   hermes -p <profile> plugins enable memory-skill-board
   ```

4. In Hermes Desktop, open Settings, then Plugins, and switch on Memory & Skill Board. Unified package desktop halves are opt-in by default as a Hermes security measure, so this step is required once.
5. Open the new sidebar entry. The board has four tabs: Pending, Memory, Skills, History.

## Usage notes

1. Decisions are made in Hermes chat or the CLI. Copy the approve or reject command from a record and send it; the board refreshes the queue afterwards.
2. With a write gate on, board edits are staged by the core. The save response shows the pending id and the command to approve it.
3. Conflicts are explicit. If the on disk state changed after your edit base or after a history snapshot, the operation is refused and you refresh before retrying. Nothing is forced.
4. A skill batch that contains a delete operation must be decided as a whole. The core executor requires delete to be the only operation in a batch.
5. The status bar chip and the red count badge at the right of the header's second row show the pending count for the active profile and refresh automatically; clicking the badge opens the Pending tab.

## Tests

`python tests/regression_harness.py` (Hermes-enabled interpreter) runs an isolated regression suite against a temporary HERMES_HOME: removed approval routes, untouched queue files, edit-base and restore conflict refusal, later-deletion refusal, whole-record refusal for binary / missing-blob / corrupt-blob / out-of-contract / unreproducible snapshot members, byte-exact compatible restore, records that could never be restored not advertised as restorable, explicit-id basket packs that cannot sweep later arrivals, and records outside the core pending id space never reaching a command.

## 中文说明

Hermes 桌面端的记忆与技能审查看板插件。左侧功能栏直接进入，四个页签覆盖审查、编辑与恢复。审批决定留在 Hermes 表面：看板提供可复制的斜杠命令，由你在聊天或命令行发送。

1. 待批准。后台模型暂存的每一条记忆或技能写入都以只读记录列出，逐操作展示 diff。每条记录带可复制命令，如 `/memory approve <id>`、`/skills reject <id>`、`/skills diff <id>`。记录还可勾选入右侧批准篮与拒绝篮（逐条勾选，或篮顶按钮一键全部入篮），一键复制整组命令包。命令包永远列显式记录 ID，全选也不例外，复制与发送之间新入队的写入不会被扫进决定。决定在 Hermes 聊天或命令行做出，与官方流程完全一致；看板不代为批准，命令包仍由你逐条发送。页头第二行右侧的红色计数徽章与状态栏芯片同步显示待批数，点击徽章直达待批准页。
2. 记忆。查看两类内置记忆的字符预算占用，经公共工具注册表新增、替换、删除条目。每次编辑冻结所审查磁盘基线的哈希；基线此后被改动则拒绝保存并提示冲突，不会静默覆盖。门禁开启时编辑由核心暂存，看板给出新待批 ID 与批准命令。
3. 技能。浏览技能包与子文件，源码与渲染预览切换，经公共 API 编辑、新建、删除。支撑文件写入遵循核心契约，仅限 `assets/`、`references/`、`scripts/`、`templates/` 四目录。frontmatter 保存时做 YAML 校验。门禁开启时同样暂存并给出批准命令。
4. 历史。合并技能审计账本与插件记忆日志的时间线，任意变更可看 diff，恢复按目标类型化快照执行：dispatch 前逐目标、逐 blob 预校验，快照之后被改动或删除的目标、缺失或损坏的 blob、公共文本写入无法原样落盘的成员，一律整单拒绝。无强制选项，也无部分恢复。快照成员落在契约之外、或技能包已不存在的记录，直接标为不可恢复并给出原因，不再提供必然失败的恢复入口。
5. 门禁。只读徽章按 profile 展示记忆与技能写入审批状态，附可复制的切换命令（`/memory approval on|off`、`/skills approval on|off`）。切换在 Hermes 表面完成，插件不代改。

安装步骤与英文部分一致：复制到 root 与各 profile 的 `plugins/` 目录，逐 profile 执行 `hermes plugins enable memory-skill-board`，再在桌面端 设置 → 插件 中打开开关（统一包插件桌面端默认关闭，这是 Hermes 的安全机制，只需开启一次）。

安全边界：插件不修改 Hermes 核心代码，不注册工具与钩子，不处理审批。写入全部走公共插件 API；唯一私有引用是 `tools.memory_tool.load_on_disk_store`，仅用于满足公共 memory 工具 dispatch 契约要求的 store 注入，已在 catalog PR 中披露。另有三处只读直读：待批队列 `<home>/pending/{memory,skills}/*.json`、技能审计账本 `<home>/skills/.curator_ledger.jsonl`、快照 blob `<home>/.curator_backups/blobs/`，均不写入。编辑冻结基线哈希，恢复逐目标冲突检查加整单预校验，不兼容记录一律整单拒绝。

## License

MIT. See [LICENSE](LICENSE).