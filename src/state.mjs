// 本地状态快照：保存资料路径、运行时登记（场次/预订）与原始来件。
// 运行时动作只追加，不改写 inputs 原始资料。
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

let current = null
let snapshotFile = null
const actions = []

export function remember(service) {
  current = service
}

export function getService() {
  return current
}

export async function setSnapshotFile(file) {
  snapshotFile = file ? String(file) : null
}

export function recordAction(action) {
  const entry = {
    at: action.at ?? null,
    kind: action.kind,
    payload: action.payload ?? {},
    recordedAt: Date.now()
  }
  actions.push(entry)
  if (snapshotFile && current) schedulePersist()
  return entry
}

export function listActions(from = 0) {
  return actions.slice(from)
}

export function summary() {
  const service = current
  return {
    ready: Boolean(service),
    events: service?.rawEvents.length ?? 0,
    duplicates: service?.duplicates.length ?? 0,
    rejected: service?.rejected.length ?? 0,
    bookings: service?.bookings.length ?? 0,
    registered: Object.keys(service?.registered ?? {}).length,
    actions: actions.length,
    latestObservationAt: service?.latestObservationAt() ?? null
  }
}

let timer = null
let writing = Promise.resolve()
function schedulePersist() {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    writing = writing.then(persist).catch(() => {})
  }, 50)
}

async function persist() {
  if (!snapshotFile || !current) return
  const payload = {
    savedAt: new Date().toISOString(),
    site: current.site,
    events: current.rawEvents,
    bookings: current.bookings,
    registered: current.registered,
    actions
  }
  await mkdir(dirname(snapshotFile), { recursive: true }).catch(() => {})
  await writeFile(snapshotFile, JSON.stringify(payload, null, 2))
}

export async function loadSnapshot(file) {
  const raw = JSON.parse(await readFile(file, 'utf8'))
  if (!raw || typeof raw !== 'object' || !raw.site || !Array.isArray(raw.events)) {
    throw new Error('快照需要 site 与 events')
  }
  actions.length = 0
  for (const action of raw.actions ?? []) actions.push(action)
  snapshotFile = file
  return {
    site: raw.site,
    events: raw.events,
    bookings: Array.isArray(raw.bookings) ? raw.bookings : [],
    registered: raw.registered && typeof raw.registered === 'object' ? raw.registered : {}
  }
}
