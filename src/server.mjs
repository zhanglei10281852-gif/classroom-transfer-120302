// 本地 HTTP 服务：设备来件接入、考场状态查询、换室计划与交接核对。
// 只依赖 Node 标准库；收件与查询都在进程内，可选快照文件持久化。
import { createServer } from 'node:http'
import { URL } from 'node:url'
import { loadService, createService } from './service.mjs'
import { loadSnapshot, recordAction, remember, setSnapshotFile } from './state.mjs'

const maxBody = 1024 * 1024

function json(response, status, body) {
  const text = JSON.stringify(body, null, 2)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store'
  })
  response.end(text)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBody) throw Object.assign(new Error('请求体过大'), { status: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('应为 JSON 对象')
    return value
  } catch (error) {
    throw Object.assign(new Error('请求体不是 JSON 对象：' + error.message), { status: 400 })
  }
}

function numberParam(url, name, fallback) {
  if (!url.searchParams.has(name)) return fallback
  const value = Number(url.searchParams.get(name))
  if (!Number.isFinite(value)) throw Object.assign(new Error(name + ' 必须是有限数值'), { status: 400 })
  return value
}

export async function startServer(options = {}) {
  let service
  let loaded = null
  if (options.snapshot) {
    try {
      loaded = await loadSnapshot(options.snapshot)
    } catch (error) {
      // 首次启动时快照还不存在：从现场资料建立，再写回同一个文件。
      if (error?.code !== 'ENOENT') throw error
    }
  }
  if (loaded) {
    service = createService(loaded.site, loaded.events)
    for (const booking of loaded.bookings ?? []) service.bookReservation(booking)
    for (const exam of Object.values(loaded.registered ?? {})) {
      service.registerExam({ ...exam, id: exam.id ?? 'adhoc', allowAnyRoom: exam.room ? false : true })
    }
  } else {
    service = await loadService(options.directory)
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1')
      const method = request.method ?? 'GET'
      const path = url.pathname.replace(/\/+$/u, '') || '/'

      if (path === '/health' && method === 'GET') {
        return json(response, 200, {
          ok: true,
          events: service.events.length,
          duplicates: service.duplicates.length,
          conflicts: service.conflicts.length,
          rejected: service.rejected.length,
          bookings: service.bookings.length,
          registered: Object.keys(service.registered).length,
          latestObservationAt: service.latestObservationAt()
        })
      }

      if (path === '/events' && method === 'POST') {
        const body = await readBody(request)
        const incoming = Array.isArray(body.events) ? body.events : [body]
        const result = service.ingest(incoming)
        await recordAction({ kind: 'events', payload: { count: incoming.length } })
        return json(response, 202, { accepted: result })
      }

      if (path === '/events' && method === 'GET') {
        return json(response, 200, {
          raw: service.rawEvents,
          duplicates: service.duplicates,
          conflicts: service.conflicts,
          rejected: service.rejected,
          occupancy: service.occupancy(numberParam(url, 'at', Infinity))
        })
      }

      if (path === '/snapshot' && method === 'GET') {
        return json(response, 200, service.snapshot(numberParam(url, 'at', Infinity)))
      }

      if (path === '/bookings' && method === 'POST') {
        const body = await readBody(request)
        const result = service.bookReservation(body)
        if (result.ok) await recordAction({ kind: 'booking', at: body.from ?? null, payload: result.booking })
        return json(response, result.ok ? 201 : 409, result)
      }

      if (path === '/bookings' && method === 'GET') {
        return json(response, 200, service.bookings)
      }

      if (path === '/commands' && method === 'GET') {
        return json(response, 200, service.commands)
      }

      const hvacCommand = path.match(/^\/rooms\/([^/]+)\/hvac$/u)
      if (hvacCommand && method === 'POST') {
        const room = decodeURIComponent(hvacCommand[1])
        if (!service.site.rooms?.[room]) return json(response, 404, { error: '未知房间 ' + room })
        const body = await readBody(request)
        const at = Number.isFinite(body.at) ? body.at : service.latestObservationAt()
        const result = await service.setHvac(room, body, at)
        return json(response, result.ok ? 202 : 409, result)
      }

      const hvacApplied = path.match(/^\/rooms\/([^/]+)\/hvac\/applied$/u)
      if (hvacApplied && method === 'POST') {
        const room = decodeURIComponent(hvacApplied[1])
        if (!service.site.rooms?.[room]) return json(response, 404, { error: '未知房间 ' + room })
        const result = service.applyHvac(room, await readBody(request))
        return json(response, result.ok ? 200 : 400, result)
      }

      const hvacPanel = path.match(/^\/rooms\/([^/]+)\/hvac\/panel$/u)
      if (hvacPanel && method === 'POST') {
        const room = decodeURIComponent(hvacPanel[1])
        if (!service.site.rooms?.[room]) return json(response, 404, { error: '未知房间 ' + room })
        const result = service.reportPanel(room, await readBody(request))
        return json(response, result.ok ? 200 : 400, result)
      }

      if (path === '/register' && method === 'POST') {
        const body = await readBody(request)
        const result = service.registerExam(body)
        if (result.ok) await recordAction({ kind: 'register', payload: result.exam })
        return json(response, result.ok ? 201 : 400, result)
      }

      const roomMatch = path.match(/^\/rooms\/([^/]+)$/u)
      if (roomMatch && method === 'GET') {
        const room = decodeURIComponent(roomMatch[1])
        const status = service.room(room, numberParam(url, 'at', Infinity))
        if (!status) return json(response, 404, { error: '未知房间 ' + room })
        return json(response, 200, status)
      }

      const roomSegments = path.match(/^\/rooms\/([^/]+)\/availability$/u)
      if (roomSegments && method === 'GET') {
        const room = decodeURIComponent(roomSegments[1])
        if (!service.site.rooms?.[room]) return json(response, 404, { error: '未知房间 ' + room })
        const from = numberParam(url, 'from', 0)
        const to = numberParam(url, 'to', service.latestObservationAt())
        const required = numberParam(url, 'required', null)
        const segments = service.availability(room, from, to)
        const body = { room, from, to, segments }
        if (required !== null) body.continuous = service.continuous(room, from, to, required)
        return json(response, 200, body)
      }

      const roomOutlook = path.match(/^\/rooms\/([^/]+)\/outlook$/u)
      if (roomOutlook && method === 'GET') {
        const room = decodeURIComponent(roomOutlook[1])
        const outlook = service.outlook(room, numberParam(url, 'at', Infinity))
        if (!outlook) return json(response, 404, { error: '未知房间 ' + room })
        return json(response, 200, outlook)
      }

      const examMatch = path.match(/^\/exams\/([^/]+)$/u)
      if (examMatch && method === 'GET') {
        const scene = decodeURIComponent(examMatch[1])
        const status = service.exam(scene, numberParam(url, 'at', Infinity))
        if (!status) return json(response, 404, { error: '未知场次 ' + scene })
        return json(response, 200, status)
      }

      const reconcileMatch = path.match(/^\/exams\/([^/]+)\/reconcile$/u)
      if (reconcileMatch && method === 'GET') {
        const scene = decodeURIComponent(reconcileMatch[1])
        if (!service.site.exams?.[scene] && !service.registered[scene]) {
          return json(response, 404, { error: '未知场次 ' + scene })
        }
        return json(response, 200, service.reconcile(scene, numberParam(url, 'at', Infinity)))
      }

      const transferMatch = path.match(/^\/exams\/([^/]+)\/transfer$/u)
      if (transferMatch && method === 'POST') {
        const scene = decodeURIComponent(transferMatch[1])
        const exam = service.site.exams?.[scene] ?? service.registered[scene]
        if (!exam) return json(response, 404, { error: '未知场次 ' + scene })
        const body = await readBody(request)
        const to = body.to ?? body.room
        if (!service.site.rooms?.[to]) return json(response, 400, { error: '目标房间未知' })
        const at = Number.isFinite(body.at) ? body.at : service.latestObservationAt()
        return json(response, 200, service.plan({ ...exam, id: scene }, to, at, {
          fromRoom: body.from ?? exam.room,
          submittedAt: body.submittedAt ?? at,
          count: body.count ?? exam.count
        }))
      }

      const holdMatch = path.match(/^\/rooms\/([^/]+)\/hold$/u)
      if (holdMatch && method === 'GET') {
        const room = decodeURIComponent(holdMatch[1])
        if (!service.site.rooms?.[room]) return json(response, 404, { error: '未知房间 ' + room })
        return json(response, 200, service.reserve(room, numberParam(url, 'at', Infinity)))
      }

      if (path === '/transfers' && method === 'POST') {
        const body = await readBody(request)
        const at = Number.isFinite(body.at) ? body.at : service.latestObservationAt()
        const result = service.createTransfer(body.scene, body.to ?? body.room, at, {
          id: body.id,
          maxConfirmS: body.maxConfirmS
        })
        return json(response, result.ok ? 201 : 400, result)
      }

      if (path === '/transfers' && method === 'GET') {
        return json(response, 200, service.listTransfers(numberParam(url, 'at', Infinity)))
      }

      const transferById = path.match(/^\/transfers\/([^/]+)$/u)
      if (transferById && method === 'GET') {
        const transfer = service.getTransfer(decodeURIComponent(transferById[1]), numberParam(url, 'at', Infinity))
        if (!transfer) return json(response, 404, { error: '未知换室指令' })
        return json(response, 200, transfer)
      }

      const confirmById = path.match(/^\/transfers\/([^/]+)\/confirm$/u)
      if (confirmById && method === 'POST') {
        const body = await readBody(request)
        const at = Number.isFinite(body.at) ? body.at : service.latestObservationAt()
        const result = service.confirmTransfer(decodeURIComponent(confirmById[1]), body, at)
        return json(response, result.ok ? 200 : 409, result)
      }

      if (path === '/accept' && method === 'POST') {
        const body = await readBody(request)
        const at = Number.isFinite(body.at) ? body.at : service.latestObservationAt()
        const result = service.acceptExam(body, at)
        return json(response, result.ok ? 200 : 400, result)
      }

      if (path === '/power' && method === 'GET') {
        return json(response, 200, service.power(numberParam(url, 'at', Infinity)))
      }

      return json(response, 404, { error: '未知路径 ' + path })
    } catch (error) {
      json(response, error?.status ?? 400, { error: error.message })
    }
  })

  const host = options.host ?? '127.0.0.1'
  await new Promise(resolve => server.listen(options.port ?? 0, host, resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : options.port
  // 可选：把运行时登记和来件写回快照文件，便于重启接续。
  if (options.snapshot) {
    remember(service)
    await setSnapshotFile(options.snapshot)
  }
  return { server, service, port, url: 'http://' + host + ':' + port }
}
