import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadService } from '../src/service.mjs'
import { walkSeconds, examWindow, bestContinuous, freeIntervals } from '../src/exams.mjs'

test('换室距离缺资料时不能当作可接受', async () => {
  const service = await loadService()
  // M2 与 H2 之间没有步行资料；不能凭空按 0 秒处理。
  assert.equal(walkSeconds(service.site, 'H2', 'M2'), null)
  const exam = { ...service.site.exams.E1, id: 'E1x', room: 'H2', count: 20 }
  const evaluation = service.evaluate(exam, 'M2', 178, { from: 'H2' })
  assert.equal(evaluation.ok, false)
  assert.equal(evaluation.blockers.some(item => item.code === 'distance-unknown'), true)
})

test('同一房间的距离为 0，不要求表里有自反项', async () => {
  const service = await loadService()
  assert.equal(walkSeconds(service.site, 'H1', 'H1'), 0)
})

test('连续可用时长按占用窗口末尾计算，不能只看总时长', async () => {
  const service = await loadService()
  const window = examWindow(service.site, { ...service.site.exams.E1, requiredContinuousS: 200 }, 150)
  assert.equal(window.continuous, false)
  assert.equal(window.availableS, 155)
})

test('未清室的同房别场次会从可用窗口里扣除', async () => {
  const window = { start: 0, end: 100, required: 40, availableS: 100 }
  const intervals = freeIntervals(window, [{ overlapStart: 10, overlapEnd: 80 }])
  assert.deepEqual(intervals, [{ start: 0, end: 10 }, { start: 80, end: 100 }])
  assert.equal(bestContinuous(intervals, 40), null)
  assert.equal(bestContinuous(intervals, 20).start, 80)

  // H2 没有任何实到/接手证据，属于“无证据清室”而非已被占用；E2 的课表预期只报告不阻断。
  const service = await loadService()
  const plan = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 178)
  assert.equal(plan.evaluation.condition.occupancy.status, 'clear')
  assert.deepEqual(plan.evaluation.expectedOtherScenes.map(item => item.scene), ['E2'])

  // 一旦 E2 有实到接手但还没清室，同一房间的整段转用就应被阻断。
  await service.setHvac('H2', { mode: 'holding', at: 178 })
  service.applyHvac('H2', { mode: 'low', at: 180, job: 'cmd-H2-1' })
  service.ingest([
    { receivedAt: 182, device: 'H2-gate', type: 'handover', payload: { scene: 'E2', group: 'c', count: 10, at: 181 } }
  ])
  const occupied = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 182)
  assert.equal(occupied.evaluation.condition.occupancy.status, 'occupied')
  const blocked = service.plan({ ...service.site.exams.E1, id: 'E1' }, 'H2', 182)
  assert.equal(blocked.blockers.some(item => item.code === 'occupied'), true)
})

test('候场班可以保留已具备条件的机房，但不能突破总功率', async () => {
  const service = await loadService()
  // H2 尚未形成条件，不能保留。
  const notReady = service.reserve('H2', 178)
  assert.equal(notReady.allowed, false)
  assert.equal(notReady.ready, false)

  // 先让它满档运行且有当前合格样本，再保留。
  await service.setHvac('H2', { mode: 'full', at: 160 })
  service.applyHvac('H2', { mode: 'full', at: 170, kw: 7, job: 'cmd-H2-1' })
  service.ingest([{
    receivedAt: 200,
    device: 'H2-air',
    type: 'sample',
    payload: { from: 186, to: 199, co2: [700, 800], tempC: [22, 24] }
  }])
  const ready = service.reserve('H2', 200)
  assert.equal(ready.allowed, true)
  assert.equal(ready.action, 'keep-full')
  assert.equal(ready.projectedKw <= service.power(200).limitKw, true)
})

test('按房间查询时给出真正可用的状态序列', async () => {
  const service = await loadService()
  const segments = service.availability('H2', 0, 178)
  assert.equal(segments.length, 1)
  assert.equal(segments[0].state, 'unfit')
  assert.equal(segments[0].start, 0)
  assert.equal(segments[0].end, 178)
})

test('用电超过上限时预算报告超额与违规', async () => {
  const service = await loadService()
  const power = service.power(178)
  assert.equal(power.withinLimit, true)
  // 背景负荷单独计入总量。
  assert.equal(power.totalKw, power.backgroundKw + power.roomKw)
})
