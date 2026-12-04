// 楼控负荷：
// - 总用电 = backgroundKw + 各房当前真正应用的档位功率。
// - 同一控制分组内，parallelFull 限制同时满档运行的房间数；低档维持不算满档，
//   但同一分组的任何运行都要计入总功率。
// - “停止预处理”要看 applied 停止/降档真正应用，received 不算腾出用电。
// - 降档后仍处维持档的房间按 holdingKw 占用功率，直到应用了停止。
// - 短时预订（reservations）在时段内占住房间与分组，即使当前未运行也算分组冲突。

import { effectiveModeAt, isFull, isLow } from './hvac.mjs'

export function activeReservations(site, at) {
  return (site.reservations ?? [])
    .filter(item => Number.isFinite(item.from) && Number.isFinite(item.to) &&
      item.from <= at && at < item.to)
    .map(item => ({
      room: item.room,
      group: site.rooms?.[item.room]?.group ?? item.group ?? null,
      mode: item.mode ?? 'full',
      kw: Number.isFinite(item.kw) ? item.kw : (item.mode === 'full' ? (site.rooms?.[item.room]?.controlledKw ?? 0) : (site.rooms?.[item.room]?.holdingKw ?? 0)),
      from: item.from,
      to: item.to,
      id: item.id ?? null,
      scene: item.scene ?? null
    }))
}

// 某房在给定时间窗内是否被别场预订占住；同一场次的预订不算冲突。
export function reservationConflicts(site, room, from, to, scene = null, excludeId = null) {
  const conflicts = []
  for (const item of site.reservations ?? []) {
    if (item.room !== room) continue
    if (excludeId !== null && item.id === excludeId) continue
    if (scene !== null && item.scene === scene) continue
    const overlapStart = Math.max(from, item.from ?? -Infinity)
    const overlapEnd = Math.min(to, item.to ?? Infinity)
    if (overlapStart < overlapEnd) {
      conflicts.push({ id: item.id ?? null, scene: item.scene ?? null, from: item.from, to: item.to, overlapStart, overlapEnd })
    }
  }
  return conflicts
}

// 同组别房的满档预订占住唯一名额时，本房也不能并行满档。
export function groupReservationConflicts(site, group, room, from, to, scene = null) {
  const conflicts = []
  for (const item of site.reservations ?? []) {
    const itemGroup = site.rooms?.[item.room]?.group ?? null
    if (itemGroup !== group || item.room === room) continue
    if (scene !== null && item.scene === scene) continue
    if ((item.mode ?? 'full') !== 'full') continue
    const overlapStart = Math.max(from, item.from ?? -Infinity)
    const overlapEnd = Math.min(to, item.to ?? Infinity)
    if (overlapStart < overlapEnd) {
      conflicts.push({ id: item.id ?? null, room: item.room, scene: item.scene ?? null, from: item.from, to: item.to, overlapStart, overlapEnd })
    }
  }
  return conflicts
}

export function roomLoads(site, hvac, at = Infinity) {
  const rooms = Object.entries(site.rooms ?? {}).map(([room, plan]) => {
    const effective = effectiveModeAt(site, hvac, room, at)
    const kw = effective.kw
    const state = isFull(effective.mode) ? 'full' : isLow(effective.mode) ? 'holding' : 'off'
    const reservation = activeReservations(site, at).find(item => item.room === room) ?? null
    return {
      room,
      group: plan.group,
      capacity: plan.capacity,
      controlledKw: plan.controlledKw,
      holdingKw: plan.holdingKw,
      conditioningS: plan.conditioningS ?? 0,
      effective,
      mode: effective.mode,
      job: effective.job,
      state,
      kw,
      reservation,
      at: effective.at
    }
  })
  const groups = {}
  for (const [name, group] of Object.entries(site.power?.groups ?? {})) {
    groups[name] = { parallelFull: Number.isSafeInteger(group.parallelFull) ? group.parallelFull : 1, rooms: [] }
  }
  for (const load of rooms) {
    if (!groups[load.group]) groups[load.group] = { parallelFull: 1, rooms: [] }
    groups[load.group].rooms.push(load)
  }
  for (const group of Object.values(groups)) {
    group.fullRooms = group.rooms.filter(load => load.state === 'full')
    group.reservedRooms = group.rooms.filter(load => load.reservation && load.reservation.mode === 'full' && load.state !== 'full')
    group.activeRooms = group.rooms.filter(load => load.state !== 'off' || load.reservation)
    group.kw = group.rooms.reduce((sum, load) => sum + load.kw, 0)
    group.reservedKw = group.reservedRooms.reduce((sum, load) => sum + (load.reservation?.kw ?? 0), 0)
    group.fullKw = group.fullRooms.reduce((sum, load) => sum + load.kw, 0)
  }
  return { rooms, groups, backgroundKw: site.power?.backgroundKw ?? 0, reservations: activeReservations(site, at) }
}

export function powerBudget(site, hvac, at = Infinity) {
  const loads = roomLoads(site, hvac, at)
  const limitKw = site.power?.limitKw ?? Infinity
  const backgroundKw = loads.backgroundKw
  // 已应用功率 + 同组短时预订功率都算进总量。
  const roomKw = loads.rooms.reduce((sum, load) => sum + load.kw, 0)
  const reservedKw = loads.reservations.reduce((sum, item) => sum + item.kw, 0)
  const totalKw = backgroundKw + roomKw + reservedKw
  const overBy = Math.max(0, totalKw - limitKw)
  const violations = []
  for (const [name, group] of Object.entries(loads.groups)) {
    group.parallelFull = site.power?.groups?.[name]?.parallelFull ?? group.parallelFull
    const full = group.fullRooms.length + group.reservedRooms.length
    if (full > group.parallelFull) {
      violations.push({
        type: 'group-parallel',
        group: name,
        allowed: group.parallelFull,
        running: group.fullRooms.length,
        reserved: group.reservedRooms.length,
        rooms: [...group.fullRooms, ...group.reservedRooms].map(load => load.room)
      })
    }
  }
  return {
    at,
    limitKw,
    backgroundKw,
    roomKw,
    reservedKw,
    totalKw,
    overBy,
    withinLimit: overBy === 0,
    violations,
    loads
  }
}

// 要在 at 时刻开启一间房满档，需要多少余量；同组已满档还要不要排队。
export function canRunFull(site, hvac, room, at = Infinity, options = {}) {
  const budget = powerBudget(site, hvac, at)
  const load = budget.loads.rooms.find(item => item.room === room)
  if (!load) return { ok: false, reason: 'unknown-room' }
  const group = budget.loads.groups[load.group]
  const already = load.state === 'full'
  const alreadyReserved = load.reservation?.mode === 'full'
  const additionalKw = already || alreadyReserved ? 0 : load.controlledKw - load.kw
  const projected = budget.totalKw + additionalKw
  if (projected > budget.limitKw) {
    return {
      ok: false,
      reason: 'power-limit',
      room,
      availableKw: Math.max(0, budget.limitKw - budget.totalKw),
      neededKw: additionalKw,
      projectedKw: projected
    }
  }
  if (already) return { ok: true, room, group: load.group, reason: 'already-full', additionalKw: 0, projectedKw: projected }
  const fullCountWithout = group.fullRooms.length - (already ? 1 : 0) + group.reservedRooms.length - (alreadyReserved ? 1 : 0)
  const allowed = site.power?.groups?.[load.group]?.parallelFull ?? group.parallelFull
  if (fullCountWithout + 1 > allowed) {
    return {
      ok: false,
      reason: 'group-parallel',
      room,
      group: load.group,
      allowed,
      running: fullCountWithout
    }
  }
  return { ok: true, room, group: load.group, additionalKw, projectedKw: projected }
}

export function holdingRemainingS(site, hvac, room, at = Infinity) {
  const load = roomLoads(site, hvac, at).rooms.find(item => item.room === room)
  if (!load || load.state !== 'holding') return 0
  // 维护档持续到本场占用结束；之后是否还能给下一场用取决于下一场窗口。
  const exam = Object.values(site.exams ?? {}).find(item => item.room === room)
  if (exam && Number.isFinite(exam.occupiedThrough)) {
    return Math.max(0, exam.occupiedThrough - at)
  }
  return null
}

// 被降档的房间离下一场还有多久可用：维持档只覆盖本场，下一场前必须重新满档。
export function roomOutlook(site, hvac, room, at = Infinity) {
  const load = roomLoads(site, hvac, at).rooms.find(item => item.room === room)
  const conditioningS = site.rooms?.[room]?.conditioningS ?? 0
  const exams = Object.entries(site.exams ?? {})
    .filter(([, exam]) => exam.room === room && Number.isFinite(exam.earliest) && Number.isFinite(exam.occupiedThrough))
    .map(([id, exam]) => ({ id, ...exam }))
    .sort((a, b) => a.earliest - b.earliest)
  const current = exams.find(exam => exam.earliest <= at && exam.occupiedThrough > at) ?? null
  const next = exams.find(exam => exam.earliest > at) ?? null
  const start = next ? next.earliest : null
  const mustRestartBy = start === null ? null : start - conditioningS
  // 当前场结束后到下一场开始之间，本房能否先维持、再在开场前重新满档。
  const releaseBy = current && next && current.occupiedThrough <= next.earliest ? current.occupiedThrough : null
  const canReachNext = next !== null
    ? (load?.state === 'full' || (mustRestartBy !== null && mustRestartBy >= at))
    : null
  return {
    room,
    state: load?.state ?? 'off',
    mode: load?.mode ?? 'none',
    holdingRemainingS: holdingRemainingS(site, hvac, room, at),
    current: current ? { scene: current.id, earliest: current.earliest, through: current.occupiedThrough } : null,
    next: next ? { scene: next.id, earliest: next.earliest, requiredContinuousS: next.requiredContinuousS, through: next.occupiedThrough } : null,
    mustRestartBy,
    releaseBy,
    canReachNext,
    // 降档后到下一场前的空档：只有整段能容纳 conditioningS 才能真正兑现下一场。
    gapToNext: current && next ? next.earliest - current.occupiedThrough : null
  }
}
