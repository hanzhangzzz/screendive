# AGENTS.md

`screendive`：高精度的开源实时桌面操控引擎（Open-source OpenAI Skydive alternative），采用「一核双入口」架构，同时交付 DeepSeek Harness 原生插件（`dsh-screendive`）与通用 MCP Server（`screendive-mcp`）。

GitHub 提交身份：`huajuan404 <258429709+huajuan404@users.noreply.github.com>`。
**禁止启用或新增 GitHub Actions**（不创建 `.github/workflows`；远端仓库必须关闭 Actions，一切验证以本机实测为准）。

## 一、架构与包职责

- `packages/screendive/`（npm: `screendive`）— 核心引擎 + 原生 macOS 守护进程（`native/macos/driver.swift` → `bin/screendive-macos`）。负责：
  1. `ScreenCaptureKit` 单应用可见窗口并集原分辨率采集（长边上限 1344px JPEG，兼顾高密度小图标识别率与 ViT token 延迟）+ 64×64 采样毫秒级帧差（`frameDiff`）；
  2. AX 辅助线索与菜单栏快捷键采集（仅作结构提示与菜单状态读取，绝不盲信 QtQuick/自绘应用的假 `AXPress` 返回码）；
  3. 视觉手眼路由（Grounding Router）：支持通过 `Qwen3-VL-30B-A3B` / `Qwen3-VL-8B` 等 OpenAI 兼容视觉端点对单帧多目标一次性批量定位（0–1000 归一化坐标），彻底绕开宿主 640k 全屏降采样导致的定位崩溃；
  4. Skydive 式物理执行与安全护栏：余弦平滑移鼠、驻留插值拖拽（`drag`）、分块 Unicode 输入、定向/全局快捷键、顶部毛玻璃 HUD 状态胶囊、人类动鼠自动暂停让权（`Pointer Quiet Period`）、**双击 `Esc` 硬件级急停**、任务代次（`revision`）过期丢弃与帧差无变化熔断（`Frame-Diff Loop Breaker`）。
- `packages/dsh-screendive/`（npm: `dsh-screendive`）— DeepSeek Harness 组合插件入口（`cordis.patch.yml`），让 DSH 中的推理模型作为规划大脑，调用 `screendive_*` 工具操作任意封闭桌面应用（如剪映专业版、Excel 等）。
- `packages/screendive-mcp/`（npm: `screendive-mcp`）— 标准 stdio MCP Server，一行命令接入 Claude Code、Codex、Cursor、OpenCode 等任意 Agent。

## 二、产品演进分期与不可违背的工程铁律（真机实测背书）

1. **鼠标与焦点分期策略**：
   - **V1（当前）**：采用 Skydive 同款**前台“所见即所得”可视模式**（平滑轨迹移鼠 + 顶部非抢焦毛玻璃胶囊 + 人类动鼠即暂停让权 + 双击 `Esc` 秒停），最大化建立用户信任与可视化传播效果。
   - **V2（后续）**：在 `screendive` 内核层增加可选“后台无感模式”开关，上层 `dsh-screendive` 与 `screendive-mcp` 工具契约保持不变。
2. **四大生产级防坑不变量**（源自剪映专业版 11.8.0 真机闭环实测）：
   - **主窗口进程过滤**：查找目标 `bundleId` 时必须优先匹配 `activationPolicy == .regular`，防止绑到同 Bundle ID 的无窗口 `TrayHelper` 子进程。
   - **不盲信自绘 UI 的 `AXPress`**：QtQuick / Metal 自绘界面（如剪映）对 `AXPress` 会假返回 `status=0` 但不触发点击；业务区点击与时间轴操作一律走物理指针/平滑拖拽或已验证快捷键。
   - **Unicode 键入 12 字符分块**：macOS `CGEventKeyboardSetUnicodeString` 单事件超 20 UTF-16 字符会被内核静默截断，必须按 ≤12 UTF-16 字符分块投递。
   - **帧差熔断防死循环**：每轮动作后比对 `frameDiff`，当画面几乎无变化（`< 0.85`）且模型企图重复相同坐标动作时，必须拦截或注入显式无变化告警，打破视觉模型的历史惯性幻觉。
3. **路径与密钥规范**：
   - 可分发代码与构建产物严禁硬编码开发者主目录，统一使用相对 `import.meta.url` 或环境变量解析。
   - 所有 API 密钥一律走环境变量（`SCREENDIVE_VLM_API_KEY` / `DASHSCOPE_API_KEY` / `OPENROUTER_API_KEY` / `OPENAI_API_KEY`），绝不硬编码或写入日志。
4. **品牌与 SEO 规范**：
   - 主品牌与包名使用独立名称 `screendive` / `dsh-screendive` / `screendive-mcp`，不将他人商标作为自身包名；
   - 在仓库简介、`README.md`、`package.json` 的 `description` 与 `keywords` 中合法使用指示性描述（*"Open-source OpenAI Skydive alternative for DeepSeek Harness (DSH) & MCP"*）承接搜索热度。

## 三、常用验证命令

```sh
pnpm run build:driver                  # 编译 macOS 原生 Swift 守护进程到 packages/screendive/bin/screendive-macos
pnpm run typecheck && pnpm run test && pnpm run build   # 最小完整回归验证
```
