#!/usr/bin/env node
// 命令行：查看快照/房间/场次，受理未登记考试，生成换室计划，或启动本地服务。
// 时间参数一律用场景秒。未给 at 时取最新观测时刻。
import { parseArgs } from 'node:util'
import { loadService } from './src/service.mjs'
import { startServer } from './src/server.mjs'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    directory: { type: 'string', short: 'd' },
    at: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    required: { type: 'string' },
    count: { type: 'string' },
    earliest: { type: 'string' },
    through: { type: 'string' },
    distance: { type: 'string' },
    scene: { type: 'string' },
    room: { type: 'string' },
    any: { type: 'boolean' },
    serve: { type: 'boolean' },
    port: { type: 'string' },
    json: { type: 'boolean' }
  }
})

const command = positionals[0]
const target = positionals[1]

function numeric(value, name) {
  if (value === undefined) return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw new Error(name + ' 必须是数值')
  return parsed
}

function atOf() {
  return numeric(values.at, 'at')
}

function print(value) {
  console.log(JSON.stringify(value, null, 2))
}

try {
  if (values.serve) {
    const started = await startServer({
      directory: values.directory,
      port: values.port ? Number(values.port) : 0
    })
    console.log(JSON.stringify({ listening: started.url }))
  } else {
    const service = await loadService(values.directory)
    switch (command) {
      case 'snapshot':
        print(service.snapshot(atOf() ?? Infinity))
        break
      case 'room': {
        if (!target) throw new Error('需要房间，例如 room H1')
        const at = atOf()
        if (values.required || values.from || values.to) {
          const from = numeric(values.from, 'from') ?? 0
          const to = numeric(values.to, 'to') ?? service.latestObservationAt()
          print({
            room: target,
            from,
            to,
            segments: service.availability(target, from, to),
            continuous: values.required
              ? service.continuous(target, from, to, numeric(values.required, 'required'))
              : null
          })
        } else print(service.room(target, at ?? Infinity))
        break
      }
      case 'exam': {
        if (!target) throw new Error('需要场次，例如 exam E1')
        print(service.exam(target, atOf() ?? Infinity))
        break
      }
      case 'accept': {
        const result = service.acceptExam({
          count: numeric(values.count, 'count'),
          requiredContinuousS: numeric(values.required, 'required'),
          maxExchangeS: numeric(values.distance, 'distance'),
          earliest: numeric(values.earliest, 'earliest'),
          occupiedThrough: numeric(values.through, 'through'),
          room: values.room ?? null,
          allowAnyRoom: values.any === true,
          from: values.from,
          submittedAt: atOf()
        }, atOf() ?? service.latestObservationAt())
        print(result)
        if (!result.ok) process.exitCode = 1
        break
      }
      case 'plan': {
        if (!values.scene || !target) throw new Error('需要 --scene 与目标房间')
        const exam = service.site.exams?.[values.scene]
        if (!exam) throw new Error('未知场次 ' + values.scene)
        print(service.plan({ ...exam, id: values.scene }, target, atOf() ?? service.latestObservationAt()))
        break
      }
      case 'reconcile': {
        if (!values.scene) throw new Error('需要 --scene')
        print(service.reconcile(values.scene, atOf() ?? Infinity))
        break
      }
      case 'power':
        print(service.power(atOf() ?? Infinity))
        break
      default:
        console.error('用法：node cli.mjs <snapshot|room|exam|accept|plan|reconcile|power> [目标] [选项]')
        process.exitCode = 1
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
