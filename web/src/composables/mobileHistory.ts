import type { Router, RouterHistory } from 'vue-router'

interface Entry { location: string; position: number }

export function mobileBackHistory(base: RouterHistory, consume: () => boolean) {
  let committed: Entry | undefined
  let restore: { entry: Entry; ready: Promise<void>; finish: () => void } | undefined
  let pending: { to: string; takenOver?: boolean } | undefined

  function cursor(): Entry | undefined {
    const position = base.state.position
    if (typeof position === 'number' && Number.isSafeInteger(position)) return { position, location: base.location }
  }
  function goTo(entry: Entry, current: Entry) {
    const delta = entry.position - current.position
    if (delta) base.go(delta)
  }

  function finishRestore() {
    restore?.finish()
    restore = undefined
  }
  function restoreEntry(entry: Entry, current: Entry) {
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    restore = { entry, ready, finish }
    goTo(entry, current)
  }

  const history: RouterHistory = {
    ...base,
    get state() { return base.state },
    get location() { return base.location },
    listen(callback) {
      return base.listen((to, from, info) => {
        const current = cursor()
        if (restore && current) {
          const entry = restore.entry
          if (current.position === entry.position) {
            finishRestore()
            if (current.location === entry.location) return
          } else {
            // Another Back can arrive before the queued forward jump. Avoid
            // issuing two relative corrections for the same recovery.
            if (info.delta > 0 || current.position > entry.position) goTo(entry, current)
            return
          }
        }
        finishRestore()
        if (info.direction === 'back' && committed && current && current.position < committed.position && consume()) {
          // The old navigation may still be waiting on the very confirmation
          // we just canceled. Its rollback and this restoration are one move.
          if (pending) pending.takenOver = true
          restoreEntry(committed, current)
          return
        }
        pending = { to }
        callback(to, from, info)
      })
    },
    go(delta, triggerListeners) {
      if (triggerListeners === false && pending?.takenOver) return
      base.go(delta, triggerListeners)
    },
  }

  function bind(router: Router) {
    // Do not push/replace on a cursor that is still being restored.
    router.beforeEach(() => restore?.ready)
    router.afterEach((to, _from, failure) => {
      if (!failure) committed = cursor()
      if (!failure || pending?.to === to.fullPath) pending = undefined
    })
    router.onError((_error, to) => { if (pending?.to === to.fullPath) pending = undefined })
  }

  return { history, bind, restoring: () => restore !== undefined }
}
