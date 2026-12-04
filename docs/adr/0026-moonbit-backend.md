# ADR-0026: MoonBit 后端(第三运行时)

- 日期:2026-11-01
- 状态:Accepted(基础层已落地;集成层进行中)
- 关联:ADR-0025(Rust 后端,共享其全部落盘契约)

## 背景

syncx 已有 Node(参考实现)与 Rust(生产形态)两个后端。再增加一个 MoonBit 后端,
验证 MoonBit 在服务端长驻程序(索引、同步协议、HTTP/WS API)上的工程可行性,
并为团队积累 MoonBit 生产经验。参考工程:`mvm`(版本管理器,CLI + 异步 + C FFI)、
`MoonUI`(跨平台 GUI,FFI 后端分层)。

## 决策

### 1. 与 Node/Rust 的关系:全量对齐 + 完整共享数据目录

功能范围一次性对齐 Rust 后端(索引/扫描/执行/对端协议/git 集成/备份/API/自更新)。
数据目录 `~/.syncx` 完全共享:

- **config.json**:实现同一 `formatVersion` 闸门(当前 = 1),超上限拒启,未知字段
  原样保留,落盘盖 `formatVersion` + `generatedBy` 戳。
- **syncx.pid**:单实例互斥,`backend` 字段取值扩为 `node | rust | moonbit`。
- **index-\*.db**:三端共用同一 SQLite schema。MoonBit 侧用 C FFI 绑定 sqlite3
  (vendored amalgamation),不做私有格式。

### 2. 代码组织

```
syncx/
├── src/                  Node 后端(参考实现)
├── rust/                 Rust 后端
├── moonbit/              MoonBit 后端(本 ADR)
│   ├── moon.mod          模块 wangmingfa/syncx,preferred_target = native
│   ├── core/             索引/版本向量/CDC/忽略规则/冲突判定/传输规划(无 I/O)
│   ├── sqlite/           sqlite3 C FFI 绑定(vendored sqlite3.c)
│   ├── net/              peer 服务端/客户端、握手、wire、mDNS
│   ├── daemon/           会话状态机、扫描、执行、调度、git、备份
│   ├── api/              mocket 路由 + WS 推送 + 内嵌前端
│   └── cli/              子命令、自更新、单二进制入口
└── .github/workflows/
    ├── publish.yml       npm 发布(现有)
    ├── rust-release.yml  Rust 多平台发布(现有)
    └── moonbit-release.yml  新增:MoonBit 多平台发布
```

技术选型:

| 能力 | 选型 | 备注 |
|---|---|---|
| HTTP/WS 服务端 | `oboard/mocket` | mongoose C 内核,native 目标 |
| 异步/子进程/文件 | `moonbitlang/async` | 与 mvm 同款 |
| JSON | `moonbitlang/core/json` | 未知字段保留自行处理 |
| SQLite | 自写 C FFI + vendored amalgamation | 三端共享 index-*.db |
| mDNS | C FFI 绑定单头库 `mdns.h` | `_syncx._tcp` 记录格式与 Node/Rust 对齐 |
| 错误处理 | `Result` + `?` | 参照 Rust 侧风格 |

### 3. 交叉编译边界:只打原生 runner

MoonBit native 无交叉编译工具链,发布矩阵用原生 runner(与 mvm 同策略):

| 目标 | runner |
|---|---|
| x86_64-unknown-linux-gnu | ubuntu-latest |
| aarch64-unknown-linux-gnu | ubuntu-24.04-arm |
| x86_64-apple-darwin | macos-13 |
| aarch64-apple-darwin | macos-15 |
| x86_64-pc-windows-msvc | windows-latest |
| aarch64-pc-windows-msvc | windows-11-arm |

资产命名与 Rust 完全一致:`syncx-v{version}-{target-triple}.tar.gz`(Windows `.zip`),
二进制名 `syncx-mb`,同 Release 附两空格格式的 `checksums.txt`。自更新因此可以与
Rust 共用同一套「查 Release → 匹配资产 → SHA-256 → 换入 → 健康标记回滚」逻辑。

### 4. 版本号单一来源

沿用 `package.json` 的 `version`:CI 在构建前 sed 注入(mvm 同款),npm、Rust、
MoonBit 三个 Release 资产永远同版本号,tag(`v*`)一次触发三条 workflow。
`moonbit/core/version.mbt` 的 `VERSION` 是用户可见版本(hello 自述、自更新对比),
本地开发必须与 `package.json` 一致;`moonbit/moon.mod` 的 `version` 只是模块元数据
(依赖解算),但同样跟着走 —— 两个 0.x 数字并存时没人愿意去查哪个才算数。
两处由 `npm run sync:versions`(`scripts/sync-moonbit-version.mjs`)一起改写,
`npm run check:versions`(`scripts/check-moonbit-version.mjs`)校验,已接入 `ci.yml`;
三个发布 workflow 都在 `npm version` 之后跑这同一对命令,不再各写一段 sed / node -e。

### 5. `/api/status` 与前端

`runtime` 字段扩为 `node | rust | moonbit`,`updateSource` 为 `github`。前端
`StatusData.runtime` 类型同步扩枚举;三形态共用同一套 UI,不做分支界面。

## 实现清单(分阶段提交)

1. ADR + `moonbit/` 骨架(五包 + 入口,`moon build --release` 通过)
2. `sqlite` 包:C FFI 绑定(open/prepare/step/bind/column)+ 行为测试
3. `core` 包:formatVersion 闸门、config.json 读写(未知字段保留)、索引模型
4. `net` 包:wire 协议对齐 `src/net/wire.ts`、握手、peer 服务端/客户端、mDNS
5. `daemon` 包:扫描、执行、调度、版本向量合并、git 集成、备份
6. `api` 包:mocket 路由、WS 状态推送、内嵌 `dist/web`
7. `cli` 包:子命令、GitHub Releases 自更新(看门狗 + 健康标记回滚)
8. `moonbit-release.yml` + 前端 `runtime` 枚举扩展
9. 与 Rust/Node 的对拍测试(golden fixtures)

## 后果

- 三套后端维护成本上升;用共享落盘契约(formatVersion 闸门)兜底先后运行安全。
- MoonBit 服务端生态(SQLite/mDNS)依赖自写 C 绑定,是本 ADR 最大技术风险;
  sqlite 绑定优先落地并先行对拍,风险前置暴露。
- 不做 MoonBit 交叉编译,arm 目标靠原生 arm runner,workflow 与 mvm 一致。

## 落地进度(2026-11-02)

已提交(全仓 `moon check --deny-warn` 零警告,202 项测试全绿):

| 层 | 内容 |
|---|---|
| sqlite | C FFI 绑定 + vendored amalgamation |
| core | formatVersion 闸门、config 逐字段清洗、schedule、版本向量、传输规划、忽略规则、CDC 分块、冲突命名、file_kind;fixtures 读盘对拍(与 Rust 共享同一批 golden) |
| net | wire 协议、设备身份 + 握手(mooncry 加密,官方向量对拍)、帧信封(AES-256-GCM 文本/二进制,与 Node 逐字节对拍)、数据面二进制翻译(索引/块响应,对端宣告 `binary1` 才用)、mDNS 发现、peer WS 传输层(两阶段握手、64MB 闸门) |
| daemon | 索引存储、扫描/执行引擎、索引指纹、git 集成、actor 会话循环、断点续传(PartialStore)、块重试/发送窗口/限速 |
| api | /health、/api/status、auth 会话票据(scrypt + HMAC)、folders/pause/devices/shutdown、同步记录(/api/history、/api/folders/history)、同步周报(/api/report/weekly)、dist/web 静态服务、/api/events WS 状态推送(差异驱动 + 30s ping) |
| cli | 主入口组装(参数面/ConfigStore/启动编排/update-swap 分发,冒烟通过)、GitHub Releases 自更新(资产名 syncx-mbt-v*,看门狗换入/回滚)、2026-12-04 补 `.gitignore`/`.syncxignore` 现读(扫描与 fs watch 同源、每轮重读走 `Cmd::ReloadIgnore`)与 mDNS 发现后按允许列表自动建连(复用配置拨号循环) |
| 发布 | moonbit-release.yml(6 原生 runner,资产名带 mbt 标识)+ 前端 runtime 枚举 + pack:local --backend |

**尚未落地(2026-11-26 逐条复核)**:

- ~~**帧加密信封**~~ **2026-11-27 已落地**:`net/envelope.mbt` 实现了与 `src/net/wire.ts` 同形的 AES-256-GCM 文本信封(`{"type":"enc",iv,tag,data}`,标准 base64),`PeerServer::send_message` / `PeerClient::send_message` 出站加密、`handle_text` / `recv_message` / `run` 入站解密;解密失败按 Node 口径**丢弃该帧、不断链**(`on_error` 记一行)。密钥来自握手产物(`session_key`,32 字节),`Plain` 回环模式无密钥时继续明文。跨语言契约由固定 key/iv 的 fixture 钉住:MoonBit 既解开 Node 的密文,又能用同一组 key/iv 重新封出**逐字节相同**的字节(`moonbit/net/envelope_fixture.mbt` + `moonbit/scripts/gen-envelope-fixture.mjs`)。
- ~~**二进制信封(数据面接线)**~~ **2026-11-27 已落地**:`net/envelope.mbt` 的 `encode_binary_frame` / `decode_binary_frame` 按 `iv(12)|tag(16)|[版本][kind][头长 u32 BE][头 JSON][body]` 实现;新增 `net/dataframe.mbt` 做**翻译**:发送侧遇到 `binary1` 对端就把索引/块响应编成二进制帧(裸 body,免两次 base64,线体积从 ≈1.78 倍降到 ≈1.0 倍),接收侧把二进制帧翻译回与文本路径**等价**的 `WireMessage`,所以 daemon/actor 层不必区分两种信封。`peer_caps()` 已把 `binary1` **加回** —— 能力与实现对齐后才宣告。跨语言契约同样逐字节对拍(Node 的 `encodeIndex` + `encodeBinaryFrameWithIv` 生成索引帧与块响应帧)。2026-12-04 已消掉最后一处冗余:索引 payload 与 `WireBlockResponse.data` 在 `WireMessage` 里都是裸 `Bytes`,base64 只在文本信封的 JSON 编码边界出现一次,二进制帧的 body 直接透传;线上 JSON 与帧格式对 Node/Rust 保持不变。
- ~~**直发(ADR-0028)**~~ **2026-11-27 已落地,三后端功能对齐**(除 zip 打包与另存 saveTo 按能力声明回 503):`moonbit/direct/` 状态机(分片账本/累积 ack/断点续传/离线排队/收件箱,persist 三件套键序与 Node 逐字对齐)、`moonbit/api/direct.mbt` 的 8 条 `/api/direct` 路由(查询串手动解析,防 mocket 折叠重复 `deviceIds`)、cliapp 装配(`DirectChannels` 现取通道表 + 入站**串行泵**,处理顺序与 Node 单线程一致;`direct1` 随之宣告)。线上格式由 Node 生成的 fixture 三方钉住:六类控制消息解码 → 重编码**逐字节还原**(`moonbit/scripts/gen-direct-fixture.mjs` 吃 Rust 侧同一份 `direct-wire.json`)。`/api/status` 现在带 `direct` 字段,前端发送/收件箱入口对 MoonBit 后端开放。
- ~~**同步记录(/api/history)**~~ **2026-12-03 已落地**:`daemon/history.mbt` 与 Node/Rust **共用同一份** `<configDir>/history/*.jsonl`(文件名转义、键名、缺省字段省略逐字对齐,换后端历史不丢);写侧按命令攒批(每次 dispatch 结束落盘一次)、按文件大小轮转,读侧跳过坏行并按保留上限截断;路由补齐 `GET /api/folders/history`、`GET /api/history`(补 `folderPath`)与 `POST /api/folders/history/clear`,参数校验与统计口径(total/matched/oldestTs/maxRetention)照 Node。记录点:扫描的本地 add/update/delete(索引库为空的首扫不算,对齐 `baselinePending`)、对端落地(带设备 id 与耗时)、对端删除与冲突。
- ~~**同步周报 `/api/report/weekly`**~~ **2026-12-03 已落地**:`daemon/report.mbt` 做纯聚合(输入是「目录 → 保留事件」,输出是周报 JSON)+ 采集入口,`api/report.mbt` 只做路由。口径逐条对齐 Node/Rust:`days` 恒 7 格、目录 0 条也在列、`drift` 不进趋势、`truncated` 看目录最早记录是否贴到窗口首日(这条容易按直觉改成「只看窗口内」,三端一致才是对的)。切日按**本地时区**(`@time.local_zone()` 解析失败退 UTC),所以时区依赖留在 daemon 层 —— api 包仍不带时区依赖(与 `api/calendar.mbt` 的 `current_year_utc` 同一取舍)。切日边界由单测用 `@time.fixed_zone("+08:00", 28800)` 与 UTC 对照钉住,不依赖跑测试的机器时区。
- ~~**服务端渲染的 `/history` 页**~~ **2026-12-03 已落地**:`api/history_page.mbt` 按 Node/Rust 同款口径拼 HTML(各目录取最近 200 条归并、时间倒序、同毫秒按路径稳定排序、动作中文化、冲突行 `class="conflict"`、空历史回一句提示)。时间文案走 `daemon/timefmt.mbt` 的 `format_local_time`(时区依赖仍在 daemon 层,api 包不带 `@time`)。认证不在这条路由里:装配层把 `/api` 那张门按前缀 `/history` 再挂一次(对齐 Rust「整张路由表统一过门」的次序),所以页面里带路径与设备 id 也不会比 API 宽松。转义必须用 `String::replace_all` —— core 的 `replace` 只换第一处,路径里两个 `<` 只会转义一个;这条是被单测抓出来的。
- ~~**认领台账**~~ **2026-12-03 已落地**:`daemon/ledger.mbt` 把「同一路径的同一版本只归一条会话落地」做成**目录级**共享表(`Folder.claims`),规划 `receive`/`conflict` 前先按「路径 + 版本指纹」认领,指纹 = 尺寸 + 定长块哈希 + CDC 块哈希的摘要(与 Node `versionKey` / Rust `version_key` 同构)。三条口径:只对同版本去重;同会话重认领放行(续传/重复增量不被自己挡);落地 / 中止 / 放弃 / 删除分支 / **会话拆除**全部交还(`release_claims` 在 `PeerClose` 与「同设备重连顶掉旧会话」两处都调)。`in_flight_receives`(镜像提交 drain 闸的判据)随之改成「台账里仍新鲜的认领数」:60 秒不续期的认领不再挡结算(对齐 Node `CLAIM_IDLE_MAX_MS`),认领本身仍保留到 5 分钟保鲜期;块响应到达时续期,慢链路不会被误判成停滞。测试见 `daemon/ledger_test.mbt`(同版本只规划一份 / 拆除后可立刻接手 / 不同版本照常规划)。
- ~~**中转(ADR-0014 relay)**~~ **2026-12-03 已落地**:`daemon/relay.mbt` 的 `relay_landed(folder, session)` 把该会话攒下的条目以 `delta + relayed=true` 转给同目录的**其它**会话,排除来源端(不原路弹回);是否允许转发由落地那一刻的 `PendingReceive.relay` 定(`!full && !receive_only` —— 全量交换本来就带全量版本、接收模式的契约就是不外推索引帧),应用对端墓碑也转(否则 hub 应用了删除,兄弟端在增量通道上永远学不到,要等重连做 full 才补删)。攒批而不是落地即发:一条命令收尾时 `flush_relay` 发一帧,与历史攒批同一节拍。**与 Node 的刻意差异**:Node 在 `openPending` 时就把索引转出去,靠它 23 次的块重试额度覆盖「对端还没落地」那段空窗;MoonBit 的块重试只有 3 次 / 15 秒,提前转会令兄弟端在空窗里耗尽重试、整条接收被放弃,所以这里等**真正落地**后再转 —— 链路是串行的(代价),但每条转发都立刻供得出内容。接收侧的 `relayed` 语义(并发版本 = 兄弟陈旧副本 → 直接覆盖、不刷 `.sync-conflict`)在 `resolve_conflict` 里本来就有,无需改动。测试:`daemon/relay_test.mbt` 四例(增量落地后转给 A 且不弹回 C / 全量轮次不转 / 接收模式不转 / 对端墓碑也转)。
- ~~**磁盘空间守卫**~~ **2026-12-03 已落地**:`daemon/diskguard.mbt` 的 `free_bytes_at`(statvfs,`disk.c` 里各留一份二十行 stub —— daemon 包的测试只链接本包的 native stub,与 `direct/disk.c` 不共享符号)+ `disk_allows`(可用空间须覆盖「本轮净需 + 256MB 水位」)+ `estimate_inbound_bytes`(Σ max(0, 目标尺寸 - 被覆盖的本地尺寸 - 盘上已收),已收字节只读 manifest 位图、不验块,口径必须与 `open_receive` 同一个 `plan_cdc`)。在 `execute_plan` 规划后判一次,不足就挂上 `session.disk_blocked_round` 并整轮跳过 `receive`/`conflict`(删除与外推照常);空间恢复由扫描心跳复检(`do_scan` 尾部,对齐 Node `if (folder.diskBlocked) checkFolderDiskSpace(folder, 0)`)触发 `retry_disk_blocked` 原样重放,重放仍不足会重新挂起。量不到盘(Windows / 路径暂不可读)= 放行。**2026-12-03 收口**:目录卡错误横幅已接(`api/server.mbt` 的 `folder_error_json`,输出 `folderErrors` 的 `disk-space` 条目,字段与文案跟 Node 逐字一致;`/api/status` 目录项同时带 `diskBlocked: true`)。仍留的缺口只有按需同步占位 —— 没接线,故无 Node 那条「按需 receive 不占盘」的排除项。测试:`daemon/diskguard_wbtest.mbt`(判定表 / 已收字节扣减 / 净需预估含墓碑与冲突)+ `daemon/diskguard_test.mbt`(对端宣告 1 PiB → 整轮拦下且不发块请求 → 改小后恢复)。
- ~~**drift 哨兵(ADR-0022 的抽样审计)**~~ **2026-12-03 已落地**:`daemon/drift.mbt` 只放纯判定(等距抽样、`size` / 定长块 / CDC 三套口径的声明对比、按 (路径, 轮次) 散列定槽位、偏移算术、判哈希、指纹去重),actor 侧两道检查**分开挂**:`execute_plan` 末尾的**对端轮**(宣告 vs 宣告,零 IO;本会话 `pending` / `serving` 非空就跳过 —— 在途期间两边宣告各自都在动,此刻比出来的不等是时序假象)与 `do_scan` 末尾的**本地巡检**(宣告 vs 磁盘,每槽一次定位读 + 一次 sha256;验盘前先用 `Entry::is_unchanged` 挡掉「索引自己都过期」的条目,否则拿旧宣告验新字节只会得到假 drift)。节流状态挂在目录上(A / B 各一份,默认 8 条 / 30 分钟,`SYNCX_DRIFT_SAMPLE_N` / `SYNCX_DRIFT_INTERVAL_MS` 可覆盖,取 0 整道关掉)。检出按 `kind|path|slot|detail` 与**上一轮**比对去重后落同步历史(`action="drift"`,`unreadable` 不入库 —— 它不是漂移);计数行每轮照打,否则「内容一致」与「哨兵没跑」在日志里同形。**与 Node 的差异**:采样槽位用 sha256 前 32 位取模,与 Node `pickSlot` 同构但不要求同值(轮次本就各走各的);`disk` 明细文案逐字对齐,便于三端同一条 grep。测试:`daemon/drift_wbtest.mbt` 六例(判定表 / 抽样轮转 / 槽位散列 / 偏移算术 / 候选过滤 / 判哈希与去重)+ `daemon/drift_test.mbt` 两例(版本相等的声明漂移、盘上字节与索引不符,各记一条 `drift` 历史且不动本地文件)。
- ~~**`syncx.pid` 单实例互斥、信号优雅退出**~~ **2026-12-03 已落地**:`cliapp/pid.mbt` 复用与 Node/Rust 同一份 `<configDir>/syncx.pid`(字段 `pid` / `controlPort` / `backend` / `version` 逐字一致),判定口径照 ADR-0025 §1(缺失/损坏/进程已退 = 陈旧锁)。与另两端**有意不同的一点**:MoonBit 在打开索引库**之前**做抢占式预检,Node/Rust 仍只在控制端口 bind 失败时报出占用者 —— 因为 MoonBit 的 `@api.serve` 在 bind 失败时只打印一行就返回,不预检就会「静默退出码 0」,既没互斥也没报错。信号走 `moonbitlang/async` 的**全局取消信号**(默认含 SIGINT/SIGTERM/SIGHUP):`@async.handle_cancellation` 接住取消,`protect_from_cancel` 里做收尾(投 `Cmd::Shutdown` 让 actor 结算最后一轮 → 等 200ms → 撤 pid 文件),再显式 `_exit(0)`;`POST /api/shutdown` 由常驻任务组跑同一段收尾(原来直接 `c_exit(0)`,历史攒批与 pid 文件都会丢)。顺带补了同步的主机端口预检(`cliapp/port_probe.c`,用 `connect` 而非 `bind`):moonbitlang/async 0.22.5 在 bind 失败时会丢掉 worker 任务的唤醒,进程静默挂住 —— 预检把它变成一条可读错误 + 退出码 1。

**2026-11-26 复核:原先列在「尚未落地」但已经做掉的** —— 留档以免后人按旧清单重复排查:

- 初始交换的 2s 兜底全量定时器(`INITIAL_INDEX_FALLBACK_MS` / `poll_initial_fallback`)
- CDC 块的请求与供应(`plan_cdc` + 供应侧按 clens 前缀和供块)
- BlockSent 回账移到帧写出之后(`do_block_sent` + `pump_deferred`,对齐 Rust 口径)
- `gitignore` / `.syncxignore` 规则载入、`--log-file` 落盘
- folderIdentity 收养、gitSync 接入 actor、孤儿索引回收
