// 场次可用性：
// - 座位、连续可用时长、换室距离、时间窗都要满足。
// - 房间可用 = 无已入场考生（或有证据清室）且空调真正应用到运行档、室内条件合格。
// - 区分“已有人”“无证据清室”“空调在运行档但室内不合格”“尚未预处理”。
// - 硬性阻断（容量/距离/连续段/有人/未清室）与“准备不足”分开报告：
//   准备不足可以靠提前预处理解决，硬性阻断不能。
import { roomOccupancySummary, collectOccupancy } from './occupancy.mjs'
import { comfortAt, effectiveModeAt, isFull } from './hvac.mjs'
import { canRunFull, reservationConflicts, groupReservationConflicts } from './power.mjs'

export function walkSeconds(site, from, to) {
  if (!from || from === to) return 0
  const table = site.walkSeconds ?? {}
  if (Number.isFinite(table[from + ':' + to])) return table[from + ':' + to]
  if (Number.isFinite(table[to + ':' + from])) return table[to + ':' + from]
  return null
}

export function examWindow(site, exam, submittedAt = null) {
  const earliest = Number.isFinite(exam.earliest) ? exam.earliest : 0
  const through = Number.isFinite(exam.occupiedThrough) ? exam.occupiedThrough : Infinity
  const required = Number.isFinite(exam.requiredContinuousS) ? exam.requiredContinuousS : 0
  const start = submittedAt === null ? earliest : Math.max(earliest, submittedAt)
  return {
    start,
    end: through,
    required,
    availableS: through - start,
    continuous: start + required <= through
  }
}

export function roomCondition(site, events, hvac, room, at = Infinity) {
  const summary = roomOccupancySummary(site, events, room, at)
  const effective = effectiveModeAt(site, hvac, room, at)
  const comfort = comfortAt(site, hvac, at).find(item => item.room === room)
  const plan = site.rooms[room]
  const fullApplied = isFull(effective.mode) && effective.kw >= plan.controlledKw
  return {
    room,
    plan,
    occupancy: summary,
    hvac: effective,
    comfort,
    ready: summary.clear && fullApplied && comfort?.comfortable === true,
    occupied: summary.occupied,
    uncleared: summary.status === 'uncleared',
    // 空调达到运行档，但室内条件仍不合格：和“没开空调”是两种差别。
    runningButUnfit: fullApplied && comfort?.comfortable !== true,
    notConditioned: !fullApplied,
    noEvidence: summary.tracks.length === 0
  }
}

// 同房的其他场次与本次使用窗口重叠、且没有清室证据时，视为实际不可用；
// 课表本身只是预期，不能替代清室证据。实到证据看当前评估时刻，窗口重叠看占用区间。
export function foreignSchedules(site, events, hvac, room, window, scene = null, at = Infinity) {
  const overlaps = []
  const evidenceAt = Number.isFinite(at) ? Math.max(window.start, at) : window.start
  for (const [id, exam] of Object.entries(site.exams ?? {})) {
    if (id === scene || exam.room !== room) continue
    const earliest = Number.isFinite(exam.earliest) ? exam.earliest : -Infinity
    const through = Number.isFinite(exam.occupiedThrough) ? exam.occupiedThrough : Infinity
    const overlapStart = Math.max(earliest, window.start)
    const overlapEnd = Math.min(through, window.end)
    if (overlapStart >= overlapEnd) continue
    const track = collectOccupancy(site, events, evidenceAt)
      .find(item => item.room === room && item.scene === id)
    // 有离场证据并已接手到别处，才算真的让出房间；
    // 没有任何实到/交接证据时仍只是“预期”，报告但不阻断。
    const hasEvidence = Boolean(track) && track.clearing.status !== 'no-evidence'
    const cleared = track ? track.clearing.status === 'cleared' : false
    overlaps.push({
      scene: id,
      earliest,
      through,
      overlapStart,
      overlapEnd,
      hasEvidence,
      cleared,
      presenceMax: track?.presence.max ?? 0,
      clearing: track?.clearing.status ?? 'no-evidence'
    })
  }
  return overlaps
}

export function evaluateEntrance(site, events, hvac, exam, room, at = Infinity, options = {}) {
  const plan = site.rooms?.[room]
  if (!plan) return { ok: false, room, blockers: [{ code: 'unknown-room' }], preparation: [] }
  const count = Number.isSafeInteger(options.count) ? options.count : exam.count
  const condition = roomCondition(site, events, hvac, room, at)
  const from = options.from ?? exam.room
  const distance = walkSeconds(site, from, room)
  const maxExchange = Number.isFinite(exam.maxExchangeS) ? exam.maxExchangeS : Infinity
  const window = examWindow(site, exam, options.submittedAt ?? null)
  const power = canRunFull(site, hvac, room, at)
  const blockers = []
  const preparation = []

  if (count > plan.capacity) blockers.push({ code: 'capacity', available: plan.capacity, required: count })
  if (distance === null) blockers.push({ code: 'distance-unknown', from, to: room })
  else if (distance > maxExchange) blockers.push({ code: 'distance', seconds: distance, max: maxExchange })

  // 同房别的场次：课表只是预期，不能当作已占用；只有出现实到/交接证据且未清室才阻断。
  const foreign = foreignSchedules(site, events, hvac, room, window, exam.id ?? null, at)
  const evidenced = foreign.filter(schedule => schedule.hasEvidence && !schedule.cleared)
  const free = freeIntervals(window, evidenced.map(schedule => ({
    overlapStart: schedule.overlapStart,
    overlapEnd: schedule.overlapEnd
  })))
  const best = bestContinuous(free, window.required)
  if (best === null) {
    blockers.push({
      code: 'continuous',
      required: window.required,
      available: window.availableS,
      freeIntervals: free,
      otherScenes: evidenced.map(schedule => ({
        scene: schedule.scene,
        overlapStart: schedule.overlapStart,
        overlapEnd: schedule.overlapEnd,
        clearing: schedule.clearing
      }))
    })
  }

  if (condition.occupied) {
    blockers.push({ code: 'occupied', presenceMin: condition.occupancy.occupancyMin, presenceMax: condition.occupancy.occupancyMax })
  } else if (condition.uncleared) {
    blockers.push({
      code: 'uncleared',
      residual: condition.occupancy.uncertain.map(item => ({ scene: item.scene, min: item.residual.min, max: item.residual.max }))
    })
  }
  if (!condition.ready) {
    if (condition.runningButUnfit) preparation.push({ code: 'running-but-unfit', comfort: condition.comfort })
    else if (condition.notConditioned) preparation.push({ code: 'not-conditioned', hvac: condition.hvac, conditioningS: plan.conditioningS ?? 0 })
    else preparation.push({ code: 'unfit', comfort: condition.comfort })
  }
  if (!power.ok) preparation.push({ code: power.reason, detail: power })

  // 邻室的短时制冷预订占住同房时，不能当作可并行开启。
  const reservation = reservationConflicts(site, room, window.start, window.end, exam.id ?? null)
  if (reservation.length) {
    blockers.push({
      code: 'room-reserved',
      conflicts: reservation,
      // 预订只占一段，扣掉后若仍有足够连续段则可另择时段。
      survives: bestContinuous(freeIntervalsFromReservations(window, reservation), window.required) !== null
    })
  }
  // 同组别房的满档预订占据唯一满档名额时，本房窗口内也不能并行开满档。
  const groupConflicts = groupReservationConflicts(site, plan.group, room, window.start, window.end, exam.id ?? null)
  if (groupConflicts.length) {
    blockers.push({ code: 'group-reserved', group: plan.group, conflicts: groupConflicts })
  }

  const reasons = [...blockers, ...preparation]
  return {
    ok: blockers.length === 0 && preparation.length === 0,
    feasibleWithPreparation: blockers.length === 0 && power.ok,
    room,
    count,
    distance,
    maxExchange,
    window,
    availableSlot: best,
    freeIntervals: free,
    // 只在预期占用、没有实到证据的同房别场次：报告给教务协调，不阻断。
    expectedOtherScenes: foreign.filter(schedule => !schedule.hasEvidence),
    otherScenes: evidenced,
    condition,
    power,
    blockers,
    preparation,
    reasons
  }
}

// 从窗口里扣掉占用重叠，返回剩余的空档。
export function freeIntervals(window, overlaps) {
  let intervals = [{ start: window.start, end: window.end }]
  for (const overlap of overlaps) {
    const next = []
    for (const interval of intervals) {
      if (overlap.overlapEnd <= interval.start || overlap.overlapStart >= interval.end) {
        next.push(interval)
        continue
      }
      if (interval.start < overlap.overlapStart) next.push({ start: interval.start, end: overlap.overlapStart })
      if (overlap.overlapEnd < interval.end) next.push({ start: overlap.overlapEnd, end: interval.end })
    }
    intervals = next
  }
  return intervals.filter(interval => interval.end > interval.start)
}

export function bestContinuous(intervals, required) {
  const candidate = intervals
    .filter(interval => interval.end - interval.start >= required)
    .sort((a, b) => a.start - b.start)[0]
  return candidate ? { start: candidate.start, end: candidate.start + required, fullEnd: candidate.end } : null
}

function freeIntervalsFromReservations(window, conflicts) {
  return freeIntervals(window, conflicts.map(item => ({ overlapStart: item.overlapStart, overlapEnd: item.overlapEnd })))
}

export function rankRooms(site, events, hvac, exam, at = Infinity, options = {}) {
  const evaluations = Object.keys(site.rooms).map(room =>
    evaluateEntrance(site, events, hvac, exam, room, at, {
      from: options.from ?? exam.room,
      submittedAt: options.submittedAt ?? null,
      count: options.count ?? exam.count
    }))
  return {
    ready: evaluations.filter(item => item.ok),
    withPreparation: evaluations.filter(item => item.feasibleWithPreparation && !item.ok),
    rejected: evaluations.filter(item => !item.feasibleWithPreparation).map(item => ({
      room: item.room,
      blockers: item.blockers.map(reason => reason.code),
      preparation: item.preparation.map(reason => reason.code),
      distance: item.distance,
      capacity: item.condition.plan.capacity
    }))
  }
}

export function evaluateHold(site, events, hvac, room, at = Infinity) {
  const condition = roomCondition(site, events, hvac, room, at)
  return {
    room,
    ready: condition.ready,
    // 已具备条件即可保留给候场班；当前满档也成立，只是占用满档名额与更高功率。
    canHold: condition.ready,
    holdingKw: condition.plan.holdingKw,
    currentState: condition.hvac.mode,
    condition
  }
}
