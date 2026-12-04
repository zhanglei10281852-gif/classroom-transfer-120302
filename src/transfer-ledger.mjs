// 换室登记与限时确认：
// 换室发出后登记为进行中的指令，带一个确认截止时刻。
// 教务要在截止前按考场组确认“已转出”或“留场”，不能靠猜测；
// 门口接手来件能证明某组已到场，但仍需与转出组对上号才算了结。
import { planTransfer } from './transfer.mjs'
import { collectOccupancy } from './occupancy.mjs'

let sequence = 0

export function createTransfer(site, events, hvac, exam, scene, targetRoom, at = Infinity, options = {}) {
  const plan = planTransfer(site, events, hvac, exam, targetRoom, at, options)
  const maxConfirmS = Number.isFinite(options.maxConfirmS)
    ? options.maxConfirmS
    : Number.isFinite(exam.maxExchangeS) ? exam.maxExchangeS : 60
  const id = options.id ?? 'T' + (++sequence)
  const handover = collectOccupancy(site, events, at)
    .filter(item => item.scene === scene)
    .flatMap(item => item.handover.records.map(record => ({ room: item.room, group: record.group, count: record.count, at: record.at })))
  const transfer = {
    id, scene, from: plan.from, to: targetRoom,
    issuedAt: at, confirmBy: at + maxConfirmS, maxConfirmS,
    groups: [...new Set(handover.map(item => item.group).filter(Boolean))],
    observedHandovers: handover, plan,
    confirmations: [],
    remainingGroups: [...new Set(handover.map(item => item.group).filter(Boolean))],
    status: 'pending-confirmation'
  }
  return transfer
}

// 按当前来件刷新换室账本的实到接手与组名单；确认之前先对齐现场。
export function refreshTransfer(transfer, site, events, at = Infinity) {
  const handover = collectOccupancy(site, events, at)
    .filter(item => item.scene === transfer.scene)
    .flatMap(item => item.handover.records.map(record => ({ room: item.room, group: record.group, count: record.count, at: record.at })))
  transfer.observedHandovers = handover
  const groups = new Set(transfer.groups)
  for (const item of handover) if (item.group) groups.add(item.group)
  for (const item of transfer.confirmations) if (item.group) groups.add(item.group)
  transfer.groups = [...groups]
  reevaluate(transfer)
  return transfer
}

// 确认一批：direction 为 transferred-out 或 kept。
// 转出确认若给了目的地房间，必须与实到接手的房间对得上，否则记为争议。
export function confirmTransfer(transfer, confirmation) {
  const direction = confirmation.direction
  if (!['transferred-out', 'kept'].includes(direction)) {
    return { ok: false, error: 'direction 只能是 transferred-out 或 kept' }
  }
  const count = confirmation.count
  if (!Number.isSafeInteger(count) || count <= 0) {
    return { ok: false, error: 'count 必须是正整数' }
  }
  if (!Number.isFinite(confirmation.at)) return { ok: false, error: 'at 必须是场景秒' }
  if (confirmation.at > transfer.confirmBy) {
    return { ok: false, error: '超过确认截止时刻', confirmBy: transfer.confirmBy }
  }
  const existing = transfer.confirmations.find(item =>
    item.group === (confirmation.group ?? null) && item.room === (confirmation.room ?? null))
  if (existing) {
    return { ok: false, error: '该组已确认', previous: existing }
  }
  const record = {
    group: confirmation.group ?? null,
    room: confirmation.room ?? null,
    count,
    direction,
    at: confirmation.at
  }
  // 转出到某房必须有该组在该房的接手记录；只有别处接手或没有接手都不能算。
  if (direction === 'transferred-out' && record.room !== null) {
    const observed = transfer.observedHandovers
      .filter(item => item.room === record.room && (record.group === null || item.group === record.group))
      .reduce((sum, item) => sum + item.count, 0)
    if (observed < count) {
      // 目的地对不上时不写入确认，避免一次误填把整单锁成争议；教务可按实到房间重试。
      return {
        ok: false,
        error: '该组在该房没有足够的实到接手记录',
        observedAtRoom: observed,
        declared: count,
        status: transfer.status
      }
    }
  }
  transfer.confirmations.push(record)
  reevaluate(transfer)
  return { ok: true, confirmation: record, status: transfer.status }
}

function reevaluate(transfer) {
  const transferred = transfer.confirmations.filter(item => item.direction === 'transferred-out')
  const kept = transfer.confirmations.filter(item => item.direction === 'kept')
  transfer.transferredCount = transferred.reduce((sum, item) => sum + item.count, 0)
  transfer.keptCount = kept.reduce((sum, item) => sum + item.count, 0)
  const observed = transfer.observedHandovers.reduce((sum, item) => sum + item.count, 0)
  const declared = transfer.transferredCount
  // 声称转出的人数超过门口/实地真正接手的人数，不能当作已完成。
  if (declared > observed) {
    transfer.status = 'disputed'
    transfer.dispute = { declared, observed, excess: declared - observed }
    transfer.remainingGroups = transfer.groups.filter(group =>
      !transfer.confirmations.some(item => item.group === group))
    return
  }
  // 每一批都要明确转出或留场，不能只确认一部分就宣布完成。
  transfer.remainingGroups = transfer.groups.filter(group =>
    !transfer.confirmations.some(item => item.group === group))
  if (transfer.remainingGroups.length > 0) {
    transfer.status = transfer.confirmations.length ? 'partially-confirmed' : 'pending-confirmation'
    return
  }
  if (kept.length > 0) {
    transfer.status = transferred.length > 0 ? 'partially-transferred' : 'kept'
    return
  }
  transfer.status = transferred.length > 0 ? 'confirmed' : 'pending-confirmation'
}

export function transferExpired(transfer, at) {
  return Number.isFinite(at) && at > transfer.confirmBy
}

export function describeTransfer(transfer, at = Infinity) {
  const remainingGroups = transfer.remainingGroups ?? transfer.groups.filter(group =>
    !transfer.confirmations.some(item => item.group === group))
  return {
    id: transfer.id,
    scene: transfer.scene,
    from: transfer.from,
    to: transfer.to,
    issuedAt: transfer.issuedAt,
    confirmBy: transfer.confirmBy,
    overdue: transferExpired(transfer, at),
    status: transfer.status,
    dispute: transfer.dispute ?? null,
    transferredCount: transfer.transferredCount ?? 0,
    keptCount: transfer.keptCount ?? 0,
    groups: transfer.groups,
    remainingGroups,
    confirmations: transfer.confirmations,
    observedHandovers: transfer.observedHandovers,
    plan: {
      order: transfer.plan.order,
      newRoomReadyAt: transfer.plan.newRoomReadyAt,
      feasible: transfer.plan.feasible,
      feasibleWithPreparation: transfer.plan.feasibleWithPreparation,
      blockers: transfer.plan.blockers,
      source: transfer.plan.source
    }
  }
}
