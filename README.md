# Hermes Memory & Skill Board

![Memory & Skill Board cover](assets/cover.png)

A review board plugin for Hermes Desktop. Inspect, edit, approve, and restore the agent's memory and skills from one sidebar page, with git style diffs for every pending write.

English | [中文说明](#中文说明)

## What it does

1. Pending review. Every staged memory or skill write appears as a record with a per operation diff. Approve or reject a whole record, or tick individual operations and approve only those. Approve all and reject all are one click away. Staged content can be amended in place: open an operation, edit its text, save to re-stage under the same record id, then approve. Skill frontmatter is YAML checked on save, so a broken staged write is fixable instead of reject only.
2. Memory editor. View both builtin memory targets with character budget gauges. Add, replace, or remove entries directly. Edits are checked against the on disk state, so concurrent agent writes surface as conflicts instead of silent overwrites.
3. Skill manager. Browse skill packages and their sub files. Read source or rendered preview, edit files, create new skills, archive, restore, or delete. Destructive actions ask for confirmation.
4. History. A unified timeline built from the skill curator ledger and the plugin's own memory journal. Open any change as a diff and restore the prior state in one click. Restores are blocked when the target changed after the snapshot, with an explicit force option.
5. Write gates. Toggle `memory.write_approval` and `skills.write_approval` per profile without touching config files by hand.

## Design guarantees

1. Zero core modifications. The plugin only calls existing Hermes core APIs. Approvals replay through the same `apply_memory_pending` and `apply_skill_pending` paths used by the slash commands, so behavior never drifts from the official flow.
2. Atomic skill batches. Skill operations run through the core batch executor with snapshot and rollback on failure. A failed record stays in the queue.
3. Profile isolation. Each profile serves its own data through its own plugin host. The board follows the profile you are viewing.
4. Native look. Built with the Hermes Desktop UI kit and theme tokens, including the standard diff colors. It inherits the desktop artwork background and veil panels.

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

1. When you approve a record with only some operations ticked, the unticked operations are discarded. The board warns before this happens.
2. A skill batch that contains a delete operation must be decided as a whole. The core executor requires delete to be the only operation in a batch.
3. The status bar chip shows the pending count for the active profile and refreshes automatically.
4. The plugin registers no tools and no hooks. It cannot change agent behavior on its own.

## 中文说明

Hermes 桌面端的记忆与技能审查看板插件。左侧功能栏直接进入，四个页签覆盖完整管理闭环。

1. 待批准。后台模型暂存的每一条记忆或技能写入都以记录形式列出，逐操作展示 diff。可整条批准或拒绝，也可勾选部分操作只批准勾选内容，支持一键全部批准与全部拒绝。待批内容可直接修改：展开操作编辑文本，保存后以原记录 ID 重新暂存，再批准。技能 frontmatter 保存时做 YAML 校验，内容缺陷可修复而非只能拒绝。
2. 记忆。查看两类内置记忆的字符预算占用，直接新增、替换、删除条目。写入前比对磁盘状态，与代理并发写入的冲突会明确提示，不会静默覆盖。
3. 技能。浏览技能包与子文件，源码与渲染预览切换，直接编辑、新建、归档、恢复、删除。危险操作均有确认。
4. 历史。合并技能审计账本与插件记忆日志的时间线，任意变更可看 diff 并一键恢复到此变更前。目标在快照之后被改动时会阻止恢复，需显式强制。
5. 门禁。按 profile 开关记忆与技能的写入审批，无需手改配置。

安装步骤与英文部分一致：复制到 root 与各 profile 的 `plugins/` 目录，逐 profile 执行 `hermes plugins enable memory-skill-board`，再在桌面端 设置 → 插件 中打开开关（统一包插件桌面端默认关闭，这是 Hermes 的安全机制，只需开启一次）。

安全边界：插件不修改 Hermes 核心代码，不注册工具与钩子。所有批准都重放核心官方写入路径，与斜杠命令行为完全一致；技能批处理原子执行，失败自动回滚。

## License

MIT. See [LICENSE](LICENSE).