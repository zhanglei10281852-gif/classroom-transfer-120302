// 场次/房间状态汇总，供查询接口使用。
// 每个房间报告：实际可用区段、现存占用、空调真实档位、用电与下一场能否兑现。
import { collectOccupancy } from './occupancy.mjs'
import { powerBudget, holdingRemainingS, roomOutlook } from './power.mjs'
import { releaseStatus, panelStatus, timeToFull } from './hvac.mjs'
import { roomCondition } from './exams.mjs'
import { latestObservationAt } from './records.mjs'
import { availabilitySegments } from './availability.mjs'

export function roomStatus(site, events, hvac, room, at = Infinity) {
  const now = latestObservationAt(events)
  const cutoff = Number.isFinite(at) ? at : now
  const condition = roomCondition(site, events, hvac, room, cutoff)
  const budget = powerBudget(site, hvac, cutoff)
  const load = budget.loads.rooms.find(item => item.room === room)
  const segments = availabilitySegments(site, events, hvac, room, 0, cutoff)
  return {
    room,
    at: cutoff,
    capacity: site.rooms[room].capacity,
    group: site.rooms[room].group,
    occupancy: condition.occupancy,
    hvac: condition.hvac,
    comfort: condition.comfort,
    ready: condition.ready,
    runningButUnfit: condition.runningButUnfit,
    load,
    holdingRemainingS: holdingRemainingS(site, hvac, room, cutoff),
    outlook: roomOutlook(site, hvac, room, cutoff),
    reservation: load?.reservation ?? null,
    // 预处理停止是否真正腾出用电，以及面板是否仍留在旧档。
    release: releaseStatus(site, hvac, room, cutoff),
    // 从当前档位回到满档的预估用时（holding 不能代替预处理）。
    timeToFull: timeToFull(site, hvac, room, cutoff),
    panel: panelStatus(site, hvac, room, cutoff),
    segments,
    power: {
      totalKw: budget.totalKw,
      limitKw: budget.limitKw,
      withinLimit: budget.withinLimit,
      overBy: budget.overBy,
      violations: budget.violations
    },
    nextExam: nextExamForRoom(site, room, cutoff),
    scenes: collectOccupancy(site, events, cutoff)
      .filter(item => item.room === room && item.presence.max > 0)
      .map(item => item.scene)
  }
}

export function examStatus(site, events, hvac, scene, at = Infinity) {
  const exam = site.exams?.[scene]
  const now = latestObservationAt(events)
  const cutoff = Number.isFinite(at) ? at : now
  const tracks = collectOccupancy(site, events, cutoff).filter(item => item.scene === scene)
  return {
    scene,
    exam,
    at: cutoff,
    room: exam?.room ?? null,
    plannedRoomCondition: exam?.room && site.rooms[exam.room]
      ? roomCondition(site, events, hvac, exam.room, cutoff) : null,
    rooms: tracks.map(track => ({
      room: track.room,
      presence: track.presence,
      residual: track.residual,
      clearing: track.clearing,
      handover: track.handover,
      leave: track.leave,
      expected: track.expected
    })),
    stillPresent: {
      min: tracks.reduce((sum, track) => sum + track.presence.min, 0),
      max: tracks.reduce((sum, track) => sum + track.presence.max, 0)
    }
  }
}

// 下一场：只看本房尚未开始的后续场次；报告时间窗是否够连续使用。
// 正在进行的场次单独给出，避免把“现在这场”误报成“下一场”。
export function nextExamForRoom(site, room, at = Infinity) {
  const now = Number.isFinite(at) ? at : 0
  const all = Object.entries(site.exams ?? {})
    .map(([id, exam]) => ({ id, ...exam }))
    .filter(exam => exam.room === room && Number.isFinite(exam.earliest) && Number.isFinite(exam.occupiedThrough))
    .sort((a, b) => a.earliest - b.earliest)
  const current = all.find(exam => exam.earliest <= now && exam.occupiedThrough > now) ?? null
  const next = all.find(exam => exam.earliest > now) ?? null
  const view = exam => {
    const required = exam.requiredContinuousS ?? 0
    const start = Math.max(exam.earliest, now)
    return {
      scene: exam.id,
      room: exam.room,
      earliest: exam.earliest,
      through: exam.occupiedThrough,
      requiredContinuousS: required,
      canFit: start + required <= exam.occupiedThrough,
      remainingS: Math.max(0, exam.occupiedThrough - now),
      leadS: exam.earliest - now,
      conditioningS: site.rooms[room]?.conditioningS ?? 0,
      conditioningFits: exam.earliest - now >= (site.rooms[room]?.conditioningS ?? 0)
    }
  }
  return {
    current: current ? view(current) : null,
    next: next ? view(next) : null
  }
}

export function snapshot(site, events, hvac, at = Infinity) {
  const now = latestObservationAt(events)
  const cutoff = Number.isFinite(at) ? at : now
  return {
    at: cutoff,
    latestObservationAt: now,
    rooms: Object.keys(site.rooms).map(room => roomStatus(site, events, hvac, room, cutoff)),
    scenes: Object.keys(site.exams ?? {}).map(scene => examStatus(site, events, hvac, scene, cutoff)),
    power: powerBudget(site, hvac, cutoff)
  }
}
