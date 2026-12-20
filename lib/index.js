// dsh-go 原生插件：批量继续对话。
//
// 流程（单屏面板，一次看完一次发完）：
//   1. 输入框上方点「继续」胶囊 → 打开面板
//   2. 上方文本框默认填「继续 如果已全部完成就回复 OK」，可自由编辑
//   3. 下面模型下拉：默认「保持原会话模型」，也可选某个模型统一切换
//   4. 点「发送」→ 把文字发给所有未归档对话；选了模型就先切模型
//
// 目标会话用 sessionQuery.listSessions() 数全量（活的 + 已持久化的），
// 只排除归档的；sessionPersistence.list() 是异步的，不能当同步数组用。
//
// 运行在 DSH 引擎（Node）里；dsh-go App 按 package.json 的 dshGo 清单绘制界面。
// 表单提交值形状（App 文档 inputs.md）：event.value = { values: { 'data.text': …, 'data.model': … } }。
export const name = 'dsh-go-continue'

export function apply(ctx) {
  const isZh = (locale) => !String(locale).startsWith('en')

  // 惰性取服务：ctx.get() 每次重新解析，服务晚就绪也能拿到；缺失返回 undefined 不抛错。
  const service = (name) => {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }

  /** 默认消息文案：让每个对话继续，已全部完成就回 OK。用户可在输入框里改。 */
  const DEFAULT_TEXT = { zh: '继续 如果已全部完成就回复 OK', en: 'Continue. If everything is done, reply OK.' }
  const defaultText = (locale) => (isZh(locale) ? DEFAULT_TEXT.zh : DEFAULT_TEXT.en)

  /** 从 DSH 的 LLM 注册表读出所有 provider 下的模型。 */
  const fetchModels = async () => {
    const llm = service('llm')
    if (!llm || typeof llm.listProviders !== 'function') return []
    const providers = llm.listProviders()
    const results = await Promise.all(
      providers.map(async (provider) => {
        try {
          const models = await llm.listModels(provider.id)
          return {
            provider: provider.id,
            providerName: provider.name ?? provider.id,
            models: (models ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id }))
          }
        } catch {
          return { provider: provider.id, providerName: provider.name ?? provider.id, models: [] }
        }
      })
    )
    return results.filter((r) => r.models.length > 0)
  }

  /** 所有未归档的对话 id：全量（活的 + 已持久化的），排除归档、子代理、旁路对话。 */
  const listTargetSessionIds = async () => {
    const archived = new Set((service('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
    const seen = new Set()
    const out = []
    // 普通对话才发：子代理、旁路不是用户的对话列表成员；rewind 子会话按普通对话对待。
    const isOrdinary = (h) => h && h.origin !== 'subagent' && h.origin !== 'side'

    // 首选 sessionQuery：一次列全量逻辑语料（活的 + 已持久化的），不用逐个激活。
    try {
      const records = await service('sessionQuery')?.listSessions?.() ?? []
      for (const record of records) {
        const id = record?.header?.id
        if (!id || seen.has(id) || archived.has(String(id)) || !isOrdinary(record.header)) continue
        seen.add(id)
        out.push(id)
      }
      if (out.length > 0) return out
    } catch {}

    // 兜底 1：sessionPersistence 的快照列表（注意是异步的，必须 await）。
    try {
      const snapshots = await service('sessionPersistence')?.list?.() ?? []
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        if (!id || seen.has(id) || archived.has(String(id)) || !isOrdinary(snapshot.header)) continue
        seen.add(id)
        out.push(id)
      }
      if (out.length > 0) return out
    } catch {}

    // 兜底 2：只数当前活着的会话。
    try {
      for (const session of service('sessions')?.list?.() ?? []) {
        const id = session?.id ?? session?.header?.id
        if (!id || seen.has(id) || archived.has(String(id)) || !isOrdinary(session?.header)) continue
        seen.add(id)
        out.push(id)
      }
    } catch {}
    return out
  }

  /** 构造一条用户消息（DSH 消息形状）。 */
  const userMessage = (text) => ({
    id: `continue-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' }
  })

  /** 竞速兜底：超时用 fallback，不拖垮视图的 3 秒预算。 */
  const raced = (promise, ms, fallback) => Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ])

  ctx.inject(['dshGo'], (ctx) => {
    /** 视图写入的模型缓存；send 用下拉值（缓存下标）找回 provider/model。 */
    let modelCache = []

    // 胶囊点按：打开面板
    ctx.dshGo.on('continue-capsule', (scope, event) => {
      return { open: 'panel:continue-pick' }
    })

    ctx.dshGo.panel('continue-pick', {
      // 视图异步构建：拉模型列表和未归档对话数，限时 2.5 秒（桥的视图预算 3 秒）。
      view: async (scope, caps) => {
        const zh = isZh(caps.locale)
        const [groups, targets] = await raced(
          Promise.all([fetchModels(), listTargetSessionIds()]),
          2500,
          [[], []]
        )

        // 模型下拉：第一项保持原会话模型；其余每个模型一项，选中即统一切换。
        // options 的 value 必须非空且唯一，这里用缓存下标当 value。
        const options = [{ label: zh ? '保持原会话模型' : 'Keep session model', value: 'keep' }]
        modelCache = []
        for (const group of groups) {
          for (const model of group.models) {
            if (options.length >= 24) break
            options.push({ label: `${group.providerName} · ${model.name}`, value: String(modelCache.length) })
            modelCache.push({ provider: group.provider, model: model.id })
          }
          if (options.length >= 24) break
        }
        const listed = modelCache.length
        const total = groups.reduce((n, g) => n + g.models.length, 0)
        const truncated = listed < total

        return {
          v: 2,
          type: 'stack',
          title: zh ? '继续对话' : 'Continue',
          style: { card: 'plain', padding: 'S', gap: 'S' },
          children: [
            {
              type: 'form',
              submit: { id: 'send' },
              submitLabel: zh ? '发送' : 'Send',
              children: [
                {
                  type: 'textField',
                  label: zh ? '消息内容' : 'Message',
                  bind: 'data.text',
                  multiline: true,
                  maxLines: 6,
                  maxLength: 2000,
                  placeholder: defaultText(caps.locale),
                },
                {
                  type: 'select',
                  label: zh ? '模型' : 'Model',
                  bind: 'data.model',
                  options,
                  placeholder: zh ? '保持原会话模型' : 'Keep session model',
                },
              ],
            },
            {
              type: 'text',
              tone: 'muted',
              style: { size: 'caption' },
              text: zh
                ? `将发送到 ${targets.length} 个未归档对话${truncated ? '；模型只显示前 23 个' : ''}`
                : `Sends to ${targets.length} session(s)${truncated ? '; model list truncated' : ''}`,
            },
            { type: 'text', tone: 'muted', style: { size: 'caption' }, text: { $: 'data.lastResult' } },
            { type: 'text', tone: 'muted', style: { size: 'caption' }, text: { $: 'data.lastDetails' } },
          ],
        }
      },

      // 初始数据：文本框默认填默认文案（可编辑），模型默认保持原会话模型。
      data: (scope, emit, caps) => {
        emit({ text: defaultText(caps.locale), model: 'keep', lastResult: '', lastDetails: '' })
        return () => {}
      },

      actions: {
        // 发送：一屏一次发完。值形状见 App 文档 inputs.md 的「绑定路径与提交形状」。
        send: (scope, event) => {
          const zh = isZh(event.locale)
          const values = event.value && typeof event.value === 'object' && event.value.values && typeof event.value.values === 'object'
            ? event.value.values
            : {}
          const raw = typeof values['data.text'] === 'string' ? values['data.text'].trim() : ''
          const text = raw || defaultText(event.locale)
          const picked = typeof values['data.model'] === 'string' ? values['data.model'] : 'keep'
          const entry = picked === 'keep' ? undefined : modelCache[Number(picked)]
          const target = entry && entry.provider && entry.model ? entry : undefined

          const controller = service('sessionController')
          const agents = service('agents')

          const work = (async () => {
            const targets = await listTargetSessionIds()
            const ok = []
            const failed = []
            const reasons = []

            for (const id of targets) {
              try {
                // 先找活着的 agent（正开着的对话，不需要 sessionController）
                let agent = agents?.get?.(id)
                if (agent) {
                  if (target && agent.model?.select) {
                    agent.model.select({ provider: target.provider, model: target.model })
                  }
                  agent.steer(userMessage(text))
                  ok.push(id)
                  continue
                }

                // 没活着的：需要 sessionController 来 resume
                if (!controller) {
                  failed.push(id)
                  reasons.push(`${id}: session controller not ready`)
                  continue
                }
                const found = await controller.resolveAgent(id)
                if ('error' in found) {
                  failed.push(id)
                  reasons.push(`${id}: ${found.error?.message ?? found.error?.code ?? 'unknown'}`)
                  continue
                }
                agent = found.agent
                if (target && agent.model?.select) {
                  agent.model.select({ provider: target.provider, model: target.model })
                }
                await controller.prompt({
                  requestId: `continue-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
                  sessionId: id,
                  mode: 'queue',
                  content: [{ type: 'text', text }]
                }, new AbortController().signal)
                ok.push(id)
              } catch (error) {
                failed.push(id)
                reasons.push(`${id}: ${String(error?.message ?? error)}`)
              }
            }
            return { ok, failed, reasons }
          })()

          return {
            pending: { label: zh ? '正在发送' : 'Sending', timeoutMs: 60_000 },
            result: async () => {
              const { ok, failed, reasons } = await work
              const msg = failed.length === 0
                ? zh ? `已发送到 ${ok.length} 个对话` : `Sent to ${ok.length} session(s)`
                : zh ? `已发送 ${ok.length} 个，失败 ${failed.length} 个` : `Sent ${ok.length}, failed ${failed.length}`
              // toast 和 patch 要分开返回：带 type 的对象会把同级的 toast 丢掉。
              return [
                { toast: msg },
                {
                  type: 'patch',
                  id: 'continue-pick',
                  data: {
                    lastResult: msg,
                    lastDetails: reasons.join('\n'),
                    text,
                    model: picked
                  }
                }
              ]
            }
          }
        }
      }
    })
  })
}
