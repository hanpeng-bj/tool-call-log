import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

/**
 * tool-call-log：每轮（turn）结束时，把本轮主循环发生过的每次工具调用
 * 追加到 ~/.claude/tool-calls.log，供事后复盘。
 *
 * 每条记录四行（输出已展平为单行）：ISO 8601 时间戳（本地时区，如
 * 2026-12-27T12:02:13.698+08:00）/ 工具名 / JSON.stringify(输入参数，
 * 截断 2000 字符并打码常见密钥) / 输出文本（展平后截断 500 字符）；
 * 记录之间恰一个空行，文件末尾保留一个空行。跨天落盘时先插一行
 * 「===== 日期 =====」分隔；日志超过 4 MiB 自动轮转为
 * tool-calls.log.yyyy-mm-dd.N 保留旧档。本轮没有工具调用则不写。
 * subagent 内部的调用不记。写日志失败（含并发重试耗尽）都静默吞掉，
 * 不影响主流程。日志面板的折叠偏好跨会话保持（$.store）。
 *
 * 追加语义：$.fs.write 是全量覆写，读旧内容拼接写回；分段按字节读
 * （文本模式会在 UTF-8 字符中间切出 U+FFFD）；并发会话用 ifVersion
 * 条件写，被抢先则重读重拼（最多 3 次）。
 *
 * 界面（同一份 atom 状态，两处渲染）：
 * - AbovePrompt 横幅（主显示，任何终端宽度可见）：日志面板（可折叠，
 *   [-]/[+]）+ 绿色总结框 + 常驻的 HUD 状态栏开关行（[HUD−]/[HUD+]，
 *   翻转 claude-hud config.json 的扩展行）；
 * - Pane「工具调用日志」：宽终端 dock 显示明细。
 * 命令：/tool-log 唤出 dock 面板；/hud-toggle 键盘翻转状态栏。
 * （$.ui.status 在本机与引擎 pinned 提示行同区不可见，弃用。）
 */

type PendingRecord = {
  ts: string
  name: string
  input: string
  text: string
}

/** 面板里一行调用的显示数据 */
type CallLine = {
  name: string
  summary: string
}

// 本轮落盘缓冲：tool.call 逐条压入，turn.complete（或 mid-turn 的
// prompt.submit）统一写日志后清空
let pending: PendingRecord[] = []

// 面板/横幅状态（$.state 承载，热重载保留）
const calls = atom({ plugin: 'tool-call-log', key: 'calls' } as const, [] as CallLine[])
const written = atom({ plugin: 'tool-call-log', key: 'written' } as const, null as number | null)
const collapsed = atom({ plugin: 'tool-call-log', key: 'collapsed' } as const, false)
// 展开态滚动跟尾状态：false=跟尾（新调用自动滚到底）；true=用户翻历史中（钉住）
const scrollPinned = atom({ plugin: 'tool-call-log', key: 'scrollPinned' } as const, false)

// band 的 requestId：render hook 里记下，tool.call 跟尾时 $.ui.scroll 需要
let bandRequestId: string | undefined

// 跟尾滚动的延迟定时器：新的调用到来会取消上一个，prompt.submit 也会取消
let followTimer: { cancel: () => void } | undefined

const OUTPUT_LIMIT = 500
const INPUT_LIMIT = 2000

// 事件上工具名与引擎保留字段之外的部分就是工具输入参数（引擎把参数平铺在 e 上）
const RESERVED = new Set(['tool', 'tool_use_id', 'agentId', 'consent', 'requestMeta'])

// 参数摘要：按这些键的优先级取第一个字符串值
const SUMMARY_KEYS = [
  'command',
  'file_path',
  'pattern',
  'path',
  'query',
  'url',
  'skill',
  'command_name',
  'description',
  'notebook_path',
] as const

// 摘要里更好看的键名（file_path → file，贴近设计稿）
const KEY_LABELS: Record<string, string> = { file_path: 'file', notebook_path: 'notebook' }

const SUMMARY_MAX = 60

// 明细超过这么多条才显示「滚轮翻看」提示（窗口由引擎滚动承载，行数不限）
const VISIBLE_LIMIT = 3

// 常见密钥格式打码（与本机 protect-sensitive 钩子同思路）
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***'],
  [/ghp_[A-Za-z0-9]{20,}/g, 'ghp_***'],
  [/gho_[A-Za-z0-9]{20,}/g, 'gho_***'],
  [/gh[sur]_[A-Za-z0-9]{20,}/g, 'gh***'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox-***'],
  [/AKIA[A-Z0-9]{16}/g, 'AKIA***'],
  [/AIza[A-Za-z0-9_-]{30,}/g, 'AIza***'],
  [/LTAI[A-Za-z0-9]{12,}/g, 'LTAI***'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'JWT-***'],
  [/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, 'Bearer ***'],
  [/Basic\s+[A-Za-z0-9+/=]{16,}/gi, 'Basic ***'],
]

// 键名含敏感语义的字段值整体替换（正则只覆盖已知格式，键值形态兜底）
const SENSITIVE_KEY = /token|password|passwd|secret|authorization|api[-_]?key|credential/i

/** 展平为单行（记录格式以空行作分隔符，输出内的换行必须消掉） */
function flatten(text: string): string {
  return text.replace(/\r?\n/g, ' ').trim()
}

/** 截断到 max 字符，超出以 … 收尾 */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 打码常见密钥字符串 */
function redact(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function summarize(input: Record<string, unknown>): string {
  let raw: string | null = null
  for (const key of SUMMARY_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value !== '') {
      raw = `${KEY_LABELS[key] ?? key}: ${flatten(value)}`
      break
    }
  }
  // 兜底：跳过保留字段取第一个字符串值；仍没有则整个输入 JSON（判型必须看值，键恒为 string）
  if (raw === null) {
    const entry = Object.entries(input).find(
      ([key, value]) => typeof value === 'string' && value !== '' && !RESERVED.has(key),
    )
    if (entry !== undefined) {
      raw = `${entry[0]}: ${flatten(entry[1] as string)}`
    }
  }
  if (raw === null) {
    try {
      raw = JSON.stringify(input)
    } catch {
      return ''
    }
  }
  // 屏显摘要与文件日志同一脱敏标准：横幅/面板里也不出现明文密钥（先打码再截断，
  // 避免密钥恰在截断边界留下半截明文）
  return clip(redact(raw), SUMMARY_MAX)
}

function serializeInput(e: Record<string, unknown>): string {
  const input: Record<string, unknown> = { ...e }
  for (const key of RESERVED) delete input[key]
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    sanitized[key] = typeof value === 'string' && SENSITIVE_KEY.test(key) ? '***' : value
  }
  try {
    return clip(redact(JSON.stringify(sanitized)), INPUT_LIMIT)
  } catch {
    return ''
  }
}

/** 中文数量词：1→一、2→两、3→三…… >10 用数字 */
function cnCount(n: number): string {
  const cn = ['', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十']
  return n >= 1 && n <= 10 ? (cn[n] ?? String(n)) : String(n)
}

async function homeDir($: EngineInterface): Promise<string | undefined> {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
}

async function logFilePath($: EngineInterface): Promise<string | undefined> {
  const home = await homeDir($)
  return home === undefined ? undefined : `${home}/.claude/tool-calls.log`
}

// —— claude-hud 状态栏折叠（实证：config.json 的 display.show* 键控制扩展行）——

const HUD_TOGGLE_KEYS = [
  'showConfigCounts',
  'showTools',
  'showSkills',
  'showTokenBreakdown',
] as const

async function hudConfigPath($: EngineInterface): Promise<string | undefined> {
  const home = await homeDir($)
  return home === undefined ? undefined : `${home}/.claude/plugins/claude-hud/config.json`
}

// 重绘高频，按 mtime 缓存读取结果；读到半截 JSON（claude-hud 正在写）时沿用缓存避免闪烁
let hudCache: { mtimeMs: number; expanded: boolean } | null = null

async function readHudExpanded($: EngineInterface): Promise<boolean | undefined> {
  try {
    const path = await hudConfigPath($)
    if (path === undefined) {
      return undefined
    }
    const stat = await $.fs.stat(path)
    if (hudCache !== null && hudCache.mtimeMs === stat.mtimeMs) {
      return hudCache.expanded
    }
    const config = JSON.parse(await $.fs.read(path)) as { display?: Record<string, unknown> }
    const expanded = config.display?.showTools !== false
    hudCache = { mtimeMs: stat.mtimeMs, expanded }
    return expanded
  } catch {
    return hudCache?.expanded
  }
}

/** 翻转 claude-hud 的展开行；写失败静默（状态栏保持原样） */
async function toggleHud($: EngineInterface): Promise<void> {
  try {
    const path = await hudConfigPath($)
    if (path === undefined) {
      return
    }
    const config = JSON.parse(await $.fs.read(path)) as { display?: Record<string, unknown> }
    if (!config.display) {
      config.display = {}
    }
    const nowExpanded = config.display.showTools !== false
    for (const key of HUD_TOGGLE_KEYS) {
      config.display[key] = !nowExpanded
    }
    await $.fs.write(path, JSON.stringify(config, null, 2))
    hudCache = null // 立即失效缓存，下次渲染读新状态
  } catch {
    // 静默：翻不动就不翻，不影响任何主流程
  }
}

// 日志超过此大小即轮转（与 $.fs.read 单次 4 MiB 上限对齐）
const ROTATE_LIMIT = 4 * 1024 * 1024

/** 日志超过 4 MiB 时轮转：改名 tool-calls.log.yyyy-mm-dd.N 保留旧档，新开空文件 */
async function rotateIfNeeded($: EngineInterface, path: string): Promise<boolean> {
  if (!(await $.fs.exists(path))) {
    return false
  }
  const stat = await $.fs.stat(path)
  if ((stat.size ?? 0) < ROTATE_LIMIT) {
    return false
  }
  const stamp = localDateStamp(Date.now())
  for (let n = 1; n <= 500; n++) {
    const target = `${path}.${stamp}.${n}`
    if (!(await $.fs.exists(target))) {
      await $.fs.rename(path, target)
      return true
    }
  }
  throw new Error('tool-call-log: 轮转编号耗尽')
}

/**
 * 把 pending 缓冲追加写入日志并清空缓冲，返回写入条数（缓冲为空返回 undefined）。
 * 条件写重试：别的会话先写了（isSet=false）就重读重拼，最多 3 次，耗尽抛错由调用方静默。
 * 落盘前处理（判重全部基于真实旧内容，多会话/热重载安全）：批内跨零点逐条插
 * 「===== 日期 =====」分隔行、首条分隔行按旧内容去重、UTC→本地格式切换只说明一次；
 * 超过 4 MiB 先轮转旧档，轮转失败仅跳过轮转，绝不影响本轮记录落盘。
 */
async function flushPending($: EngineInterface): Promise<number | undefined> {
  const count = pending.length
  if (count === 0) {
    return undefined
  }
  const firstDay = pending[0] !== undefined ? pending[0].ts.slice(0, 10) : null
  // 逐条组装：dayHeader 是首条的分隔行（写盘时按旧内容判重决定去留，多会话/
  // 热重载安全），批内跨零点的分隔行直接进 body
  let dayHeader = ''
  let body = ''
  let prevDay: string | null = null
  for (const record of pending) {
    const day = record.ts.slice(0, 10)
    if (day !== prevDay) {
      const header = `===== ${day} =====\n\n`
      if (prevDay === null) {
        dayHeader = header
      } else {
        body += header
      }
      prevDay = day
    }
    body += `${record.ts}\n${record.name}\n${record.input}\n${record.text}\n\n`
  }
  // 快照后清空缓冲：落盘全程任何一步失败都会恢复 pending，本轮记录绝不静默丢失
  //（下轮 turn.complete 或 mid-turn 的 prompt.submit 会再次 flushPending 重试）
  const snapshot = pending.slice()
  pending = []

  const path = await logFilePath($)
  if (path === undefined) {
    pending = snapshot
    return undefined
  }

  try {
    // 轮转（容错）：被并发会话挡住（EBUSY 等）或编号耗尽时仅跳过轮转，
    // 照常追加写旧文件；下轮落盘再试轮转
    try {
      await rotateIfNeeded($, path)
    } catch {
      // 静默跳过轮转
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      // 写入模式（并发首写竞态的修复）：create=文件不存在，用 ifVersion:0
      // 原子建文件（被抢先说明另一会话刚建了，重读重拼走追加，绝不覆盖）；
      // cas=文件存在且引擎返回了 version，条件追加；plain=文件存在但引擎未
      // 返回 version，无从 CAS，降级普通写（这类环境本就无并发保护）
      let mode: 'create' | 'cas' | 'plain' = 'create'
      let old = ''
      let version: number | undefined
      if (await $.fs.exists(path)) {
        const stat = await $.fs.stat(path)
        version = stat.version
        mode = version === undefined ? 'plain' : 'cas'
        // 分段按字节读：$.fs.read 的 offset/length 是字节语义，文本模式会把
        // 跨段边界的多字节 UTF-8 字符切成 U+FFFD，回写后永久腐化文件
        const parts: Uint8Array[] = []
        const step = 3 * 1024 * 1024
        let offset = 0
        while (offset < stat.size) {
          const length = Math.min(step, stat.size - offset)
          const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
          parts.push(Uint8Array.fromBase64(base64))
          offset += length
        }
        const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
        const bytes = new Uint8Array(total)
        let position = 0
        for (const part of parts) {
          bytes.set(part, position)
          position += part.byteLength
        }
        old = new TextDecoder().decode(bytes)
      }

      // 中间前缀（插在旧内容与本轮记录之间）：
      // - UTC→本地切换说明：一次性（标记在写入成功后才落，竞态落败不丢说明行），
      //   偏移串从当前时区派生而非硬编码
      // - 首条日期头：旧内容还没有同日分隔行才带（判重基于真实旧内容）
      let middle = ''
      if (old !== '') {
        const switched = await $.store.get('tsLocalSwitched')
        if (switched === undefined) {
          middle += `----- 此行之后时间戳为本地时区（${localOffsetSuffix(Date.now())}），之前为 UTC -----\n\n`
        }
      }
      if (firstDay !== null && !old.includes(`===== ${firstDay} =====`)) {
        middle += dayHeader
      }

      const payload = old + middle + body
      if (mode === 'create') {
        const result = await $.fs.write(path, payload, { ifVersion: 0 })
        if (result.isSet) {
          await markTsSwitched($)
          return count
        }
      } else if (mode === 'cas' && version !== undefined) {
        const result = await $.fs.write(path, payload, { ifVersion: version })
        if (result.isSet) {
          await markTsSwitched($)
          return count
        }
      } else {
        await $.fs.write(path, payload)
        await markTsSwitched($)
        return count
      }
      // 别的会话先写了：重读重拼再试
    }
    throw new Error('tool-call-log: 日志追加在并发写入下重试耗尽')
  } catch (err) {
    pending = snapshot // 落盘全程失败：恢复缓冲，本轮记录留待下次落盘重试
    throw err
  }
}

/** 切换说明行已成功写入日志后才置标记（先落盘后标记，竞态落败不丢说明行） */
async function markTsSwitched($: EngineInterface): Promise<void> {
  await $.store.set('tsLocalSwitched', localDateStamp(Date.now())).catch(() => {})
}

export const register: Register = on => {
  // 注册命令并尝试打开 dock 面板（宽终端可见；重复 open 同一 id 只是刷新标题）
  on('session.start', async ($, e, next) => {
    const ran = await next(e)
    await $.command.register({ name: 'tool-log', description: '打开工具调用日志面板' })
    await $.command.register({ name: 'hud-toggle', description: '折叠/展开 claude-hud 状态栏扩展行' })
    await $.ui
      .open({ id: 'tool-log-pane', title: '工具调用日志', rows: 12, columns: 64 })
      .catch(() => {})
    // 折叠偏好跨会话：上次存过就从 store 恢复
    await $.store
      .get('collapsed')
      .then(saved => {
        if (typeof saved === 'boolean') {
          return update($, collapsed, () => saved)
        }
        return undefined
      })
      .catch(() => {})
    return ran
  }).catch(($, e, next) => next(e))

  // /tool-log：用户主动唤出面板（回答用户输入的 open 不受 144 列门槛限制）
  on('command.run', { command: 'tool-log' }, async ($, e, next) => {
    const opened = await $.ui
      .open({ id: 'tool-log-pane', title: '工具调用日志', rows: 12, columns: 64 })
      .catch(() => ({ isPlaced: false as const }))
    void next(e)
    return {
      text: opened.isPlaced
        ? '「工具调用日志」面板已打开（再按 Ctrl+X Tab 可切换/关闭）。'
        : '面板暂未能放置（终端宽度或布局不足），明细请看提示符上方的日志框。',
    }
  }).catch(($, e, next) => next(e))

  // /hud-toggle：键盘一键折叠/展开状态栏（不依赖任何面板）
  on('command.run', { command: 'hud-toggle' }, async ($, e, next) => {
    const before = await readHudExpanded($)
    await toggleHud($)
    const after = await readHudExpanded($)
    void next(e)
    const state = after === undefined ? '未知' : after ? '展开' : '折叠'
    return {
      text:
        before === after
          ? `claude-hud 配置未能翻转（当前：${state}），请检查 ~/.claude/plugins/claude-hud/config.json`
          : `claude-hud 状态栏已${state}——下一条消息后状态栏刷新生效。`,
    }
  }).catch(($, e, next) => next(e))

  // 新一轮提示提交。mid-turn 的排队消息也会触发本事件（PromptSubmitInput 没有
  // agentId，只有主循环会来）：先把已累积的缓冲落盘，再清面板——记录不丢，
  // 且轮末 [OK] 条数与面板可见行保持一致
  on('prompt.submit', async ($, e, next) => {
    const ran = await next(e)
    try {
      await flushPending($)
    } catch {
      // 静默：落盘失败不影响界面重置
    }
    await update($, calls, () => [])
    await update($, written, () => null)
    await update($, scrollPinned, () => false)
    // 取消上一轮残留的跟尾定时器，避免对空面板发滚动
    followTimer?.cancel()
    followTimer = undefined
    return ran
  }).catch(($, e, next) => next(e))

  // 只观察，不拦截：登记到落盘缓冲，并实时追加到界面
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if ((e as Record<string, unknown>).agentId === undefined) {
      const input = e as unknown as Record<string, unknown>
      pending.push({
        ts: await isoNow($),
        name: e.tool,
        input: serializeInput(input),
        text: clip(redact(flatten(String(ran.text ?? ''))), OUTPUT_LIMIT),
      })
      await update($, calls, list => [...list, { name: e.tool, summary: summarize(input) }])
      // 跟尾：未钉住（用户没在翻历史）时把 band 窗口滚到最新记录；延迟让树重绘
      // 完成后再滚。定时器可取消，到点复查状态——消解「排定后用户翻历史被强行
      // 拉回底部」的竞态
      if (!(await read($, scrollPinned)) && bandRequestId !== undefined) {
        const band = bandRequestId
        followTimer?.cancel()
        followTimer = $.clock.after(50, () => {
          followTimer = undefined
          void (async () => {
            try {
              // 复查：期间用户可能已翻历史（钉住），或新一轮已清空列表
              if ((await read($, scrollPinned)) || (await read($, calls)).length === 0) {
                return
              }
              // 滚动目标用本插件最后一条明细的 key（而非整带 end）：band 上有
              // 其他插件的行时，也能准确把最新记录滚进窗口
              await $.ui.scroll({ in: band, to: { key: 'last-call' } })
            } catch {
              // 静默：滚动失败不影响主流程
            }
          })()
        })
      }
    }
    return ran
  }).catch(($, e, next) => next(e))

  // 主循环每轮结束（等价于 Stop 时机）统一落盘；先放行引擎，再写日志、更新界面
  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if ((e as Record<string, unknown>).agentId === undefined) {
      try {
        const count = await flushPending($)
        if (count !== undefined) {
          await update($, written, () => count) // [OK] 行
        }
      } catch {
        // 静默：写日志失败不中断主流程（面板不显示 [OK]）
      }
    }
    return ran
  }).catch(($, e, next) => next(e))

  // dock 面板（宽终端）：逐条明细 + [OK] 行
  on('ui.render', { component: 'Pane', requestId: 'tool-log-pane' }, async ($, e, next) => {
    const list = await read($, calls)
    const ok = await read($, written)
    if (list.length === 0 && ok === null) {
      return next(e)
    }

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column" gap="xs" paddingX={1}>
        {list.map((call, i) => (
          <Box key={String(i)} gap="sm">
            <Text color="green">&gt;</Text>
            <Text color="green">{call.name}</Text>
            <Text dimColor>{call.summary}</Text>
          </Box>
        ))}
        {ok !== null && (
          <Box marginTop="xs">
            <Text dimColor>[OK] 已写入 tool-calls.log（{ok} 条）</Text>
          </Box>
        )}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // 观察用户的 band 滚动：滚到底部（或越过）解除「钉住」，向上翻历史则钉住；
  // 放行 next(e)，真正的滚动由引擎窗口完成（树超预算时引擎自带滚动窗口，
  // 滚轮/方向键/点击都能滚到全部行，包括标题/总结框/HUD 行）。
  // 只认「人」的滚动（origin=person）：其他插件的 $.ui.scroll 程序化移动
  // 整条 band 不改钉住状态；atBottom 按整条 band 树算（引擎给的 offset/
  // bodyRows/contentRows 是整带的），band 上只有本插件行时精确，有别的
  // 插件行时是近似
  on('ui.scroll', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.origin.kind === 'person') {
      const atBottom = e.offset + e.bodyRows >= e.contentRows
      await update($, scrollPinned, () => !atBottom)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // 主显示：日志面板（可折叠）+ 总结框 + 常驻 HUD 开关行
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandRequestId = e.requestId // 记下 band id，tool.call 跟尾滚动用
    const list = await read($, calls)
    const ok = await read($, written)
    const isCollapsed = await read($, collapsed)
    const hudOpen = await readHudExpanded($)

    const hasLog = list.length > 0 || ok !== null
    if (!hasLog && hudOpen === undefined) {
      return next(e)
    }

    const { Box, Text, Button } = $.ui.resolve(e)

    // 开关行：每个开关是「[按钮] 标签」，将来新增开关时在 hudRow 里依次追加
    // 「│ 分隔符 + [按钮] 标签」即可（如 [ XXX− ] XXXX │ [ YYY+ ] YYYY）
    const hudRow =
      hudOpen === undefined ? null : (
        <Box gap="sm">
          <Button
            key="hud-toggle"
            label={hudOpen ? 'HUD−' : 'HUD+'}
            onPress={() => {
              void toggleHud($).catch(() => {})
            }}
          />
          <Text dimColor>状态栏</Text>
        </Box>
      )

    if (!hasLog) {
      return hudRow ?? next(e)
    }

    const counts = new Map<string, number>()
    for (const call of list) {
      counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
    }
    const names = [...counts.keys()]
    const summaryText = `本轮调用了 ${names.map(name => `${name}(${counts.get(name) ?? 0})`).join('、')} ${cnCount(names.length)}个工具`

    const logPart = isCollapsed ? (
      <Box borderStyle="round" borderColor="green" paddingX={1} gap="sm">
        <Button
          key="expand"
          label="+"
          hotkey="+"
          onPress={() => {
            void update($, collapsed, () => false)
              .then(() => $.store.set('collapsed', false))
              .catch(() => {})
          }}
        />
        <Text color="green" bold>{summaryText}</Text>
      </Box>
    ) : (
      <Box flexDirection="column" gap="sm">
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Box gap="sm">
            <Button
              key="collapse"
              label="-"
              hotkey="-"
              onPress={() => {
                void update($, collapsed, () => true)
                  .then(() => $.store.set('collapsed', true))
                  .catch(() => {})
              }}
            />
            <Text color="cyan" bold>
              ▣ 工具调用日志
            </Text>
          </Box>
          {list.length > VISIBLE_LIMIT && (
            <Text dimColor>… 共 {list.length} 条（滚轮翻看全部）</Text>
          )}
          {list.map((call, i) => (
            <Box key={i === list.length - 1 ? 'last-call' : String(i)} gap="sm">
              <Text color="green">&gt;</Text>
              <Text color="green">{call.name}</Text>
              <Text dimColor>{call.summary}</Text>
            </Box>
          ))}
          {ok !== null && (
            <Box marginTop="xs">
              <Text dimColor>[OK] 已写入 tool-calls.log（{ok} 条）</Text>
            </Box>
          )}
        </Box>
        <Box borderStyle="round" borderColor="green" paddingX={1}>
          <Text color="green" bold>{summaryText}</Text>
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column" gap="xs">
        {logPart}
        {hudRow}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}

/** 本地时区的 ISO 8601 时间戳（带 ±HH:MM 偏移，如 2026-12-27T12:02:13.698+08:00） */
function localIso(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** 本地日期 yyyy-mm-dd */
function localDateStamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 当前时区的 ±HH:MM 偏移串（如 +08:00），不硬编码任何具体时区 */
function localOffsetSuffix(ms: number): string {
  const offsetMin = -new Date(ms).getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

async function isoNow($: EngineInterface): Promise<string> {
  try {
    return localIso(await $.clock.now())
  } catch {
    return localIso(Date.now())
  }
}
