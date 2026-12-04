# 考场换室与楼控负荷接续

教学楼设备及考场的身份、时间和人数全部为合成数据。本地 Node.js 22 服务接入设备来件，
按证据核算房间占用、空调条件与楼控负荷，并支持受理未登记考试、换室准备与按组交接。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按秒计算，各资料使用同一时间轴。原样保留补报与重送。

entry 的 in/out 是该次变化，blind 是该观测尚无法排除的漏记人数。不能推断已从另房实地接手的人还在旧房，但旧室无人需要有离场及接手共同的依据。交接可以按考场组确认。CO₂ 低于 co2MaxPpm 是适用舒适标准；在不超过 unsafeCo2Ppm 的情况下只容许按现场限制等待交接。backgroundKw 计入上述楼层总量，收到档位与真正应用分别报告。holdingKw 是已经调好且有当前舒适证据的场室维持低档，不能以该档代替预处理。

## 判读规则

服务把“课表预期”“门口计数”“实地接手”当三种不同强度的证据：

- 课表只说明预期占用，不能替代清室证据。
- 门口入场盲区只扩大入场可能，离场盲区只扩大离场可能；人数上界不超过课表人数。
- 旧室清室需要离场证据与接手去处共同成立，单有 handover 不能清旧室。
- 已接手到别处的人不再计入旧室；旧室剩余只报区间。
- 空调 received 只表示收到，applied 才改变档位与功率；panel 可能停留在旧档，与 applied 不一致单独报告。
- 舒适要有当前样本、温度范围、覆盖至少 stableS；样本超过 freshS 视为过期。持续越界要样本本身覆盖到 stableS，超过 unsafe 立即不可等待交接。
- 停止预处理只有 applied 才算腾出用电；维持档不算预处理，仍要完整 conditioningS。
- 总用电含 backgroundKw，计数同组短时预订；parallelFull 限制同组同时满档。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

45 个测试覆盖读取、证据合成、空调与舒适、负荷、可用区段、换室确认、持久化与 HTTP 边界。

## 命令行

```sh
node cli.mjs snapshot                         # 全房快照
node cli.mjs room H1 --at 177                 # 房间占用、环境、负荷、下一场
node cli.mjs room H1 --from 100 --to 300 --required 60   # 实际可用区段与连续候选
node cli.mjs exam E1 --at 178                 # 场次现存占用与旧室条件
node cli.mjs accept --count 30 --required 100 --earliest 200 --through 400 --at 187 --any
node cli.mjs accept --count 20 --required 60 --earliest 200 --through 400 --room H2 --at 187
node cli.mjs plan --scene E1 H2 --at 177      # 换室准备与交接顺序
node cli.mjs reconcile --scene E1 --at 187    # 哪批转出、哪批留场
node cli.mjs power --at 187                   # 总功率与分组违规
node cli.mjs --serve --port 8080              # 启动本地 HTTP 服务
```

## HTTP 接口

服务默认只监听 127.0.0.1，时间参数都是场景秒。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 去重、冲突、拒收与最新观测时刻 |
| GET/POST | `/events` | 查看或追加设备来件（原样保留，重送去重） |
| GET | `/snapshot?at=` | 按场次和房间的完整快照 |
| GET | `/rooms/:room?at=` | 单房占用、空调、面板、释放、负荷、下一场 |
| GET | `/rooms/:room/availability?from=&to=&required=` | 实际可用区段与连续候选 |
| GET | `/rooms/:room/outlook?at=` | 降档后还能否兑现下一场 |
| GET | `/rooms/:room/hold?at=` | 候场班能否保留该机房 |
| POST | `/rooms/:room/hvac` | 下达空调档位（记为 received） |
| POST | `/rooms/:room/hvac/applied` | 设备回报真正应用 |
| POST | `/rooms/:room/hvac/panel` | 面板回报，仅记录不入功率 |
| GET | `/exams/:scene?at=` | 场次现存占用、清室证据、计划房间条件 |
| GET | `/exams/:scene/reconcile?at=` | 按房间核对已转出/留场 |
| POST | `/exams/:scene/transfer` | 生成换室计划（目标房间、at） |
| POST | `/accept` | 受理未登记考试，返回 ready / 需准备 / 被拒 |
| POST | `/register` | 登记临时场次，仍不改动 inputs |
| GET/POST | `/bookings` | 邻室短时制冷预订 |
| POST | `/transfers` | 发出换室并生成限时确认单 |
| GET | `/transfers` `/transfers/:id` | 查看换室与确认进度 |
| POST | `/transfers/:id/confirm` | 按考场组确认 transferred-out 或 kept |
| GET | `/power?at=` | 总功率、分组与预订冲突 |

`POST /events` 只把格式合格的新记录并入核算视图；重复来件保留原始日志但只计一次。
`/transfers/:id/confirm` 超过 `confirmBy` 拒绝，声明转出超过实到接手人数记为 `disputed`。

## 目录

- `src/` 领域模块：占用证据、空调与舒适、负荷、场次可用性、换室、状态与 HTTP。
- `test/` 覆盖证据语义、楼控限制、交接确认与 HTTP 边界。
