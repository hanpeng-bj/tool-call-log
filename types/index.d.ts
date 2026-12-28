declare module 'claude-code' {
  interface PluginState {
    'tool-call-log': {
      /** 本轮的调用清单（面板逐条显示，prompt.submit 时清空） */
      calls: { name: string; summary: string }[]
      /** 本轮已落盘到 tool-calls.log 的条数；null 表示尚未落盘 */
      written: number | null
      /** 横幅是否折叠：true 时只显示总结行，false 显示完整面板 */
      collapsed: boolean
      /** 横幅展开态是否「钉住」：true=用户在翻历史（不自动跟尾）；滚回底部自动解除 */
      scrollPinned: boolean
    }
  }
}
