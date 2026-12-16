# herdr-session (`session-history`)

为 **Herdr App** 左侧边栏提供的可折叠 **History** 最近会话插件，固定显示在 `Settings` 正上方，视觉风格与 Herdr 原生侧边栏保持一致。

## 功能特性

- **折叠式 History 入口**：位于 `Settings` 正上方，带 14px 时钟图标与 `Settings` 像素级对齐；默认收起为单行 `History   <数量> >`，点击展开历史会话列表，展开时不推动上方 `Spaces` / `Agents` 位置。
- **失焦自动折叠**：点击 `History` 外部任意区域、焦点切换到其他窗格/标签页/空间/Agent 或点击恢复会话后自动折叠收起。
- **多源会话聚合**：
  - 自动聚合本机 5 大 Agent 磁盘会话存储（**Antigravity / Claude Code / Codex / Droid / Pi**）近 30 天历史，并与 `herdr-core`（`terminals.json`、`hc ls --all`、`hc read`）及运行中 Agent / Pane 的关闭记录按 `agent:sessionId` 自动去重合并。
  - 自动过滤子 Agent、空白会话与瞬时测试终端，默认展示最近 100 条 Agent 会话；支持在侧边栏快速查看最近 40 条或在全屏视图中按目录分列、多选目录过滤、按目录批量删除，以及按 Agent 类型与关键词检索。
- **一键在末尾恢复会话**：
  - 点击列表项永远在当前 Space **所有 Tab 最后**打开新 Tab 并自动恢复会话（支持 Antigravity `agy --conversation=...`、Claude Code `claude --resume ...`、Codex `codex resume ...`、Droid `droid --resume ...`、Pi `pi --session ...`、OpenCode 等；无会话 ID 的终端则在原目录新开 Tab）。
  - 右键菜单支持：在新 Tab 恢复、右侧分屏恢复、仅打开原目录、查看上次终端输出快照、复制恢复命令、从历史移除。
- **窄侧边栏适配**：当左侧边栏收起为图标窄条（rail）时自动切换为时钟图标入口。

## 目录结构

```text
mods/session-history/
  mod.json                # Herdr Mod 清单与命令面板入口
  main.js                 # GPUI-kit 侧边栏面板、全屏视图、右键菜单与快照预览弹窗
  sessions.js             # herdr-core 与本地 Agent 会话采集、标题匹配与去重合并
  resume.js               # 终端快照与 argv 解析、多 Agent 恢复命令构造
  scan-local-sessions.mjs # 零依赖 Node.js 扫描脚本，读取 5 类本机 Agent 会话存储
scripts/
  install.ps1     # 同步插件到 ~/.config/herdr-app/mods 并接入 layout
  uninstall.ps1   # 卸载插件并从 layout 移除
```

## 安装与同步

```powershell
# 默认接入 ~/.config/herdr-app/layouts/me.json（修改前会自动备份）
pwsh -File .\scripts\install.ps1

# 如需接入其他自定义 layout
pwsh -File .\scripts\install.ps1 -LayoutName my-layout
```

## 卸载

```powershell
pwsh -File .\scripts\uninstall.ps1
```
