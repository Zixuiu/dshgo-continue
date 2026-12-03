// A local dsh-go plugin that sends "继续" to all unarchived sessions
export const name = 'dsh-continue'

export function apply(ctx) {
  let sessionController = null
  let workspaceRegistry = null

  // Engine-side session controller
  ctx.inject(['sessionController'], (injectedCtx) => {
    sessionController = injectedCtx.sessionController
  })

  // Workspace registry for archived session ids
  ctx.inject(['workspaceRegistry'], (injectedCtx) => {
    workspaceRegistry = injectedCtx.workspaceRegistry
  })

  // Native UI registration (bridge host only)
  ctx.inject(['dshGo'], (injectedCtx) => {
    injectedCtx.dshGo.on('continue', async (scope, event) => {
      if (!sessionController || !workspaceRegistry) {
        return {}
      }

      try {
        // Get all sessions
        const listResult = await sessionController.list({}, new AbortController().signal)
        const allSessions = listResult.items || []

        // Get archived session ids
        const archivedSessionIds = new Set(workspaceRegistry.archivedSessionIds || [])

        // Filter unarchived sessions
        const unarchivedSessions = allSessions.filter(session => !archivedSessionIds.has(session.sessionId))

        // Send "继续" to each unarchived session
        for (const session of unarchivedSessions) {
          try {
            await sessionController.prompt({
              requestId: `continue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              sessionId: session.sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: '继续完成刚刚未完成的操作 如果没有未完成的 就回复 OK 了' }],
            }, new AbortController().signal)
          } catch (e) {
            // Ignore individual session errors, continue with others
            console.warn(`Failed to continue session ${session.sessionId}:`, e)
          }
        }

        return {}  // 无提示
      } catch (e) {
        return {}  // 失败也不提示
      }
    })
  })
}