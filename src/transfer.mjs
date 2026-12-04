// 换室编排：
// 1. 受理未登记场次，按容量/距离/连续段/占用/环境/用电给出可接受房间与接近但不可用的原因。
// 2. 可以给候场班保留已具备条件的机房（hold），但仍受组内满档限制与总功率约束。
// 3. 旧室仍可安全占用时，先让新室完成准备，再交接；给大班保住整场连续使用。
// 4. 换室发出后保留旧场必要支持，直到旧场有证据清室或场次结束，不提前退支持。
// 5. 交接按考场组确认，逐批转出要能分辨哪批已转出、哪批留场。
import { evaluateEntrance, evaluateHold } from './exams.mjs'
import { roomOccupancySummary, collectOccupancy } from './occupancy.mjs'
import { powerBudget, reservationConflicts } from './power.mjs'
import { effectiveModeAt, comfortAt } from './hvac.mjs'

export function planTransfer(site, events, hvac, exam, targetRoom, at = Infinity, options = {}) {
  const fromRoom = options.fromRoom ?? exam.room
  const evaluation = evaluateEntrance(site, events, hvac, exam, targetRoom, at, {
    from: fromRoom,
    submittedAt: options.submittedAt ?? null,
    count: options.count ?? exam.count
  })
  const condition = evaluation.condition
  const conditioningS = site.rooms?.[targetRoom]?.conditioningS ?? 0
  const ready = condition.ready
  const readyBy = ready ? at : at + conditioningS
  const source = keepSourceSupport(site, events, hvac, fromRoom, at)
  const window = evaluation.window
  // 大班要保住整场连续使用：到场时刻加上要求连续段不能越过占用结束。
  const continuousAfterHandover = readyBy + window.required <= window.end
  const shortenBy = Math.max(0, readyBy + window.required - window.end)
  const sourceSafe = source.safe
  let order
  if (ready) order = 'handover-now'
  else if (sourceSafe) order = 'prepare-new-then-handover'
  else order = 'prepare-new-and-evacuate-concurrently'
  return {
    exam: exam.id ?? null,
    from: fromRoom,
    to: targetRoom,
    at,
    distance: evaluation.distance,
    maxExchangeS: evaluation.maxExchange,
    window,
    conditioningS,
    newRoomReadyAt: readyBy,
    order,
    // 旧室还能安全占用时先让新室准备；不安全时必须并行疏散，不能等准备完再动。
    sourceSafe,
    canKeepContinuous: continuousAfterHandover,
    continuousShortfallS: shortenBy,
    feasible: evaluation.ok,
    feasibleWithPreparation: evaluation.feasibleWithPreparation,
    evaluation,
    source,
    handoverNotBefore: readyBy,
    blockers: evaluation.blockers,
    preparation: evaluation.preparation,
    warnings: [
      ...(continuousAfterHandover ? [] : [{
        code: 'continuous-at-risk',
        requiredContinuousS: window.required,
        availableAfterReadyS: Math.max(0, window.end - readyBy),
        shortfallS: shortenBy
      }])
    ]
  }
}

// 换室发出后旧室不能提前退掉必要支持。
// 必要支持只服务于仍在旧室的人：有人、未清室，或场次窗口内尚无清室证据。
// 一旦有离场+接手共同证据证明清室，就不再是“提前退掉”。
export function keepSourceSupport(site, events, hvac, room, at = Infinity) {
  const occupancy = roomOccupancySummary(site, events, room, at)
  const load = effectiveModeAt(site, hvac, room, at)
  const comfort = comfortOf(site, hvac, room, at)
  const exam = Object.values(site.exams ?? {}).find(item => item.room === room)
  const through = Number.isFinite(exam?.occupiedThrough) ? exam.occupiedThrough : null
  const inWindow = through !== null && at < through
  const status = occupancy.status
  const cleared = status === 'clear' && occupancy.tracks.length > 0
  const unsafeAir = comfort?.mustEvacuate === true
  const required = occupancy.occupied || status === 'uncleared' || (inWindow && !cleared)
  return {
    room,
    required,
    safe: !unsafeAir && (occupancy.occupied || cleared || inWindow),
    unsafeAir,
    cleared,
    reason: occupancy.occupied ? 'occupied'
      : status === 'uncleared' ? 'uncleared'
      : cleared ? 'cleared'
      : inWindow ? 'exam-window' : 'released',
    until: through,
    currentMode: load?.mode ?? 'none',
    keepKw: load?.kw ?? 0,
    comfort: comfort ? { comfortable: comfort.comfortable, mustEvacuate: comfort.mustEvacuate, reason: comfort.reason, observedAt: comfort.observedAt } : null
  }
}

function comfortOf(site, hvac, room, at) {
  const entry = hvac.find(item => item.room === room)
  if (!entry) return null
  const comfort = comfortAt(site, [entry], at)[0]
  return comfort ?? null
}

// 候场班保留：只在房间已具备条件、且不突破组内满档和总功率时允许。
export function reserveHold(site, events, hvac, room, at = Infinity) {
  const hold = evaluateHold(site, events, hvac, room, at)
  const budget = powerBudget(site, hvac, at)
  const load = budget.loads.rooms.find(item => item.room === room)
  const additional = load.state === 'holding' ? 0 : hold.holdingKw - load.kw
  const projected = budget.totalKw + Math.max(0, additional)
  const withinPower = projected <= budget.limitKw
  const group = budget.loads.groups[load.group]
  const allowed = site.power?.groups?.[load.group]?.parallelFull ?? group.parallelFull
  const groupOk = group.fullRooms.length + group.reservedRooms.length <= allowed
  const reservations = reservationConflicts(site, room, at, at + 1, null)
  const action = load.state === 'full' ? 'keep-full'
    : load.state === 'holding' ? 'keep-holding'
    : 'switch-to-holding'
  return {
    room,
    allowed: hold.canHold && withinPower && groupOk && reservations.length === 0,
    ready: hold.ready,
    currentState: load.state,
    holdingKw: hold.holdingKw,
    reservedKw: load.state === 'full' ? load.kw : hold.holdingKw,
    action,
    projectedKw: projected,
    withinPower,
    groupOk,
    reservationConflicts: reservations,
    reasons: [
      ...(hold.ready ? [] : ['not-ready']),
      ...(withinPower ? [] : ['power-limit']),
      ...(groupOk ? [] : ['group-parallel']),
      ...(reservations.length ? ['room-reserved'] : [])
    ]
  }
}

export function admittedBatches(site, events, scene, at = Infinity) {
  const tracks = collectOccupancy(site, events, at).filter(item => item.scene === scene)
  return tracks.map(track => ({
    scene,
    room: track.room,
    presence: track.presence,
    handover: track.handover,
    leave: track.leave,
    clearing: track.clearing
  }))
}

// 交接后的核对：按房间列出本室现存、本室接手进的人和已确认离开/转往别处的人。
// 旧室剩余只能是区间，不能把“接手到别处”的总数错记成任意房间的转出。
export function reconcileHandovers(site, events, scene, at = Infinity) {
  const tracks = collectOccupancy(site, events, at).filter(item => item.scene === scene)
  return tracks.map(track => {
    const incoming = track.handover.count
    const presentMin = track.presence.min
    const presentMax = track.presence.max
    // 没有本室接手记录的房间才可能是转出源；有接手记录的房间，别处的 handover
    // 属于别人，不能当成本室转出。
    const awayFromHere = incoming > 0 ? 0 : track.handover.elsewhere
    const confirmedOut = Math.max(track.leave.count, awayFromHere)
    return {
      scene,
      room: track.room,
      admittedHere: track.gate.admittedMax + incoming,
      presentMin,
      presentMax,
      incoming,
      confirmedOut,
      groups: [...new Set(track.handover.records.map(item => item.group).filter(Boolean))],
      status: presentMin > 0 ? 'occupied'
        : presentMax > 0 ? 'needs-confirmation'
        : track.clearing.status === 'uncleared' ? 'uncleared'
        : 'empty'
    }
  })
}

// 场景级汇总：实际入场、接手到各室、仍在场的区间，用来确认哪批转出、哪批留场。
export function sceneReconciliation(site, events, scene, at = Infinity) {
  const tracks = collectOccupancy(site, events, at).filter(item => item.scene === scene)
  const exam = site.exams?.[scene]
  return {
    scene,
    plannedCount: exam?.count ?? null,
    rooms: reconcileHandovers(site, events, scene, at),
    stillPresent: {
      min: tracks.reduce((sum, track) => sum + track.presence.min, 0),
      max: tracks.reduce((sum, track) => sum + track.presence.max, 0)
    },
    confirmedIncoming: tracks.reduce((sum, track) => sum + track.handover.count, 0),
    handoverGroups: tracks.flatMap(track => track.handover.records.map(item => ({ group: item.group, room: track.room, count: item.count, at: item.at })))
  }
}

export function transferStatus(site, events, hvac, scene, at = Infinity) {
  const exam = site.exams?.[scene]
  const batches = admittedBatches(site, events, scene, at)
  return {
    scene,
    plannedRoom: exam?.room ?? null,
    at,
    batches: batches.map(batch => ({
      ...batch,
      keepSupport: keepSourceSupport(site, events, hvac, batch.room, at)
    })),
    reconciliation: reconcileHandovers(site, events, scene, at)
  }
}
