// 空调证据：
// - received 只表示指令被收到；applied 才表示机组真正应用。
// - panel 是面板显示/被留在旧档的状态，不能当作当前应用；与 applied 不一致要单独报告。
// - 预处理必须看 applied 的满档应用，且要有当前舒适证据。
// - 环境证据只在样本覆盖的区间内有效；超过 freshS 就当作过期，不能沿用旧读数。
// - 持续越界要求当前越界样本的覆盖时长达到 stableS；超过 unsafe 即刻不可等待。
import { roomOfDevice } from './occupancy.mjs'

export function isFull(mode) {
  return /^(full|high|max|precool|boost)$/i.test(mode ?? '')
}

export function isLow(mode) {
  return /^(low|hold|holding|eco)$/i.test(mode ?? '')
}

export function isStop(mode) {
  return /^(off|stop|shutdown|release)$/i.test(mode ?? '')
}

export function collectHvac(site, events, at = Infinity) {
  const rooms = new Set(Object.keys(site.rooms ?? {}))
  const actions = new Map()
  const samples = new Map()

  for (const { event, start, end } of events) {
    if (end > at) continue
    const payload = event.payload ?? {}
    const room = roomOfDevice(event.device)
    if (!room || !rooms.has(room)) continue
    if (!actions.has(room)) actions.set(room, [])
    if (!samples.has(room)) samples.set(room, [])

    if (event.type === 'received' || event.type === 'applied' || event.type === 'panel') {
      const mode = typeof payload.mode === 'string' ? payload.mode : null
      if (!mode) continue
      const job = typeof payload.job === 'string' ? payload.job : null
      const kw = Number.isFinite(payload.kw) ? payload.kw : null
      actions.get(room).push({ type: event.type, at: start, job, mode, kw })
    } else if (event.type === 'sample') {
      const co2 = Array.isArray(payload.co2) && payload.co2.length === 2 &&
        Number.isFinite(payload.co2[0]) && Number.isFinite(payload.co2[1])
        ? [Math.min(...payload.co2), Math.max(...payload.co2)] : null
      const temp = Array.isArray(payload.tempC) && payload.tempC.length === 2 &&
        Number.isFinite(payload.tempC[0]) && Number.isFinite(payload.tempC[1])
        ? [Math.min(...payload.tempC), Math.max(...payload.tempC)] : null
      samples.get(room).push({ room, start, end, co2, temp })
    }
  }

  return [...actions.keys()].sort().map(room => {
    const plan = site.rooms[room]
    const records = actions.get(room).sort((a, b) => a.at - b.at)
    return {
      room,
      plan,
      actions: records,
      samples: samples.get(room).sort((a, b) => a.start - b.start),
      received: lastOf(records, action => action.type === 'received'),
      applied: lastOf(records, action => action.type === 'applied'),
      panel: lastOf(records, action => action.type === 'panel')
    }
  })
}

function lastOf(records, predicate) {
  return [...records].reverse().find(predicate) ?? null
}

// 某时刻真正应用的档位。只认 applied；received 和 panel 不改变功率与准备状态。
export function effectiveModeAt(site, hvac, room, at) {
  const entry = hvac.find(item => item.room === room)
  if (!entry) return { mode: 'none', kw: 0, at: null, job: null }
  const applied = entry.actions.filter(action => action.type === 'applied' && action.at <= at)
  const last = applied.at(-1)
  if (!last) return { mode: 'none', kw: 0, at: null, job: null }
  const kw = last.kw !== null ? last.kw
    : isFull(last.mode) ? entry.plan.controlledKw
    : isLow(last.mode) ? entry.plan.holdingKw : 0
  return { mode: last.mode, kw, at: last.at, job: last.job }
}

// 停止预处理是否真正腾出用电：必须有一个 applied 的停止/降档，且晚于满档应用。
export function releaseStatus(site, hvac, room, at) {
  const entry = hvac.find(item => item.room === room)
  if (!entry) return { released: false, pending: false, at: null, reason: 'no-data' }
  const appliedFull = entry.actions.filter(action => action.type === 'applied' && isFull(action.mode) && action.at <= at).at(-1) ?? null
  const appliedStop = entry.actions.filter(action => action.type === 'applied' && isStop(action.mode) && action.at <= at).at(-1) ?? null
  const receivedStop = entry.actions.filter(action => action.type === 'received' && isStop(action.mode) && action.at <= at).at(-1) ?? null
  if (appliedStop) {
    return {
      released: true,
      pending: false,
      at: appliedStop.at,
      reason: 'applied-stop',
      lastFullAt: appliedFull?.at ?? null
    }
  }
  if (receivedStop) {
    return {
      released: false,
      pending: true,
      at: receivedStop.at,
      reason: 'received-not-applied',
      lastFullAt: appliedFull?.at ?? null
    }
  }
  return { released: false, pending: false, at: null, reason: appliedFull ? 'full-running' : 'not-running', lastFullAt: appliedFull?.at ?? null }
}

// 面板可能被留在旧档：面板显示与真正应用的档位不一致时要单独报告，不能拿面板当依据。
export function panelStatus(site, hvac, room, at) {
  const entry = hvac.find(item => item.room === room)
  if (!entry || !entry.panel) return { present: false, agrees: null, panelMode: null, appliedMode: null }
  const applied = effectiveModeAt(site, hvac, room, at)
  return {
    present: true,
    agrees: entry.panel.mode === applied.mode,
    panelMode: entry.panel.mode,
    panelAt: entry.panel.at,
    appliedMode: applied.mode,
    appliedAt: applied.at,
    stale: entry.panel.at < (applied.at ?? -Infinity) || entry.panel.mode !== applied.mode
  }
}

// 从当前状态回到满档还要多久（holding 不能代替预处理，仍要完整 conditioningS）。
export function timeToFull(site, hvac, room, at) {
  const plan = site.rooms?.[room]
  const effective = effectiveModeAt(site, hvac, room, at)
  if (isFull(effective.mode)) return { seconds: 0, at, from: effective.mode }
  return { seconds: plan?.conditioningS ?? 0, at: at + (plan?.conditioningS ?? 0), from: effective.mode }
}

export function comfortAt(site, hvac, at = Infinity) {
  const comfort = site.comfort ?? {}
  const co2Max = Number.isFinite(comfort.co2MaxPpm) ? comfort.co2MaxPpm : 1000
  const unsafe = Number.isFinite(comfort.unsafeCo2Ppm) ? comfort.unsafeCo2Ppm : 1400
  const stableS = Number.isFinite(comfort.stableS) ? comfort.stableS : 12
  const freshS = Number.isFinite(comfort.freshS) ? comfort.freshS : stableS * 2
  const tempRange = Array.isArray(comfort.tempC) && comfort.tempC.length === 2
    ? [Math.min(...comfort.tempC), Math.max(...comfort.tempC)] : null

  return hvac.map(entry => {
    const samples = entry.samples.filter(sample => sample.start <= at)
    const current = samples.filter(sample => sample.end >= at - freshS).at(-1) ?? null
    const latest = samples.at(-1) ?? null
    const result = {
      room: entry.room,
      co2Max,
      unsafe,
      stableS,
      freshS,
      sample: current,
      observedAt: current?.end ?? null
    }
    if (!current || !current.co2) {
      return {
        ...result,
        current: false,
        breach: null,
        sustainedBreach: false,
        unsafeBreach: null,
        mustEvacuate: false,
        comfortable: false,
        awaitHandover: false,
        reason: latest ? 'stale-sample' : 'no-sample',
        lastSampleAt: latest?.end ?? null
      }
    }
    const [low, high] = current.co2
    const tempOk = current.temp && tempRange
      ? current.temp[0] >= tempRange[0] && current.temp[1] <= tempRange[1] : true
    const breach = high > co2Max ? { min: Math.max(low, co2Max + 1), max: high } : null
    const unsafeBreach = high > unsafe ? { min: Math.max(low, unsafe + 1), max: high } : null
    const duration = current.end - current.start
    const comfortable = low < co2Max && tempOk && duration >= stableS
    // 持续越界：当前越界样本本身覆盖到 stableS，而不是只看某个瞬时点。
    const sustainedBreach = Boolean(breach) && duration >= stableS
    return {
      ...result,
      current: true,
      breach,
      sustainedBreach,
      unsafeBreach,
      // 超过 unsafe 不能等交接；未超 unsafe 的不合格可等待，但不得当作舒适。
      mustEvacuate: unsafeBreach !== null,
      comfortable,
      awaitHandover: unsafeBreach === null && !comfortable,
      reason: comfortable ? 'comfortable' : unsafeBreach ? 'unsafe' : breach ? 'breach' : 'unstable',
      duration
    }
  })
}
