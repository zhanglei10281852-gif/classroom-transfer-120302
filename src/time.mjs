// 所有资料共用同一秒级时间轴。receivedAt 只表示网关收件时刻，列出的时间只取
// 设备观测时间；补报、重送的原始记录都保留，排序时以观测时刻为准。
const timeFields = ['at', 'readingAt', 'observedAt', 'sampleAt']

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function observationWindow(event) {
  const payload = event?.payload ?? {}
  let start
  let fallback = false

  if (finite(payload.from) && finite(payload.to)) {
    start = Math.min(payload.from, payload.to)
    const end = Math.max(payload.from, payload.to)
    return { start, end, fallback }
  }

  for (const field of timeFields) {
    if (finite(payload[field])) {
      start = payload[field]
      return { start, end: start, fallback }
    }
  }

  fallback = true
  start = event?.receivedAt ?? 0
  return { start, end: start, fallback }
}

export function sortEvents(events) {
  return events
    .map((event, index) => ({ event, index, ...observationWindow(event) }))
    .sort((a, b) => a.end - b.end || a.start - b.start || a.event.receivedAt - b.event.receivedAt || a.index - b.index)
}

export function eventsThrough(events, at) {
  if (!Number.isFinite(at)) return sortEvents(events)
  return sortEvents(events).filter(item => item.end <= at)
}

export function formatSeconds(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}
