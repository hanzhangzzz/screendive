# AGENTS.md

`screendive`：高精度的开源实时桌面操控引擎（Open-source OpenAI Skydive alternative）。
GitHub 远端：`hanzhangzzz/screendive`；提交身份：`huajuan404 <258429709+huajuan404@users.noreply.github.com>`。
**禁止启用或新增 GitHub Actions**（不创建 `.github/workflows`；远端仓库必须关闭 Actions，一切验证以本机实测为准）。

## 一、单包分发与一键安装原则（核心规则）

- **单一发布包铁律**：全仓只发布**唯一一个 npm 包 `screendive`**，禁止拆分为多个子包增加使用者的安装与记忆负担。任何目标生态都必须做到**一条命令一键安装，无需用户本地编译原生驱动**：
  - **DeepSeek Harness (DSH)**：`dsh plugin --profile desktop add screendive` 或 `npx -y @deepseek-ai/dsh@latest plugin --profile web add screendive`（根 `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，默认入口 `lib/index.js` 即 DSH 插件）。
  - **MCP 客户端（Claude Code / Codex / Cursor / OpenCode）**：`npx -y screendive`（`bin.screendive` 指向 `./lib/cli.js`，不引入 `@deepseek-ai/*` 强依赖，独立进程即起即用；`npx screendive doctor` 一键自检权限与环境）。
  - **SDK 调用**：`import { ScreendiveEngine } from 'screendive/core'`。
- **源码分层（单包内清晰隔离）**：
  - `native/macos/driver.swift` → 预编译随包分发于 `bin/screendive-macos`（~163 KB 原生守护进程）。
  - `src/core/` — 核心引擎（`ScreenCaptureKit` 采集、64×64 帧差、`screendive_run` 单帧滑窗极速执行环、`Qwen3-VL` 批量视觉定位路由、帧差死循环熔断器、应用安全黑名单）。
  - `src/index.ts` — DSH Cordis 插件入口（`screendive_apps` / `screendive_observe` / `screendive_act` / `screendive_run` / `screendive_stop`）。
  - `src/mcp.ts` & `src/cli.ts` — 标准 stdio MCP Server（自动兼容 NDJSON 与 `Content-Length` framing）与 `doctor` 诊断 CLI。

## 二、产品演进分期与不可违背的工程铁律（真机实测背书）

1. **鼠标与焦点分期策略**：
   - **前台模式（默认）**：采用 Skydive 同款**前台“所见即所得”可视模式**（平滑轨迹移鼠 + 顶部非抢焦毛玻璃胶囊 + 人类动鼠即暂停让权 `Pointer Quiet Period` + 双击 `Esc` 秒停），停止提示短暂显示后自动隐藏，新动作取消旧的隐藏计时。停止或空闲后回收原生驱动，保留 MCP 连接，后续请求按需重启。验收要检查窗口和进程是否消失、连续启停是否累积，以及新任务能否正常执行。
   - **后台模式（可选，Beta）**：`--background` 或 `SCREENDIVE_MODE=background`，上层工具契约保持不变。只截目标窗口，按捕获的 PID、窗口编号和位置校验后定向投递。禁止启动或激活目标、移动系统指针、改剪贴板或回退到全局输入。用不抢焦、可穿透的独立虚拟指针标示后台操作位置，箭头与徽标保留清晰白边和柔和青绿外发光，区分点击、拖拽、滚动和键入，空闲淡出，停止即隐藏。以控件实际变化、前台应用、鼠标位置和浮层实拍验收。
2. **四大生产级防坑不变量**（源自剪映专业版 11.8.0 真机闭环实测）：
   - **主窗口进程过滤**：查找目标 `bundleId` 时必须优先匹配 `activationPolicy == .regular`，防止绑到同 Bundle ID 的无窗口 `TrayHelper` 子进程。
   - **不盲信自绘 UI 的 `AXPress`**：QtQuick / Metal 自绘界面（如剪映）对 `AXPress` 会假返回 `status=0` 但不触发点击；业务区点击与时间轴操作一律走物理指针/平滑拖拽或已验证快捷键。
   - **双通路原生文本输入**：纯 ASCII（数字/路径/英文）走真实 `CGEvent` 键码逐字输入，保证自定义数字框与系统弹窗不丢值；非 ASCII（中文/CJK/Unicode）走 `NSPasteboard + Cmd+V`（带 `changeCount` 守卫自动还原剪贴板），绕过 QtQuick 对 `CGEventKeyboardSetUnicodeString` 中文字符的丢弃。
   - **帧差熔断防死循环**：每轮动作后比对 `frameDiff`，当画面几乎无变化（`< 0.85`）且模型企图重复相同坐标动作时，必须拦截并报出显式无变化提示，打破视觉模型的历史惯性幻觉。
3. **路径与密钥规范**：
   - 可分发代码与构建产物严禁硬编码开发者主目录，统一使用相对 `import.meta.url` 或环境变量解析。
   - 所有 API 密钥一律走环境变量（`SCREENDIVE_RUNNER_API_KEY` / `SCREENDIVE_VLM_API_KEY` / `DASHSCOPE_API_KEY` / `OPENROUTER_API_KEY` / `OPENAI_API_KEY`），绝不硬编码或写入日志。
4. **品牌、SEO 与竞品对比基线规范**：
   - 主品牌与唯一包名使用 `screendive`，不将他人商标作为自身包名；
   - 在仓库简介、`README.md`、`package.json` 的 `description` 与 `keywords` 中合法使用指示性描述（*"Open-source OpenAI Skydive alternative for DeepSeek Harness (DSH) & MCP"*）承接搜索热度。
   - **OpenAI Skydive 评测基线**：本机做 OpenAI Skydive 对比实测或录屏时，必须使用 Codex App 底部独立 Skydive 按钮唤出的独立悬浮框（`Skydive.app` / `com.openai.sky.dive`，顶部 `Control computer` 胶囊入口，底层 `sd-fast` 实时流引擎），不得把 Codex 主聊天框内直接对话触发的常规 `node_repl` computer-use 当作 Skydive。
   - **双屏对比 Demo 模板与节奏规范**：
     - 沿用「左蓝（竞品）右绿（`DSH + Screendive`）」大标题外框 + 底部纯矢量状态栏 + 真实耗时秒表的左右同屏对比模板，禁止对小图局部强行放大导致发糊。
     - 演示选题必须采用真实素材与真实工作流（约 20–30 步、单次持续 1 分钟以上），拒绝纯色测试条类的玩具示例，让观众直观看出 Computer Use 的真实业务价值。
     - 对比视频默认采用 **1× 原速播放** 呈现真实操作体感，秒表始终显示真实 wall-clock 耗时；非必要不加速。
     - **录屏与操控可视化状态信号**：在本机执行桌面录屏或前台自动化时，必须在主屏顶部菜单栏区（`y=2..26`，严格位于最终成片裁剪区 `y=32..981` 之外，绝不入画）挂载置顶彩色状态条，实时区分「🔵 准备/Agent 摆窗口」「🔴 正式录制/被测工具运行中（请勿动鼠/Esc）」「🟢 录制已结束/可操作电脑」，避免用户分不清停顿来源或误触中断。

## 三、常用命令

```sh
pnpm run build:driver                                   # 编译 macOS 原生守护进程到 bin/screendive-macos
pnpm run build && pnpm run typecheck && pnpm run test   # 改动后的最小完整验证
npm pack --dry-run                                      # 检查单包发布清单
npm publish --access public                             # 发布单包（先改版本号）
```
