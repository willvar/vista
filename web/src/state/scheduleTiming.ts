// The scheduler interprets these strings in the task's saved timezone, not the browser's.
export function scheduleClock(value?: string): string {
  const parts = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(value?.trim() || '')
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59 || Number(parts[3] ?? 0) > 59) return ''
  return parts.slice(1).filter((part): part is string => part !== undefined).map(part => part.padStart(2, '0')).join(':')
}

export function scheduleDateTime(value?: string): string {
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](.+)$/.exec(value?.trim() || '')
  if (!parts) return ''
  const date = parts[1]!
  const clock = scheduleClock(parts[2])
  const day = new Date(`${date}T00:00:00Z`)
  if (!clock || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return ''
  return `${date}T${clock}`
}

export function clockWithSeconds(clock: string): string { return clock.length === 5 ? `${clock}:00` : clock }
