# 考场换室与楼控负荷接续

教学楼设备及考场的身份、时间和人数全部为合成数据。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按秒计算，各资料使用同一时间轴。原样保留补报与重送。

entry 的 in/out 是该次变化，blind 是该观测尚无法排除的漏记人数。不能推断已从另房实地接手的人还在旧房，但旧室无人需要有离场及接手共同的依据。交接可以按考场组确认。CO₂ 低于 co2MaxPpm 是适用舒适标准；在不超过 unsafeCo2Ppm 的情况下只容许按现场限制等待交接。backgroundKw 计入上述楼层总量，收到档位与真正应用分别报告。holdingKw 是已经调好且有当前舒适证据的场室维持低档，不能以该档代替预处理。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
