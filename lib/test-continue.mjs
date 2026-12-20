// 本地回归测试：验证 dsh-go-continue 的发送目标与默认文案。
// 运行：node /root/.dsh/dsh-go/plugins/dsh-go-continue/lib/test-continue.mjs
//
// 只用假的引擎服务，不碰真实会话、不真的发消息。
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'

const DIR = '/root/.dsh/dsh-go/plugins/dsh-go-continue'
const PANEL = 'continue-pick'

let failures = 0
const fail = (msg) => { failures += 1; console.error(`FAIL: ${msg}`) }
const ok = (msg) => console.log(`  ✓ ${msg}`)

// 全量语料：live + persisted 混在一起；含归档、子代理、旁路、rewind。
// 预期只有 a/b/c/d/e 这 5 个「普通且未归档」的会被发送。
const records = [
  { header: { id: 'a', origin: undefined }, live: true,  persisted: true },
  { header: { id: 'b', origin: 'rewind' },  live: false, persisted: true },
  { header: { id: 'c' },                    live: false, persisted: true },
  { header: { id: 'archived-1' },           live: false, persisted: true },
  { header: { id: 'sub-1', origin: 'subagent' }, live: true, persisted: true },
  { header: { id: 'side-1', origin: 'side' },    live: false, persisted: true },
  { header: { id: 'd' },                    live: true,  persisted: false },
  { header: { id: 'e' },                    live: false, persisted: true },
]
const archived = new Set(['archived-1'])

const prompted = []
const steered = []
const services = {
  workspaceRegistry: { archivedSessionIds: [...archived] },
  sessionQuery: { async listSessions() { return records.map((r) => ({ ...r, header: { ...r.header } })) } },
  sessionPersistence: { async list() { return [] } },
  sessions: { list: () => records.filter((r) => r.live).map((r) => ({ id: r.header.id, header: { ...r.header } })) },
  agents: { get: (id) => (id === 'a' ? { model: { select() {} }, steer: (m) => steered.push(id) } : undefined) },
  sessionController: {
    async resolveAgent(id) { return { agent: { model: { select() {} } } } },
    async prompt(req) { prompted.push(req.sessionId) },
  },
  llm: { listProviders: () => [], listModels: async () => [] },
}

const host = createTestHost({ dir: DIR, services })
const mod = await import(`${DIR}/lib/index.js`)
await mod.apply(host.ctx)

// 1) 默认文案
{
  const feed = host.subscribe(PANEL, {})
  const text = feed.data?.text
  if (text !== '继续 如果已全部完成就回复 OK') fail(`默认文案应为「继续 如果已全部完成就回复 OK」，实际 ${JSON.stringify(text)}`)
  else ok('默认文案正确且可编辑（占位与初值一致）')
}

// 2) 视图统计数 = 普通且未归档的全量（5 个），排除归档/子代理/旁路
{
  const res = await host.view(PANEL, {})
  const caption = JSON.stringify(res.view)
  if (!caption.includes('将发送到 5 个未归档对话')) fail(`视图应显示 5 个未归档对话，实际视图片段：${caption.slice(0, 200)}`)
  else ok('视图统计到全部 5 个普通未归档对话')
  if (caption.includes('archived-1') || caption.includes('sub-1') || caption.includes('side-1')) fail('归档/子代理/旁路不应出现在视图里')
}

// 3) 发送：活着的 a 走 steer，其余走 controller.prompt；归档/子代理/旁路一个都不碰
{
  const res = await host.invoke(PANEL, { action: 'send', value: { values: {} }, locale: 'zh-CN' })
  if (res.pending === undefined) fail('发送应走 pending 延后结果')
  else {
    const settled = await res.settled
    if (settled?.t !== 'done') fail(`发送未完成：${JSON.stringify(settled)}`)
    else {
      const expectedPrompt = ['b', 'c', 'd', 'e']
      const gotPrompt = [...prompted].sort()
      if (JSON.stringify(gotPrompt) !== JSON.stringify(expectedPrompt)) fail(`应 prompt ${expectedPrompt}，实际 ${JSON.stringify(gotPrompt)}`)
      else ok(`未活着的 4 个对话都通过 controller 发送`)
      if (!steered.includes('a')) fail('活着的对话 a 应走 steer')
      else ok('活着的对话走 steer')
      for (const bad of ['archived-1', 'sub-1', 'side-1']) {
        if (prompted.includes(bad) || steered.includes(bad)) fail(`${bad} 不应被发送`)
      }
      ok('归档/子代理/旁路对话一律不发送')
      const toast = settled.effects?.find((e) => e.type === 'toast')?.text ?? ''
      if (!toast.includes('5')) fail(`toast 应报告 5 个，实际 ${JSON.stringify(toast)}`)
      else ok('toast 报告发送 5 个')
    }
  }
}

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
