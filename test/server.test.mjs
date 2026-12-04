import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startServer } from '../src/server.mjs'

async function withServer(t, options = {}) {
  const started = await startServer({ port: 0, ...options })
  t.after(() => new Promise(resolve => started.server.close(resolve)))
  return started
}

test('健康检查报告已摄入的记录', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/health')
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.events, 13)
  assert.equal(body.latestObservationAt, 178)
})

test('房间状态区分占用、清室和未具备空调条件', async t => {
  const { url } = await withServer(t)
  const h1 = await (await fetch(url + '/rooms/H1?at=187')).json()
  assert.equal(h1.occupancy.status, 'clear')
  assert.equal(h1.hvac.mode, 'low')
  assert.equal(h1.ready, false)

  const m1 = await (await fetch(url + '/rooms/M1?at=187')).json()
  assert.equal(m1.occupancy.status, 'occupied')
  assert.equal(m1.ready, false)

  const missing = await fetch(url + '/rooms/H3')
  assert.equal(missing.status, 404)
})

test('按房间查询真正可用的区段', async t => {
  const { url } = await withServer(t)
  const body = await (await fetch(url + '/rooms/H1/availability?from=0&to=178')).json()
  assert.equal(body.room, 'H1')
  assert.ok(body.segments.some(segment => segment.state === 'occupied'))
  assert.ok(body.segments.every(segment => segment.end > segment.start))
  const continuous = await (await fetch(url + '/rooms/H1/availability?from=0&to=178&required=60')).json()
  assert.deepEqual(continuous.continuous.candidates, [])
})

test('拒绝格式错误的新来件', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ type: 'no-device' }] })
  })
  assert.equal(response.status, 400)
})

test('受理未登记考试并给出需要准备的空间', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ count: 30, requiredContinuousS: 100, earliest: 200, occupiedThrough: 400, at: 187, allowAnyRoom: true })
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.ranked.rejected.length > 0, true)
})

test('换室计划保留旧场支持并给出准备顺序', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/exams/E1/transfer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'H2', at: 177 })
  })
  const body = await response.json()
  assert.equal(body.order, 'prepare-new-then-handover')
  assert.equal(body.source.required, true)
  assert.equal(body.newRoomReadyAt, 201)})

test('按场次核对哪些批次已转出、哪些仍留场', async t => {
  const { url } = await withServer(t)
  const body = await (await fetch(url + '/exams/E1/reconcile?at=187')).json()
  const h1 = body.find(room => room.room === 'H1')
  assert.equal(h1.presentMax, 0)
  const m1 = body.find(room => room.room === 'M1')
  assert.equal(m1.presentMin, 21)
})

test('下达空调只算收到，回报应用后才改变档位', async t => {
  const { url } = await withServer(t)
  const command = await fetch(url + '/rooms/H2/hvac', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'full', at: 180 })
  })
  assert.equal(command.status, 202)
  const commandBody = await command.json()
  assert.equal(commandBody.command.status, 'received')
  assert.equal(commandBody.awaitingApplication, true)
  // 只收到时房间仍是 off。
  const before = await (await fetch(url + '/rooms/H2?at=185')).json()
  assert.equal(before.hvac.mode, 'none')

  const applied = await fetch(url + '/rooms/H2/hvac/applied', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'full', at: 190, kw: 7, job: commandBody.command.job })
  })
  assert.equal(applied.status, 200)
  const after = await (await fetch(url + '/rooms/H2?at=191')).json()
  assert.equal(after.hvac.mode, 'full')
  assert.equal(after.load.state, 'full')
})

test('面板留在旧档时不改变真正应用档位', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/rooms/H1/hvac/panel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'full', at: 180 })
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.panel.panelMode, 'full')
  assert.equal(body.panel.appliedMode, 'low')
  assert.equal(body.panel.stale, true)
  const room = await (await fetch(url + '/rooms/H1?at=181')).json()
  assert.equal(room.load.state, 'holding')
})

test('邻室预订可登记并占住分组名额', async t => {
  const { url } = await withServer(t)
  const booking = await fetch(url + '/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: 'H2', scene: 'E2', mode: 'full', from: 170, to: 200 })
  })
  assert.equal(booking.status, 201)
  const second = await fetch(url + '/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: 'H1', scene: 'E9', mode: 'full', from: 175, to: 190 })
  })
  assert.equal(second.status, 409)
})

test('换室指令按组确认，超时或人数不符被拒', async t => {
  const { url } = await withServer(t)
  const created = await fetch(url + '/transfers', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scene: 'E1', to: 'H2', at: 178 })
  })
  const transfer = await created.json()
  const id = transfer.transfer.id

  const mismatch = await fetch(url + '/transfers/' + id + '/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ group: 'a', count: 21, direction: 'transferred-out', room: 'M2', at: 180 })
  })
  assert.equal(mismatch.status, 409)

  const ok = await fetch(url + '/transfers/' + id + '/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ group: 'a', count: 21, direction: 'transferred-out', room: 'M1', at: 180 })
  })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).transfer.status, 'partially-confirmed')

  const late = await fetch(url + '/transfers/' + id + '/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ group: 'b', count: 15, direction: 'transferred-out', room: 'M2', at: 300 })
  })
  assert.equal(late.status, 409)
})

test('来件追加后立即反映到房间状态，重送不重复计数', async t => {
  const { url } = await withServer(t)
  const response = await fetch(url + '/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      receivedAt: 200,
      device: 'H1-hvac',
      type: 'applied',
      payload: { job: 'p4', mode: 'off', at: 199 }
    })
  })
  assert.equal(response.status, 202)
  const room = await (await fetch(url + '/rooms/H1?at=201')).json()
  assert.equal(room.hvac.mode, 'off')
  assert.equal(room.load.kw, 0)
  assert.equal(room.release.released, true)
})

test('降档后报告下一场是否还能兑现', async t => {
  const { url } = await withServer(t)
  const outlook = await (await fetch(url + '/rooms/H1/outlook?at=187')).json()
  assert.equal(outlook.state, 'holding')
  assert.equal(outlook.mustRestartBy, null)
})
