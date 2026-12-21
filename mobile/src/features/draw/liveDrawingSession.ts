// Live drawing session ID per mounted Draw route key, kept current without changing route params
// (which would reload and remount the editor). Memory only.
const storeKey = Symbol.for('tracebuddy.liveDrawingSession')
const globalStore = globalThis as Record<symbol, Map<string, string> | undefined>
const liveSessionByRouteKey = globalStore[storeKey] ??= new Map<string, string>()

export function setLiveDrawingSession(routeKey: string, sessionId: string) {
  liveSessionByRouteKey.set(routeKey, sessionId)
  return () => {
    if (liveSessionByRouteKey.get(routeKey) === sessionId) liveSessionByRouteKey.delete(routeKey)
  }
}

export function liveDrawingSession(routeKey: string | undefined) {
  return routeKey ? liveSessionByRouteKey.get(routeKey) : undefined
}
