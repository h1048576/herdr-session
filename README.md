# herdr-session (`session-history`)

为 **Herdr App** 左侧边栏提供的可折叠 **History** 最近会话插件，固定显示在 `Settings` 正上方，视觉风格与 Herdr 原生侧边栏保持一致。

## 功能特性

- **折叠式 History 入口**：位于 `Settings` 正上方，带 14px 时钟图标与 `Settings` 像素级对齐；默认收起为单行 `History   <数量> >`，点击展开历史会话列表，展开时不推动上方 `Spaces` / `Agents` 位置。
- **失焦自动折叠**：点击 `History` 外部任意区域、焦点切换到其他窗格/标签页/空间/Agent 或点击恢复会话后自动折叠收起。
- **双源会话追踪**：
  - 自动读取 `herdr-core`（`terminals.json` 与 `hc ls --all`）中的已结束终端，并通过 `hc read` 增量解析（带本地缓存）及启动 `argv` 提取 Agent 类型、可恢复 Session ID、恢复命令与任务标题。
  - 实时监听 Herdr App 中运行中的 Agent / Pane，在标签或面板关闭时自动记录到持久化历史。
  - 自动过滤瞬时空白测试终端，支持按 Session ID 自动去重，并支持在展开后一键切换 `All` / `Agents` 视图。
- **一键在末尾恢复会话**：
  - 点击列表项永远在当前 Space **所有 Tab 最后**打开新 Tab 并自动恢复会话（支持 Antigravity `agy --conversation=...`、Claude Code `claude --resume ...`、Codex `codex resume ...`、OpenCode 等；无会话 ID 的终端则在原目录新开 Tab）。
  - 右键菜单支持：在新 Tab 恢复、右侧分屏恢复、仅打开原目录、查看上次终端输出快照、复制恢复命令、从历史移除。
- **窄侧边栏适配**：当左侧边栏收起为图标窄条（rail）时自动切换为时钟图标入口。

## 目录结构

```text
mods/session-history/
  mod.json        # Herdr Mod 清单与命令面板入口
  main.js         # GPUI-kit 侧边栏面板、失焦自动折叠、右键菜单与快照预览弹窗
  sessions.js     # herdr-core 历史采集、标题匹配与持久化去重
  resume.js       # 终端快照与 argv 解析、多 Agent 恢复命令构造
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
