// The Android WebView can have AbortController but lack the newer helpers.
if (typeof AbortSignal.timeout !== 'function') {
  Object.defineProperty(AbortSignal, 'timeout', {
    configurable: true,
    writable: true,
    value(milliseconds: number) {
      const owner = new AbortController()
      setTimeout(() => owner.abort(new DOMException('The operation timed out.', 'TimeoutError')), milliseconds)
      return owner.signal
    },
  })
}

if (typeof AbortSignal.prototype.throwIfAborted !== 'function') {
  Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', {
    configurable: true,
    writable: true,
    value(this: AbortSignal) { if (this.aborted) throw this.reason },
  })
}

if (typeof AbortSignal.any !== 'function') {
  const owners = new WeakMap<AbortSignal, AbortController>()
  const collected = new FinalizationRegistry<() => void>(detach => detach())

  function observe(sources: readonly AbortSignal[], target: WeakRef<AbortSignal>) {
    const detach = () => { for (const source of sources) source.removeEventListener('abort', abort) }
    function abort(event: Event) {
      const source = event.currentTarget as AbortSignal
      if (!source.aborted) return
      detach()
      const signal = target.deref()
      if (!signal) return
      collected.unregister(signal)
      owners.get(signal)?.abort(source.reason)
      owners.delete(signal)
    }
    for (const source of sources) source.addEventListener('abort', abort)
    return detach
  }

  Object.defineProperty(AbortSignal, 'any', {
    configurable: true,
    writable: true,
    value(inputs: readonly AbortSignal[]) {
      const sources = [...new Set(inputs)]
      const owner = new AbortController()
      const first = sources.find(source => source.aborted)
      if (first) owner.abort(first.reason)
      else if (sources.length) {
        // A long-lived source must not retain cancelled or abandoned reads.
        owners.set(owner.signal, owner)
        const detach = observe(sources, new WeakRef(owner.signal))
        collected.register(owner.signal, detach, owner.signal)
      }
      return owner.signal
    },
  })
}
