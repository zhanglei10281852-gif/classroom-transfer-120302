// 设备来件的原始日志与“只用于核算”的去重视图分开：
// 补报、重送都原样保留在日志里；同一逻辑事件重送时只计一次，避免重复计数。
import { observationWindow } from './time.mjs'

export function eventKey(event) {
  const payload = event?.payload ?? {}
  const device = event?.device ?? ''
  switch (event?.type) {
    case 'entry':
      return ['entry', device, payload.scene, payload.id ?? payload.at ?? ''].join('|')
    case 'leave':
      return ['leave', device, payload.scene, payload.at ?? ''].join('|')
    case 'handover':
      return ['handover', device, payload.scene, payload.group ?? '', payload.at ?? ''].join('|')
    case 'received':
    case 'applied':
      return [event.type, device, payload.job ?? '', payload.mode ?? '', payload.at ?? ''].join('|')
    case 'sample':
      return ['sample', device, payload.from ?? '', payload.to ?? ''].join('|')
    default:
      return [event?.type, device, payload.at ?? ''].join('|')
  }
}

export function validateEvent(event, label) {
  const { receivedAt, device, type, payload } = event ?? {}
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || typeof device !== 'string' ||
      !device || typeof type !== 'string' || !type || !payload || typeof payload !== 'object' ||
      Array.isArray(payload)) {
    throw new Error(label + '格式错误')
  }
  return event
}

export function dedupeEvents(events) {
  const byKey = new Map()
  const duplicates = []
  const conflicts = []
  for (const [index, event] of events.entries()) {
    const key = eventKey(event)
    const first = byKey.get(key)
    if (!first) {
      byKey.set(key, { event, index })
      continue
    }
    duplicates.push({ key, firstReceivedAt: first.event.receivedAt, receivedAt: event.receivedAt, index })
    if (JSON.stringify(first.event.payload) !== JSON.stringify(event.payload)) {
      conflicts.push({ key, kept: first.event.payload, ignored: event.payload, index })
    }
  }
  return { events: [...byKey.values()].map(entry => entry.event), duplicates, conflicts }
}

export function eventTime(event) {
  return observationWindow(event).end
}

// 接受原始来件或 time.mjs 排序后的包装项（{ event, start, end }）。
export function latestObservationAt(events) {
  let latest = 0
  for (const item of events) {
    const end = item && typeof item === 'object' && item.event
      ? item.end
      : observationWindow(item).end
    if (Number.isFinite(end)) latest = Math.max(latest, end)
  }
  return latest
}
