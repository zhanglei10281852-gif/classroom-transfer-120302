import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadService } from '../src/service.mjs'

test('读取资料并区分补报重送与坏记录', async () => {
  const service = await loadService()
  assert.equal(service.rawEvents.length, 13)
  assert.equal(service.events.length, 13)
  assert.equal(service.duplicates.length, 0)
  assert.equal(service.latestObservationAt(), 178)
})

test('H1 有离场和接手去处才算清室，M1/M2 已实际接手在场', async () => {
  const service = await loadService()
  const h1 = service.room('H1', 187)
  assert.equal(h1.occupancy.status, 'clear')
  assert.equal(h1.occupancy.occupancyMin, 0)
  assert.equal(h1.occupancy.tracks[0].clearing.evidence.leave, true)
  assert.equal(h1.occupancy.tracks[0].clearing.evidence.handoverElsewhere, 36)

  const m1 = service.room('M1', 187)
  assert.equal(m1.occupancy.status, 'occupied')
  assert.equal(m1.occupancy.occupancyMin, 21)
  assert.equal(m1.occupancy.occupancyMax, 21)
  assert.equal(m1.hvac.mode, 'none')
  assert.equal(m1.ready, false)

  const m2 = service.room('M2', 187)
  assert.equal(m2.occupancy.status, 'occupied')
  assert.equal(m2.occupancy.occupancyMin, 15)
  assert.equal(m2.ready, false)
})

test('H1 空调只收到 low 指令并已应用，但室内条件不合格', async () => {
  const service = await loadService()
  const h1 = service.room('H1', 170)
  assert.equal(h1.hvac.mode, 'low')
  assert.equal(h1.hvac.kw, 2)
  assert.equal(h1.comfort.comfortable, false)
  assert.equal(h1.comfort.sustainedBreach, true)
  assert.equal(h1.ready, false)
  assert.equal(h1.runningButUnfit, false)
  assert.equal(h1.load.state, 'holding')
  // 到 187 时样本已过期，不能继续沿用旧读数声称合格或持续越界。
  const stale = service.room('H1', 187)
  assert.equal(stale.comfort.reason, 'stale-sample')
  assert.equal(stale.comfort.comfortable, false)
})

test('换室计划先让新室完成准备，旧室支持不提前释放', async () => {
  const service = await loadService()
  // 177：旧室只有接手出处、还没有离场证据，不能清室，必须保留支持。
  const before = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 177)
  assert.equal(before.order, 'prepare-new-then-handover')
  assert.equal(before.conditioningS, 24)
  assert.equal(before.newRoomReadyAt, 201)
  assert.equal(before.evaluation.feasibleWithPreparation, true)
  assert.deepEqual(before.evaluation.expectedOtherScenes.map(item => item.scene), ['E2'])
  assert.equal(before.source.required, true)
  assert.equal(before.source.reason, 'uncleared')

  // 180：离场与接手去处共同成立，旧室已清室，支持才可释放。
  const after = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 180)
  assert.equal(after.source.required, false)
  assert.equal(after.source.reason, 'cleared')
})

test('同组两台满档受 parallelFull 限制', async () => {
  const service = await loadService()
  const power = service.power(187)
  assert.equal(power.totalKw, 6)
  assert.equal(power.withinLimit, true)
  assert.deepEqual(power.loads.groups.ACX.fullRooms, [])
})

test('全房快照能按场次与房间查到现存占用', async () => {
  const service = await loadService()
  const snap = service.snapshot(187)
  assert.deepEqual(snap.scenes.map(scene => scene.scene), ['E1', 'E2'])
  assert.deepEqual(snap.rooms.map(room => room.room), ['H1', 'H2', 'M1', 'M2'])
  const e1 = snap.scenes.find(scene => scene.scene === 'E1')
  assert.equal(e1.stillPresent.max, 36)
})
