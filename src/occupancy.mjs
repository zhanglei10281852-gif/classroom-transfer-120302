// 占用证据：
// - 课表只给“预期占用”，不能当作已入场证据。
// - 门口 in/out 是本次变化，blind 是本次观测尚不能排除的漏记人数。
//   入场记录的盲区只扩大入场可能；离场记录的盲区只扩大离场可能。
// - handover 是到场的直接证据；已接手到别处的人不能再算在旧房。
// - 旧室无人要同时有离场证据和接手去处；只有 handover 不能清旧室。
// - 残留只能是区间，不能替教务宣布一个未证实的“0 人”。

function blindRange(value) {
  if (Array.isArray(value) && value.length === 2 &&
      Number.isFinite(value[0]) && Number.isFinite(value[1]) &&
      value[0] >= 0 && value[1] >= value[0]) {
    return [value[0], value[1]]
  }
  return [0, 0]
}

function nonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}

export function roomOfDevice(device) {
  if (typeof device !== 'string') return null
  const index = device.lastIndexOf('-')
  return index > 0 ? device.slice(0, index) : null
}

function emptyTrack(scene, room) {
  return {
    scene,
    room,
    gateIn: 0,
    gateOut: 0,
    admittedMin: 0,
    admittedMax: 0,
    leftMin: 0,
    leftMax: 0,
    gateRecords: [],
    leaves: [],
    handovers: [],
    clears: [],
    hasGate: false,
    firstAdmittedAt: null,
    lastAdmittedAt: null,
    lastEvidenceAt: null
  }
}

function touch(track, at) {
  if (at !== null && (track.lastEvidenceAt === null || at > track.lastEvidenceAt)) {
    track.lastEvidenceAt = at
  }
}

export function collectOccupancy(site, events, at = Infinity) {
  const rooms = new Set(Object.keys(site.rooms ?? {}))
  const tracks = new Map()

  const ensure = (scene, room) => {
    if (!tracks.has(scene)) tracks.set(scene, new Map())
    const perScene = tracks.get(scene)
    if (!perScene.has(room)) perScene.set(room, emptyTrack(scene, room))
    return perScene.get(room)
  }

  for (const { event, start, end } of events) {
    if (end > at) continue
    const payload = event.payload ?? {}
    const scene = typeof payload.scene === 'string' && payload.scene ? payload.scene : null
    const room = roomOfDevice(event.device)
    if (!scene || !room || !rooms.has(room)) continue

    if (event.type === 'entry' || event.type === 'leave') {
      const track = ensure(scene, room)
      track.hasGate = true
      touch(track, start)
      if (event.type === 'entry') {
        const inside = nonNegativeInt(payload.in)
        const outside = nonNegativeInt(payload.out)
        const blind = blindRange(payload.blind)
        const enteredMin = inside
        const enteredMax = inside + blind[1]
        const leftMin = Math.max(0, outside - blind[1])
        const leftMax = outside
        track.gateIn += inside
        track.gateOut += outside
        track.admittedMin += enteredMin - leftMax
        track.admittedMax += enteredMax - leftMin
        track.admittedMin = Math.max(0, track.admittedMin)
        track.admittedMax = Math.max(track.admittedMax, track.admittedMin)
        track.lastAdmittedAt = start
        if (track.firstAdmittedAt === null || start < track.firstAdmittedAt) track.firstAdmittedAt = start
        track.gateRecords.push({ type: 'entry', at: start, in: inside, out: outside, blind })
      } else {
        const count = nonNegativeInt(payload.count)
        const blind = blindRange(payload.blind)
        // 离场记录的盲区可能漏记了离开的人，实际离开不少于 count + blind[0]。
        const leaveMin = count + blind[0]
        const leaveMax = count + blind[1]
        track.leftMin += leaveMin
        track.leftMax += leaveMax
        track.leaves.push({ at: start, count, blind, leaveMin, leaveMax })
        track.gateRecords.push({ type: 'leave', at: start, count, blind })
      }
    } else if (event.type === 'handover') {
      const track = ensure(scene, room)
      const count = nonNegativeInt(payload.count)
      const group = typeof payload.group === 'string' && payload.group ? payload.group : null
      if (count > 0) {
        track.handovers.push({ at: start, count, group })
        track.firstAdmittedAt = track.firstAdmittedAt ?? start
        if (track.lastAdmittedAt === null || start > track.lastAdmittedAt) track.lastAdmittedAt = start
        touch(track, start)
      }
    } else if (event.type === 'clear' || event.type === 'sweep') {
      const track = ensure(scene, room)
      const count = nonNegativeInt(payload.count)
      const blind = blindRange(payload.blind)
      if (count + blind[1] === 0) {
        track.clears.push({ at: start, blind })
        touch(track, start)
      }
    }
  }

  const result = []
  for (const [scene, perScene] of tracks) {
    let handoverElsewhere = 0
    for (const track of perScene.values()) {
      handoverElsewhere += track.handovers.reduce((sum, item) => sum + item.count, 0)
    }
    const exam = site.exams?.[scene]
    const sceneCap = Number.isSafeInteger(exam?.count) && exam.count > 0 ? exam.count : null

    for (const track of perScene.values()) {
      const ownHandover = track.handovers.reduce((sum, item) => sum + item.count, 0)
      const handoverOut = handoverElsewhere - ownHandover
      const lastClear = track.clears.length ? Math.max(...track.clears.map(item => item.at)) : null
      const clearAfterAdmit = lastClear !== null &&
        (track.lastAdmittedAt === null || lastClear >= track.lastAdmittedAt)

      // 门口净入场与接手去处取覆盖更大的一方，避免把同一个人扣两次。
      // 已知场次人数是上界，盲区不能把人数推到课表人数之外。
      const admittedMin = sceneCap === null ? track.admittedMin : Math.min(track.admittedMin, sceneCap)
      const admittedMax = sceneCap === null ? track.admittedMax : Math.min(track.admittedMax, sceneCap)
      const accountedOutMin = Math.max(track.leftMin, handoverOut)
      const accountedOutMax = Math.max(track.leftMax, handoverOut)

      // 本室接手的人一定在；从本室门口入场且未离场、未接手到别处的人可能还在。
      const localMin = Math.max(0, admittedMin - accountedOutMax)
      const localMax = Math.max(0, admittedMax - accountedOutMin)
      const presenceMin = clearAfterAdmit ? 0 : Math.max(ownHandover, localMin)
      const presenceMax = clearAfterAdmit ? 0 : Math.min(
        sceneCap ?? Infinity,
        Math.max(presenceMin, ownHandover + localMax)
      )

      const hasAnyEvidence = track.hasGate || track.handovers.length > 0 || track.clears.length > 0
      const evidence = {
        leave: track.leaves.length > 0,
        handover: handoverOut > 0,
        ownHandover,
        clear: clearAfterAdmit,
        handoverElsewhere: handoverOut
      }

      let status
      if (presenceMin > 0) status = 'occupied'
      else if (clearAfterAdmit) status = 'cleared'
      else if (!hasAnyEvidence) status = 'no-evidence'
      else if (presenceMax > 0) status = 'uncleared'
      else if (evidence.leave && evidence.handover) status = 'cleared'
      else status = 'uncleared'

      result.push({
        scene,
        room: track.room,
        expected: null,
        gate: {
          in: track.gateIn,
          out: track.gateOut,
          admittedMin,
          admittedMax,
          records: track.gateRecords
        },
        handover: {
          count: ownHandover,
          groups: [...new Set(track.handovers.map(item => item.group).filter(Boolean))],
          at: track.handovers.length ? Math.max(...track.handovers.map(item => item.at)) : null,
          records: track.handovers,
          elsewhere: handoverOut
        },
        leave: { count: track.gateOut, records: track.leaves },
        clear: { at: lastClear, records: track.clears },
        presence: { min: presenceMin, max: presenceMax },
        residual: {
          min: Math.max(0, admittedMin - accountedOutMax),
          max: Math.max(0, admittedMax - accountedOutMin)
        },
        clearing: { status, evidence },
        firstAdmittedAt: track.firstAdmittedAt,
        lastAdmittedAt: track.lastAdmittedAt,
        lastEvidenceAt: track.lastEvidenceAt
      })
    }
  }

  for (const item of result) {
    const exam = site.exams?.[item.scene]
    if (exam && exam.room === item.room) {
      item.expected = { count: exam.count, earliest: exam.earliest, through: exam.occupiedThrough }
    }
  }

  return result.sort((a, b) => a.room.localeCompare(b.room) || a.scene.localeCompare(b.scene))
}

// 一房此刻是否被任何场次实际占用，或处于“无证据清室”的不确定状态。
export function roomOccupancySummary(site, events, room, at = Infinity) {  const tracks = collectOccupancy(site, events, at).filter(item => item.room === room)
  const occupants = tracks.filter(item => item.presence.max > 0)
  const uncertain = tracks.filter(item => !occupants.includes(item) &&
    (item.clearing.status === 'uncleared' || item.clearing.status === 'no-evidence'))
  return {
    room,
    tracks,
    occupied: occupants.length > 0,
    occupancyMin: occupants.reduce((sum, item) => sum + item.presence.min, 0),
    occupancyMax: occupants.reduce((sum, item) => sum + item.presence.max, 0),
    occupantScenes: [...new Set(occupants.map(item => item.scene))],
    uncertain,
    clear: occupants.length === 0 && uncertain.length === 0,
    status: occupants.length > 0 ? 'occupied' : uncertain.length > 0 ? 'uncleared' : 'clear'
  }
}
