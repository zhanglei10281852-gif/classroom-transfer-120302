import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadInputs } from './inspect-inputs.mjs'

test('读取设备来件，保持收件顺序和原始载荷', async () => {
  const { site, events } = await loadInputs()
  assert.deepEqual(Object.keys(site), ["rooms", "power", "exams", "comfort", "walkSeconds"])
  assert.deepEqual(events.map(event => event.receivedAt), [81, 89, 115, 128, 134, 136, 145, 153, 157, 171, 177, 179, 187])
  assert.deepEqual(events.filter(event => event.type === "entry").map(event => event.payload), [{"id": "gate39", "in": 23, "out": 0, "scene": "E1", "blind": [0, 3], "at": 80}, {"id": "gate41", "in": 12, "out": 0, "scene": "E1", "blind": [0, 1], "at": 142}])
})

test('换工作目录仍可查看配套资料', async () => {
  const entry = fileURLToPath(new URL('./inspect-inputs.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).frames, 13)
})

test('坏的设备来件报告具体文件和序号', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'device-input-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'site.json'), '{}')
  await writeFile(join(directory, 'telemetry.json'), '{"events":[{"type":"no-device"}]}')
  await assert.rejects(loadInputs(directory), /telemetry\.json.*第 1 条/u)
})
