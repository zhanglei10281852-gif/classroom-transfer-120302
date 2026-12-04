import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadService } from '../src/service.mjs'
import { createTransfer } from '../src/transfer-ledger.mjs'

test('补报与重送原样保留，核算视图去重', async () => {
  const service = await loadService()
  const duplicate = {
    receivedAt: 190,
    device: 'H1-gate',
    type: 'entry',
    payload: { id: 'gate41', in: 12, out: 0, scene: 'E1', blind: [0, 1], at: 142 }
  }
  const result = service.ingest([duplicate])
  assert.equal(result.duplicates, 1)
  assert.equal(service.rawEvents.length, 14)
  assert.equal(service.events.length, 13)
  // 重送不应把 H1 的入场人数再算一次。
  assert.equal(service.room('H1', 190).occupancy.tracks[0].gate.in, 35)
})

test('重送内容不同时报告冲突但不覆盖首个记录', async () => {
  const service = await loadService()
  service.ingest([{
    receivedAt: 191,
    device: 'H1-gate',
    type: 'entry',
    payload: { id: 'gate41', in: 99, out: 0, scene: 'E1', blind: [0, 1], at: 142 }
  }])
  assert.equal(service.conflicts.length, 1)
  assert.equal(service.conflicts[0].kept.in, 12)
  assert.equal(service.room('H1', 191).occupancy.tracks[0].gate.in, 35)
})

test('停止预处理只有 applied 才算腾出用电', async () => {
  const service = await loadService()
  const before = service.room('H1', 187)
  assert.equal(before.release.released, false)
  assert.equal(before.release.reason, 'full-running')
  // 只收到停止指令，尚未应用。
  service.ingest([{ receivedAt: 200, device: 'H1-hvac', type: 'received', payload: { job: 'p4', mode: 'off', at: 199 } }])
  const pending = service.room('H1', 201)
  assert.equal(pending.release.released, false)
  assert.equal(pending.release.pending, true)
  // 真正应用后才释放功率。
  service.ingest([{ receivedAt: 206, device: 'H1-hvac', type: 'applied', payload: { job: 'p4', mode: 'off', at: 205 } }])
  const released = service.room('H1', 207)
  assert.equal(released.release.released, true)
  assert.equal(released.load.state, 'off')
  assert.equal(released.hvac.kw, 0)
})

test('面板被留在旧档时与真正应用不一致要报告', async () => {
  const service = await loadService()
  service.ingest([{ receivedAt: 200, device: 'H1-hvac', type: 'panel', payload: { job: 'p3', mode: 'full', at: 198 } }])
  const room = service.room('H1', 201)
  assert.equal(room.panel.present, true)
  assert.equal(room.panel.panelMode, 'full')
  assert.equal(room.panel.appliedMode, 'low')
  assert.equal(room.panel.agrees, false)
  assert.equal(room.panel.stale, true)
  // 面板不能当作运行档依据。
  assert.equal(room.load.state, 'holding')
})

test('邻室预订占住同组唯一满档名额，另一房不可用', async () => {
  const service = await loadService()
  const booked = service.bookReservation({ room: 'H2', scene: 'E2', mode: 'full', from: 170, to: 200 })
  assert.equal(booked.ok, true)
  // E1 转到同组 H2 会与 E2 的预订冲突。
  const plan = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 177)
  assert.equal(plan.blockers.some(item => item.code === 'room-reserved'), true)
  assert.equal(plan.source.required, true)
  assert.equal(plan.source.safe, true)
})

test('同组已有别房满档预订时不能再登记满档', async () => {
  const service = await loadService()
  service.bookReservation({ room: 'H2', scene: 'E2', mode: 'full', from: 170, to: 200 })
  const second = service.bookReservation({ room: 'H1', scene: 'E9', mode: 'full', from: 175, to: 190 })
  assert.equal(second.ok, false)
  assert.equal(second.group, 'ACX')
  // 维持档不受满档名额限制。
  const holding = service.bookReservation({ room: 'H1', scene: 'E9', mode: 'holding', from: 175, to: 190 })
  assert.equal(holding.ok, true)
})

test('换室按考场组逐批确认，未确认完不能宣布完成', async () => {
  const service = await loadService()
  const created = service.createTransfer('E1', 'H2', 178)
  assert.equal(created.ok, true)
  assert.equal(created.transfer.confirmBy, 226)
  const first = service.confirmTransfer(created.transfer.id, { group: 'a', count: 21, direction: 'transferred-out' }, 180)
  assert.equal(first.transfer.status, 'partially-confirmed')
  assert.deepEqual(first.transfer.remainingGroups, ['b'])
  const second = service.confirmTransfer(created.transfer.id, { group: 'b', count: 15, direction: 'transferred-out' }, 181)
  assert.equal(second.transfer.status, 'confirmed')
  assert.deepEqual(second.transfer.remainingGroups, [])
})

test('超过确认截止不能再确认，声明转出超过实到人数记为争议', async () => {
  const service = await loadService()
  const created = service.createTransfer('E1', 'H2', 178)
  const late = service.confirmTransfer(created.transfer.id, { group: 'a', count: 21, direction: 'transferred-out' }, 300)
  assert.equal(late.ok, false)
  const overstated = service.confirmTransfer(created.transfer.id, { group: 'a', count: 99, direction: 'transferred-out' }, 180)
  assert.equal(overstated.ok, true)
  assert.equal(overstated.transfer.status, 'disputed')
  assert.equal(overstated.transfer.dispute.excess > 0, true)
})

test('旧室仍可安全占用时先准备新室，并提示连续使用风险', async () => {
  const service = await loadService()
  const plan = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 178)
  assert.equal(plan.order, 'prepare-new-then-handover')
  assert.equal(plan.source.safe, true)
  assert.equal(plan.canKeepContinuous, false)
  assert.equal(plan.warnings[0].code, 'continuous-at-risk')
})

test('空气质量超过 unsafe 时旧室不能视为安全占用', async () => {
  const service = await loadService()
  service.ingest([{
    receivedAt: 190,
    device: 'H1-air',
    type: 'sample',
    payload: { from: 176, to: 189, co2: [1450, 1600], tempC: [26, 27] }
  }])
  const room = service.room('H1', 190)
  assert.equal(room.comfort.mustEvacuate, true)
  const support = service.keepSupport('H1', 190)
  assert.equal(support.safe, false)
  const plan = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 190)
  assert.equal(plan.order, 'prepare-new-and-evacuate-concurrently')
})

test('按房间给出实际可用区段与连续候选', async () => {
  const service = await loadService()
  const segments = service.availability('H1', 0, 180)
  assert.equal(segments.at(0).state, 'unfit')
  assert.ok(segments.some(item => item.state === 'occupied'))
  assert.equal(segments.at(-1).state, 'unfit')
  const continuous = service.continuous('H2', 0, 180, 60)
  assert.deepEqual(continuous.candidates, [])
})

test('下一场报告窗口能否兑现连续使用', async () => {
  const service = await loadService()
  const h1 = service.nextExam('H1', 178)
  assert.equal(h1.current.scene, 'E1')
  assert.equal(h1.current.canFit, false)
  assert.equal(h1.next, null)
})

test('登记未登记场次后可查询，且不影响原课表', async () => {
  const service = await loadService()
  const registered = service.registerExam({
    id: 'X1', room: 'M2', count: 18, requiredContinuousS: 60,
    earliest: 400, occupiedThrough: 500, maxExchangeS: 40
  })
  assert.equal(registered.ok, true)
  const exam = service.exam('X1', 400)
  assert.equal(exam.exam.count, 18)
  assert.equal(service.site.exams.X1, undefined)
})

test('换室账本按组确认，不能重复确认同组', async () => {
  const service = await loadService()
  const created = service.createTransfer('E1', 'H2', 178)
  service.confirmTransfer(created.transfer.id, { group: 'a', count: 21, direction: 'transferred-out' }, 180)
  const again = service.confirmTransfer(created.transfer.id, { group: 'a', count: 21, direction: 'kept' }, 181)
  assert.equal(again.ok, false)
})
