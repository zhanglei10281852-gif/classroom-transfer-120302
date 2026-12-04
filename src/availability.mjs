// 可用的“区段”按证据变化的时刻切分，而不是按秒采样。
// 返回房间在给定时间窗内真正可用的连续段，并标注每段依据。
import { roomCondition } from './exams.mjs'

export function changePoints(site, events, from, to) {
  const points = new Set([from, to])
  for (const item of events) {
    const { event, start, end, fallback } = item
    if (fallback) continue
    if (start >= from && start <= to) points.add(start)
    if (end >= from && end <= to) points.add(end)
  }
  for (const exam of Object.values(site.exams ?? {})) {
    for (const value of [exam.earliest, exam.occupiedThrough]) {
      if (Number.isFinite(value) && value >= from && value <= to) points.add(value)
    }
  }
  return [...points].sort((a, b) => a - b)
}

export function availabilitySegments(site, events, hvac, room, from, to) {
  const points = changePoints(site, events, from, to)
  const segments = []
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index]
    const end = points[index + 1]
    const mid = start + (end - start) / 2
    const condition = roomCondition(site, events, hvac, room, mid)
    const state = !condition.occupancy.occupied && condition.occupancy.status !== 'uncleared' && condition.ready
      ? 'available'
      : condition.occupancy.occupied ? 'occupied'
      : condition.occupancy.status === 'uncleared' ? 'uncleared'
      : 'unfit'
    const previous = segments.at(-1)
    if (previous && previous.state === state) previous.end = end
    else {
      segments.push({
        start,
        end,
        state,
        ready: condition.ready,
        hvacMode: condition.hvac.mode,
        hvacKw: condition.hvac.kw,
        comfortable: condition.comfort?.comfortable === true,
        runningButUnfit: condition.runningButUnfit,
        occupancyMin: condition.occupancy.occupancyMin,
        occupancyMax: condition.occupancy.occupancyMax
      })
    }
  }
  return segments
}

export function continuousAvailable(site, events, hvac, room, from, to, requiredS) {
  const segments = availabilitySegments(site, events, hvac, room, from, to)
    .filter(segment => segment.state === 'available')
  const candidates = segments
    .filter(segment => segment.end - segment.start >= requiredS)
    .map(segment => ({ start: segment.start, end: Math.min(segment.end, segment.start + requiredS), fullEnd: segment.end }))
  return { segments, candidates }
}
