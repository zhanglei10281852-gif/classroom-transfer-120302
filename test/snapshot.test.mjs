import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server.mjs'
import { createService } from '../src/service.mjs'
import { loadInputs } from '../inspect-inputs.mjs'

test('运行时登记与新来件可写入快照并重新加载', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const snapshot = join(directory, 'state.json')

  const first = await startServer({ port: 0, snapshot })
  await fetch(first.url + '/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: 'H2', scene: 'E2', from: 170, to: 200 })
  })
  await fetch(first.url + '/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ receivedAt: 200, device: 'H1-hvac', type: 'applied', payload: { job: 'p4', mode: 'off', at: 199 } })
  })
  await first.server.close()
  // 等待异步落盘。
  await new Promise(resolve => setTimeout(resolve, 200))
  const raw = JSON.parse(await readFile(snapshot, 'utf8'))
  assert.equal(raw.events.length, 14)
  assert.equal(raw.bookings.length, 1)

  const second = await startServer({ port: 0, snapshot })
  t.after(() => new Promise(resolve => second.server.close(resolve)))
  const health = await (await fetch(second.url + '/health')).json()
  assert.equal(health.events, 14)
  const h1 = await (await fetch(second.url + '/rooms/H1?at=201')).json()
  assert.equal(h1.hvac.mode, 'off')
  const bookings = await (await fetch(second.url + '/bookings')).json()
  assert.equal(bookings.length, 1)
})

test('快照缺少必要字段时拒绝加载', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-bad-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const snapshot = join(directory, 'state.json')
  await import('node:fs/promises').then(fs => fs.writeFile(snapshot, '{"site":{}}'))
  await assert.rejects(startServer({ port: 0, snapshot }), /快照需要 site 与 events/u)
})
