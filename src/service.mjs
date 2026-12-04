// 服务装配：读取 site/telemetry，建立去重后的核算视图，暴露查询、受理与登记能力。
// 原始来件始终原样保留；只对核算视图做去重，重送/补报在响应里单独报告。
// 运行时的预订登记、场次登记只叠加在 siteView 上，不改动 inputs 原始资料。
import { loadInputs } from '../inspect-inputs.mjs'
import { dedupeEvents, validateEvent, latestObservationAt } from './records.mjs'
import { sortEvents } from './time.mjs'
import { collectHvac, comfortAt } from './hvac.mjs'
import { collectOccupancy } from './occupancy.mjs'
import { powerBudget, roomOutlook, reservationConflicts, canRunFull } from './power.mjs'
import { evaluateEntrance, rankRooms } from './exams.mjs'
import { planTransfer, reconcileHandovers, reserveHold, transferStatus, keepSourceSupport } from './transfer.mjs'
import { snapshot, roomStatus, examStatus } from './status.mjs'
import { availabilitySegments, continuousAvailable } from './availability.mjs'
import { createTransfer, confirmTransfer, describeTransfer, refreshTransfer } from './transfer-ledger.mjs'
import { isFull, isLow, isStop, releaseStatus } from './hvac.mjs'

export function createService(site, rawEvents) {
  const bookings = []
  const registered = {}
  const transfers = new Map()
  const commands = []
  // 运行时登记的短时预订/场次并入核算视图；原始 site 资料保持只读。
  const siteView = () => (bookings.length || Object.keys(registered).length)
    ? {
        ...site,
        exams: { ...(site.exams ?? {}), ...registered },
        reservations: [...(site.reservations ?? []), ...bookings]
      }
    : site

  const events = []
  const rejected = []
  for (const [index, event] of rawEvents.entries()) {
    try {
      validateEvent(event, '第 ' + (index + 1) + ' 条设备记录')
      events.push(event)
    } catch (error) {
      rejected.push({ index, message: error.message })
    }
  }
  let deduped = dedupeEvents(events)
  let ordered = sortEvents(deduped.events)
  let retained = rawEvents.slice()

  const hvacAt = at => collectHvac(siteView(), ordered, at)

  function ingest(incoming) {
    for (const [index, event] of incoming.entries()) {
      validateEvent(event, '新来件第 ' + (index + 1) + ' 条')
      retained.push(event)
    }
    deduped = dedupeEvents(retained)
    ordered = sortEvents(deduped.events)
    return { received: incoming.length, duplicates: deduped.duplicates.length, conflicts: deduped.conflicts.length }
  }

  const service = {
    site,
    get rawEvents() { return retained },
    get events() { return deduped.events },
    get ordered() { return ordered },
    get duplicates() { return deduped.duplicates },
    get conflicts() { return deduped.conflicts },
    get rejected() { return rejected },
    get bookings() { return bookings },
    get registered() { return registered },
    get commands() { return commands },
    latestObservationAt: () => latestObservationAt(deduped.events),

    ingest,
    // 登记邻室短时预订；同一控制分组的满档名额会被占用。
    bookReservation(request) {
      const room = request?.room
      if (!site.rooms?.[room]) return { ok: false, error: '未知房间 ' + room }
      const from = request.from
      const to = request.to
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        return { ok: false, error: '预订区间无效' }
      }
      const mode = request.mode ?? 'full'
      if (!['full', 'holding'].includes(mode)) return { ok: false, error: 'mode 只能是 full 或 holding' }
      const scene = request.scene ?? null
      const conflicts = reservationConflicts(siteView(), room, from, to, scene)
      const group = site.rooms[room].group
      const groupFull = [...(site.reservations ?? []), ...bookings].filter(item =>
        site.rooms[item.room]?.group === group && (item.mode ?? 'full') === 'full' &&
        item.room !== room && scene !== item.scene && item.from < to && from < item.to)
      // parallelFull 为 1 的分组里已有别房满档预订，本房不能再登记满档。
      const allowed = site.power?.groups?.[group]?.parallelFull ?? 1
      if (mode === 'full' && groupFull.length >= allowed) {
        return { ok: false, error: '同组满档名额已被占用', group, conflicts: groupFull }
      }
      const booking = { id: request.id ?? room + '@' + from + '-' + to, room, scene, mode, from, to, kw: request.kw ?? null }
      bookings.push(booking)
      return { ok: true, booking, roomConflicts: conflicts }
    },
    // 登记未登记场次后即可按场次查询；只保留在服务视图里。
    registerExam(request) {
      const normalized = normalizeExamRequest(siteView(), request)
      if (normalized.error) return { ok: false, error: normalized.error }
      const id = request.id ?? 'adhoc'
      registered[id] = normalized.exam
      return { ok: true, exam: { id, ...normalized.exam } }
    },

    // 调整空调：下达 received 指令，核对待应用/已应用状态。
    // 真正的档位与功率只认 applied；只下达不等于形成条件，也不等于腾出用电。
    async setHvac(room, request, at = Infinity) {
      if (!site.rooms?.[room]) return { ok: false, error: '未知房间 ' + room }
      const mode = request?.mode
      if (!isFull(mode) && !isLow(mode) && !isStop(mode)) {
        return { ok: false, error: 'mode 只能是 full、holding 或 off' }
      }
      const view = siteView()
      const hvac = hvacAt(at)
      if (isFull(mode)) {
        const power = canRunFull(view, hvac, room, at)
        if (!power.ok) return { ok: false, error: '不能开满档：' + power.reason, power }
      }
      const job = request.job ?? 'cmd-' + room + '-' + (commands.length + 1)
      const commandAt = Number.isFinite(request.at) ? request.at : at
      if (!Number.isFinite(commandAt)) return { ok: false, error: '需要 at（场景秒）' }
      const event = {
        receivedAt: commandAt,
        device: room + '-hvac',
        type: 'received',
        payload: { job, mode: mode === 'holding' ? 'low' : mode, at: commandAt }
      }
      ingest([event])
      const command = {
        room,
        job,
        mode,
        at: commandAt,
        status: 'received',
        expectedKw: isFull(mode) ? site.rooms[room].controlledKw : isLow(mode) ? site.rooms[room].holdingKw : 0
      }
      commands.push(command)
      return {
        ok: true,
        command,
        // 收到不等于形成条件；要等设备回报 applied。
        awaitingApplication: true,
        current: hvacAt(commandAt).find(item => item.room === room)?.applied ?? null,
        release: releaseStatus(view, hvacAt(commandAt), room, commandAt)
      }
    },
    // 设备回报已应用；记录 applied 来件并核对功率与面板。
    applyHvac(room, request) {
      if (!site.rooms?.[room]) return { ok: false, error: '未知房间 ' + room }
      const mode = request?.mode
      if (typeof mode !== 'string' || !mode) return { ok: false, error: '需要 mode' }
      const at = request.at
      if (!Number.isFinite(at)) return { ok: false, error: '需要 at（场景秒）' }
      const kw = Number.isFinite(request.kw) ? request.kw : null
      ingest([{
        receivedAt: Number.isFinite(request.receivedAt) ? request.receivedAt : at,
        device: room + '-hvac',
        type: 'applied',
        payload: { job: request.job ?? null, mode, at, ...(kw === null ? {} : { kw }) }
      }])
      const command = commands.find(item => item.job === request.job && item.room === room)
      if (command) {
        command.status = 'applied'
        command.appliedAt = at
      }
      const roomStatusView = roomStatus(siteView(), ordered, hvacAt(at), room, at)
      return { ok: true, room: roomStatusView.room, hvac: roomStatusView.hvac, panel: roomStatusView.panel, load: roomStatusView.load }
    },
    // 面板回报（可能被留在旧档）：只记录，不改变真正档位。
    reportPanel(room, request) {
      if (!site.rooms?.[room]) return { ok: false, error: '未知房间 ' + room }
      const mode = request?.mode
      if (typeof mode !== 'string' || !mode) return { ok: false, error: '需要 mode' }
      const at = Number.isFinite(request.at) ? request.at : null
      if (at === null) return { ok: false, error: '需要 at（场景秒）' }
      ingest([{ receivedAt: at, device: room + '-hvac', type: 'panel', payload: { mode, at } }])
      const roomStatusView = roomStatus(siteView(), ordered, hvacAt(at), room, at)
      return { ok: true, panel: roomStatusView.panel, hvac: roomStatusView.hvac }
    },

    snapshot(at = Infinity) {
      return snapshot(siteView(), ordered, hvacAt(at), at)
    },
    room(room, at = Infinity) {
      if (!site.rooms?.[room]) return null
      return roomStatus(siteView(), ordered, hvacAt(at), room, at)
    },
    exam(scene, at = Infinity) {
      if (!siteView().exams?.[scene]) return null
      return examStatus(siteView(), ordered, hvacAt(at), scene, at)
    },
    occupancy(at = Infinity) {
      return collectOccupancy(siteView(), ordered, at)
    },
    power(at = Infinity) {
      return powerBudget(siteView(), hvacAt(at), at)
    },
    comfort(at = Infinity) {
      return comfortAt(siteView(), hvacAt(at), at)
    },
    outlook(room, at = Infinity) {
      if (!site.rooms?.[room]) return null
      return roomOutlook(siteView(), hvacAt(at), room, at)
    },
    // 受理一场未登记考试：按请求要求评估现有房间，不改动已登记课表。
    acceptExam(request, at = Infinity) {
      const normalized = normalizeExamRequest(siteView(), request)
      if (normalized.error) return { ok: false, error: normalized.error }
      const exam = normalized.exam
      const hvac = hvacAt(at)
      const ranked = rankRooms(siteView(), ordered, hvac, exam, at, {
        from: request.from ?? (siteView().exams?.[request.fromScene]?.room ?? exam.room),
        submittedAt: request.submittedAt ?? at,
        count: exam.count
      })
      return {
        ok: true,
        exam,
        ranked,
        recommended: ranked.ready.map(item => item.room),
        needsPreparation: ranked.withPreparation.map(item => ({ room: item.room, actions: item.preparation.map(reason => reason.code) }))
      }
    },
    evaluate(exam, room, at = Infinity, options = {}) {
      return evaluateEntrance(siteView(), ordered, hvacAt(at), exam, room, at, options)
    },
    plan(exam, room, at = Infinity, options = {}) {
      return planTransfer(siteView(), ordered, hvacAt(at), exam, room, at, options)
    },
    reserve(room, at = Infinity) {
      return reserveHold(siteView(), ordered, hvacAt(at), room, at)
    },
    transferStatus(scene, at = Infinity) {
      return transferStatus(siteView(), ordered, hvacAt(at), scene, at)
    },
    reconcile(scene, at = Infinity) {
      return reconcileHandovers(siteView(), ordered, scene, at)
    },
    keepSupport(room, at = Infinity) {
      return keepSourceSupport(siteView(), ordered, hvacAt(at), room, at)
    },
    availability(room, from = 0, to = Infinity) {
      const now = latestObservationAt(ordered)
      const end = Number.isFinite(to) ? to : now
      const start = Number.isFinite(from) ? from : 0
      return availabilitySegments(siteView(), ordered, hvacAt(end), room, start, end)
    },
    continuous(room, from, to, requiredS) {
      return continuousAvailable(siteView(), ordered, hvacAt(to), room, from, to, requiredS)
    },
    nextExam(room, at = Infinity) {
      return roomStatus(siteView(), ordered, hvacAt(at), room, at).nextExam
    },

    // 换室指令登记为进行中的交接，必须在确认截止前按组了结。
    createTransfer(scene, to, at = Infinity, options = {}) {
      const view = siteView()
      const exam = view.exams?.[scene]
      if (!exam) return { ok: false, error: '未知场次 ' + scene }
      if (!site.rooms?.[to]) return { ok: false, error: '未知房间 ' + to }
      const transfer = createTransfer(view, ordered, hvacAt(at), exam, scene, to, at, options)
      transfers.set(transfer.id, transfer)
      return { ok: true, transfer: describeTransfer(transfer, at) }
    },
    confirmTransfer(id, confirmation, at = Infinity) {
      const transfer = transfers.get(id)
      if (!transfer) return { ok: false, error: '未知换室指令 ' + id }
      // 先按最新来件对齐实到接手，再核对确认内容。
      refreshTransfer(transfer, siteView(), ordered, Number.isFinite(confirmation.at) ? confirmation.at : at)
      if (at > transfer.confirmBy) return { ok: false, error: '已超过确认截止', confirmBy: transfer.confirmBy }
      const result = confirmTransfer(transfer, { ...confirmation, at: Number.isFinite(confirmation.at) ? confirmation.at : at })
      return { ...result, transfer: describeTransfer(transfer, at) }
    },
    getTransfer(id, at = Infinity) {
      const transfer = transfers.get(id)
      if (!transfer) return null
      if (Number.isFinite(at)) refreshTransfer(transfer, siteView(), ordered, at)
      return describeTransfer(transfer, at)
    },
    listTransfers(at = Infinity) {
      if (Number.isFinite(at)) {
        for (const transfer of transfers.values()) refreshTransfer(transfer, siteView(), ordered, at)
      }
      return [...transfers.values()].map(transfer => describeTransfer(transfer, at))
    }
  }
  return service
}

export async function loadService(directory, options = {}) {
  const { site, events } = await loadInputs(directory)
  const service = createService(site, events)
  if (options.attach !== false) {
    const state = await import('./state.mjs')
    state.remember(service)
  }
  return service
}

// 未登记场次需要显式给出要求；缺省沿用现场资料里同楼的可用尺度。
export function normalizeExamRequest(site, request = {}) {
  const count = Number.isSafeInteger(request.count) && request.count > 0 ? request.count : null
  if (!count) return { error: 'count 必须是正整数' }
  const requiredContinuousS = request.requiredContinuousS
  if (!Number.isFinite(requiredContinuousS) || requiredContinuousS <= 0) {
    return { error: 'requiredContinuousS 必须为正数' }
  }
  const maxExchangeS = Number.isFinite(request.maxExchangeS) ? request.maxExchangeS : Infinity
  const earliest = Number.isFinite(request.earliest) ? request.earliest : 0
  const occupiedThrough = Number.isFinite(request.occupiedThrough) ? request.occupiedThrough : null
  if (occupiedThrough === null || occupiedThrough <= earliest) {
    return { error: 'occupiedThrough 必须晚于 earliest' }
  }
  if (earliest + requiredContinuousS > occupiedThrough) {
    return { error: '连续可用时长超出占用窗口' }
  }
  const preferred = request.room ?? request.preferredRoom ?? null
  if (preferred && !site.rooms?.[preferred]) return { error: '未知房间 ' + preferred }
  if (!preferred && !request.allowAnyRoom) {
    return { error: '需要一个首选房间，或 allowAnyRoom: true' }
  }
  return {
    exam: {
      id: request.id ?? 'adhoc',
      room: preferred ?? null,
      count,
      earliest,
      occupiedThrough,
      requiredContinuousS,
      maxExchangeS
    }
  }
}
