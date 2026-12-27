# tool-call-log

Claude Code 插件（mod）：每轮对话结束时把本轮发生过的每次工具调用追加到
`~/.claude/tool-calls.log`，并在提示符上方实时显示调用面板，供事后复盘。
纯 mod 引擎标准能力实现（`$.fs` / `$.store` / `ui.render`），无外部依赖。

## 功能

- **日志落盘**：轮结束时机统一写入，四行一条——本地时区 ISO 8601 时间戳 /
  工具名 / 输入参数（JSON，截断 2000 字符并打码常见密钥格式）/ 输出文本
  （展平单行，截断 500 字符）；记录之间空行分隔；本轮无工具调用则不写
- **并发安全**：`ifVersion` 条件写 + 失败恢复重试，多个 Claude Code 会话共享
  同一日志互不覆盖；分段字节读防腐化；任何落盘失败都静默吞掉，绝不影响主流程
- **按天分隔 / 自动轮转**：跨天落盘自动插入 `===== 日期 =====` 分隔行（批内跨
  零点也能正确切分）；日志超 4 MiB 自动轮转为 `tool-calls.log.yyyy-mm-dd.N`
  保留旧档
- **实时面板**：提示符上方显示本轮调用明细（工具名绿色 + 参数摘要）、落盘
  `[OK]` 行、按工具计数的总结框；`[-]`/`[+]` 折叠展开，折叠偏好跨会话保持
- **状态栏联动**：面板内一键翻转 claude-hud 状态栏的扩展行（`[HUD−]`/`[HUD+]`）
- **命令**：`/tool-log` 唤出停靠面板；`/hud-toggle` 键盘折叠/展开状态栏

## 日志示例

```
===== 2026-12-27 =====

2026-12-27T12:02:13.698+08:00
Bash
{"command":"ls -la","description":"列出目录"}
total 24
drwxr-xr-x 1 user 197121 0 Dec 27 12:00 .

2026-12-27T12:02:14.102+08:00
Read
{"file_path":"C:\\work\\main.py"}
1  import os
```

## 安装

在 Claude Code 里执行：

```
/plugin marketplace add hanpeng-bj/tool-call-log
/plugin install tool-call-log@tool-call-log
```

或者以开发模式直接加载源码目录：

```
claude --plugin-dir <本仓库克隆路径>
```

## 隐私与留存

- 日志内容是本机**全部会话的工具调用明文记录**（命令、路径、文件内容片段、
  工具输出），随轮转档长期累积——把它当作敏感文件对待，备份/同步盘注意范围
- 输入与输出都经过常见密钥格式打码（sk-、ghp_/ghs_/ghu_/ghr_、JWT、AIza、
  LTAI、AKIA、Bearer/Basic、`xox-` 等），键名含 token/password/secret/
  authorization/api-key/credential 的字符串值整体替换为 `***`；但**非常规格式
  的密钥无法识别**，请勿依赖打码作为唯一防线
- 轮转旧档（`tool-calls.log.yyyy-mm-dd.N`）当前无自动清理上限，定期手动清理
  `~/.claude/tool-calls.log*` 即可

## 说明

- 面板按钮需终端宽度 ≥144 列才会自动停靠（跑过一次 `/tool-log` 后降为 ≥110 列）；
  提示符上方的横幅不受宽度限制
- 时间戳为本地时区（±HH:MM 偏移的 ISO 8601）；2026-12-27 之前的记录为 UTC 格式
- subagent 内部的工具调用不单独记录（主循环只看到 Agent 工具本身的一条）

## License

MIT
