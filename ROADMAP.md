# ROADMAP

功能规划与候选清单。已完成的能力(块级增量同步、版本留档、冲突收件箱、中转、双栏对比、
全局设置——限速/同步时段/保留策略等)见 README「特性」,此处只列待做。

优先级参考:近期 = 小改动大感知;中期 = 有辨识度的差异化功能;远期 = 慢功夫的底层增强。

## 近期(小而准)

- [x] **浏览器桌面通知 + favicon 角标**:收到配对/目录邀请、出现冲突、同步出错时发系统通知,
      favicon 叠数字角标。已有标签页标题联动的基础。
- [x] **配对二维码 / 一次性配对码**:设备 ID 做成二维码或 `syncx://` 一次性配对链接,
      手机扫码即配对,替代手输长 ID。
- [x] **冲突自动策略**:按目录配置冲突自动处理(保留双方 / 新者胜 / 本机优先),
      冲突收件箱只兜底人工处理不了的。
- [x] **磁盘空间守卫**:大批量接收前预估体积,空间不足提前警告或暂停,
      而不是写到一半失败。
- [x] **传输优先级**:右键某文件「优先同步」,插队到队列最前。
- [x] **发现新设备提示**:局域网内发现未配对设备时顶栏冒泡「一键添加」。
- [x] **双落地静默分叉修复**:数据面正确性缺陷,2026-09
      混版本实测揪出,与 CDC 无关(bb97651 同样复现)。机理:设备对之间至多两条
      连接(每方向一条,设计内),每条会话各自挂独立 SyncPeer;发送端广播增量对同
      目录全部 transport 无差别扇出(broadcast.ts),同一份 delta 在两条连接各到一
      次,两条接收管线并发比对**同一份旧** localIndex、各自判定需收、各自落地。第二
      次通常覆盖第一次的同内容,平时无感;但若两次落地之间本地恰好有真实编辑,第二
      次 rename 会把编辑打回远端旧内容(被覆盖的编辑由 snapshotVersion 存档进版本
      目录,实测取证可见),且落地后两侧索引一致、扫描器看不出差异 → 静默永久分叉,
      全程无任何报错。已修(两道锁都在,收侧为主、新旧对端可混跑):
      ① 接收侧目录级单飞台账(peer.ts receiveLedger)——规划 receive/conflict 前
      先按「路径+版本指纹」认领,同版本已被另一条管线认领(保鲜期 5min 内)即跳过;
      落地/中止/放弃/会话拆除均交还认领(releaseClaims),死仓不卡活连接;
      ② 发送侧按设备去重(broadcast.ts / relay.ts)——同一设备的两条 transport
      只发一份增量,来源设备的反向连接不再收中转回声。
      回归:peer.test.ts「单飞台账」4 例 + broadcast.test.ts 去重 4 例。
- [x] **fe80 链路本地反向发现 URL 缺陷**(预存,bb97651 亦在):入站会话学习对端
      源 IP 时可能拿到 IPv6 link-local 地址(`fe80::…%18`),写进 config peers 后
      主动拨号报 `Invalid URL`——链路本地地址须带 %zone 才有意义,且跨网段本就不可
      达。已修:`learnPeerUrl` 识别 fe80::/10(含带 zone 与带方括号形态)一律不产出
      反向 URL(不写 config、不外拨);邀请卡的来源 IP **展示**不受影响,只掐 URL
      构造一头(handshake.test.ts 3 例)。

## 直发(设备间发文本 / 文件,ADR-0028)

主体已落地(Node 后端,见 README「设备间直发」),下列各项均已完成:

- [x] **10GB 单文件与按本机路径发送**(2026-11-27):单文件上限 100MB→10GB、收件箱配额 512MB→12GB(另存到用户目录的回执不计)、HTTP 上传/下载改流式(内存常量)、三处 256MB 量盘守卫;新增 `POST /api/direct/send-path`(提权门 + realpath + 流式指纹 + mtime/大小复核)直发本机路径,`external` 只读不删、不进离线队列。Node / Rust / MoonBit 三端同口径;zip 打包上限仍为 100MB(ADR-0028 第 17 条)。

- [x] **多文件打包成单个压缩包**:做成可选开关(默认仍是成组逐条投送),只打包不压缩、包体沿用 100MB 上限;实现见 ADR-0028 第 16 条。
- [x] **移植到 Rust 后端**:`direct-*` 控制消息 + 二进制帧 kind 3 + `/api/direct` 路由 + 收件箱落盘(`syncx-cli` 的 `DirectService`)。线上格式由 Node 生成的 fixture 双向对拍(`test/direct-wire.test.ts` + `rust/crates/syncx-net/tests/direct_wire.rs`)。2026-11-27 补完 `resume.json` 跨重启续传与 `/api/direct/zip` 打包,Rust 与 Node 已完全对齐。
- [x] **移植到 MoonBit 后端**(2026-11-27 全部完成,三后端功能对齐):
  - [x] **帧加密信封**:Node/Rust 对每一帧无条件 AES-256-GCM,MoonBit 原本是明文,连 hello 都握不上。`net/envelope.mbt` 的文本信封已接进 `send_message` / `handle_text` / `recv_message` / `run` 两侧,解密失败按 Node 口径丢帧不断链;跨语言契约由固定 key/iv 的 fixture 逐字节对拍。
  - [x] **二进制信封接数据面**:新增 `net/dataframe.mbt` 做翻译 —— 对端宣告 `binary1` 时索引/块响应改发二进制帧(裸 body,线体积从 ≈1.78 倍降到 ≈1.0 倍),接收侧翻译回等价 `WireMessage`,actor 层无感知。`peer_caps()` 已把 `binary1` 加回。2026-12-04 起 `WireMessage` 的数据体(索引 payload / `WireBlockResponse.data`)改用裸 `Bytes`:base64 只在文本信封边界做一次,二进制帧直接收发裸 body,线上格式不变。
  - [x] **直发**:`moonbit/direct/` 状态机(分片账本/累积 ack/断点续传/离线排队/收件箱)+ `moonbit/api/direct.mbt` 的 8 条 `/api/direct` 路由 + cliapp 装配(现取通道表 + 入站串行泵,`direct1` 随之宣告)。线上格式 fixture 三方对拍:六类控制消息解码 → 重编码逐字节还原。直发已无刻意缺口:zip 打包 2026-12-04 落地(`direct/zipstore.mbt` store 模式 + 数据描述符,
      暂存协议与 Node/Rust 同形,`moonbit/api/direct.mbt` 的 `?zip=<batch>` 上传分支与 POST 打包入口;
      单测含 EOCD 结构断言与指纹复现,产物经系统 `unzip -t` 校验;另存 saveTo 已实现,见 `cc379bc`),
      `status.direct.zip=true`,前端按能力声明放开勾选。**真机双后端互通联调已完成**(2026-12-03):`bench/cross-backend-smoke-bench.mjs`
用三个真 daemon 组合(node-moonbit / rust-moonbit / node-rust)环回实跑,
每组均验两向 `binary1`/`direct1` 能力、双向文件逐字节同步与直发文本到达收件箱。

## 同步记录(历史事件;ADR-0022 的检出面)

- [x] **移植到 MoonBit 后端**(2026-12-03):`moonbit/daemon/history.mbt`(JSONL 存储,与
      Node/Rust 共用同一份 `<configDir>/history/*.jsonl`;按命令攒批落盘、按文件大小轮转)
      + 三条路由(`GET /api/folders/history`、`GET /api/history`、`POST /api/folders/history/clear`)。
      记录点在扫描(本地 add/update/delete,索引库为空的首扫不算)与对端落地/删除/冲突
      (带设备 id 与传输耗时)。真机侧由 `bench/cross-backend-smoke-bench.mjs` 判据 4 复验。
- [x] **同步周报 `/api/report/weekly`**(2026-12-03 补齐 MoonBit):聚合口径照
      `rust/crates/syncx-api/src/report.rs` 的 `aggregate` —— 7 个自然日按**本地时区**切日、
      零活动目录也列、截断判定看目录最早记录是否贴到窗口首日、`drift` 不进趋势。
      实现在 `moonbit/daemon/report.mbt`(纯聚合 + 采集)与 `moonbit/api/report.mbt`(路由),
      时区在前者解析(api 包刻意不带时区依赖);固定时区(+08:00 vs UTC)的切日边界有单测钉住。
- [x] **同步记录页 `/history`**(2026-12-03 补齐 MoonBit,三端齐):服务端渲染、无 JS 可用的
      fallback 表格(最近 200 条、时间倒序、动作中文化、冲突行标色、空历史给提示),
      实现在 `moonbit/api/history_page.mbt`,时间文案由 `daemon/timefmt.mbt` 提供。
      认证门按前缀 `/history` 单独挂一次(页面不比 API 宽松);转义用 `replace_all`。
      真机侧由联调脚本**判据 6**复验(两侧都拿到渲染好的 HTML 表格)。
- [x] **`syncx.pid` 单实例互斥 + 信号优雅退出**(2026-12-03 补齐 MoonBit,三端齐):
      启动前读 `<configDir>/syncx.pid` 判占用(文件缺失/损坏/进程已退都算陈旧锁;
      存活则退出码 1 并报出对方的 `backend` / `pid` / `version`),占用时不再动索引库。
      MoonBit 侧是**抢占式预检**(打开索引之前就问),另两端仍只在控制端口 bind 失败时
      报占用者;`backend` 取值扩为 `node | rust | moonbit`,停止提示按二进制名分流
      (MoonBit 没有 `stop` 子命令,提示改成「结束该进程」而不是编一条敲了会报错的命令)。
      SIGINT/SIGTERM/SIGHUP 走 async 的全局取消信号 → 同一条收尾(停 actor、等它结算、
      撤 pid 文件),`POST /api/shutdown` 也走同一条;真机实测 SIGTERM/SIGINT 退出码 0、
      0.2–0.3s 内消失且 pid 文件被清掉。
      顺带修掉一个既有陷阱:控制端口被占时 `@api.serve` 的 bind 在 moonbitlang/async
      0.22.5 上会**静默挂住**(不报错也不退出),现由同步 `connect` 预检
      (`cliapp/port_probe.c`)在启动最早期拦下,退出码 1 + 可读原因。
- [x] **接收认领台账**(2026-12-03 补齐 MoonBit,三端齐):`daemon/ledger.mbt` 把「同一路径
      的同一版本只归一条会话落地」做成目录级共享表(`Folder.claims`)—— 规划 receive/conflict
      前先按「路径 + 版本指纹」认领,同版本被别的会话认领(5 分钟保鲜)即跳过,杜绝两份中间态
      各自 rename 造成的静默分叉。落地/中止/放弃/删除分支/会话拆除全部交还认领(`PeerClose`
      与「同设备重连顶掉旧会话」两处都调 `release_claims`)。`in_flight_receives`(镜像提交
      drain 闸的判据)随之改成「60 秒内续期过的认领数」,块响应到达即续期,慢链路不被误判停滞。
      单测见 `daemon/ledger_test.mbt`(同版本只规划一份 / 拆除后立刻可接手 / 不同版本照常规划)。
- [x] **磁盘空间守卫**(2026-12-03 补齐 MoonBit 与 Rust,三端齐):`daemon/diskguard.mbt` / `daemon/diskguard.rs`
      量盘(statvfs,`disk.c` 自带 stub)+ `disk_allows`(净需 + 256MB 水位)+ `estimate_inbound_bytes`
      (扣掉被覆盖本地文件的释放体积与盘上已收的中间态,后者只读 manifest 位图)。`execute_plan`
      规划后判一次,不足就整轮跳过 receive/conflict(删除与外推照常),那轮索引原文挂在会话上;
      扫描心跳复检空间恢复后 `retry_disk_blocked` 原样重放,仍不足则继续等。量不到盘 = 放行。
      目录卡错误横幅已接(`folderErrors` 的 `disk-space` 条目,文案与 Node 逐字一致,`/api/status`
      同时带 `diskBlocked: true`);按需同步占位未接线,故无「按需 receive 不占盘」的排除项。Rust 侧判定逻辑本来就在
      (`Peer::on_peer_index` 的 `check_disk_space` 钩子 + `disk_blocked` 重放),2026-12-03 补的是装配
      与暴露面:钩子接 `daemon/diskguard.rs` 的 `statvfs` 量盘(量不到 = 放行,Windows 目标即此路径)、
      扫描尾 `retry_disk_blocked`、目录级状态按各连接汇总成 `folderErrors` 的 `disk-space` 横幅(文案与 Node 逐字一致)。
      测试:`diskguard` 三例 + 两条集成用例(1 PiB 宣告零块请求 / 体积回落后放行并真的开始收)。
- [x] **中转转发**(2026-12-03 补齐 MoonBit,三端齐,ADR-0014):`daemon/relay.mbt` 把一条会话
      落地的条目以 `delta + relayed=true` 转给同目录其它会话(排除来源端),应用对端墓碑也转 ——
      否则 hub 应用删除后兄弟端要等重连做 full 才补删。只在 `!full && !receive_only` 时转;
      一条命令收尾 `flush_relay` 发一帧(与历史攒批同节拍)。**与 Node 的刻意差异**:Node 在
      `openPending` 时就转(靠 23 次块重试覆盖「对端还没落地」的空窗),MoonBit 的块重试只有
      3 次 / 15 秒,提前转会令兄弟端耗尽重试放弃整条接收 —— 所以等真正落地后再转,链路串行
      但每条转发都立刻供得出内容。测试 `daemon/relay_test.mbt` 四例。
- [x] **drift 哨兵**(2026-12-03 补齐 MoonBit 与 Rust,三端齐,ADR-0022):`daemon/drift.mbt` / `daemon/drift.rs` 是纯判定,
      两道检查按数据来源分开挂 —— **A 宣告 vs 宣告**在 `execute_plan` 末尾(零 IO,本会话在收/在供
      就跳过),**B 宣告 vs 磁盘**在 `do_scan` 末尾(每槽一次定位读 + 一次 sha256,验盘前先用
      `Entry::is_unchanged` 挡掉索引已过期的条目)。默认 8 条 / 30 分钟,`SYNCX_DRIFT_SAMPLE_N` /
      `SYNCX_DRIFT_INTERVAL_MS` 可覆盖(0 = 关)。检出按 `kind|path|slot|detail` 与上一轮比指纹去重
      后落同步历史(`action="drift"`,`unreadable` 不入库),日志里计数行每轮照打。测试:
      `daemon/drift_wbtest.mbt` 六例 + `daemon/drift_test.mbt` 两例(声明漂移 / 盘上不符各记一条)。
      Rust 侧同一套口径:`daemon/drift.rs`(纯判定 + 九例单测)+ `actor.rs`(目录级节流、A 挂每轮
      对端索引、B 挂扫描尾、检出转 `SyncEvent::drift` 走 `drain.events` 落历史),另有两条集成用例
      (同版本不同内容 / 篡改字节且把 mtime 复原)。

## 中期(特色差异化)

- [x] **端到端加密目录(不可信节点)**:允许挂一个「只存块、看不懂内容」的备份/中转节点,
      密钥由目录口令派生。对标 Syncthing「不受信任设备」。
- [x] **文件时间机器**:在版本留档上加「单文件版本时间轴 + 任意两版内容 diff」,
      以及整目录一键回滚到某时刻(版本 + 墓碑数据都在)。
- [x] **忽略规则可视化编辑器**:`.syncxignore` 的 UI 编辑 + 实时测试器
      (粘路径立即显示命中哪条规则、是硬忽略还是可解除;diff 结果里已有 rule 字段可复用)。
- [x] **浏览器内文件管理器**:浏览共享目录内容、下载单个文件、直接删除,
      Web UI 变成远程文件门户——NAS 场景刚需。
- [x] **浏览器内终端**:独立 `/terminal` 路由页,xterm.js + node-pty 伪控制台的完整终端
      (全屏程序/彩色/选区复制粘贴);node-pty 不可用时(单文件分发)自动降级为逐行 REPL。
- [x] **同步事件 Webhook / 飞书机器人**:同步完成、冲突、错误推送到 webhook,
      补齐「无人值守 NAS」的通知闭环。
- [x] **同步周报**:近 7 天流量、冲突、错误的汇总卡片(历史数据已在库里)。
- [x] **计费网络/电池感知**(Windows 端):检测到计费网络或低电量自动挂起数据面,
      恢复后自动续传。
- [x] **大文件传输的内存峰值收敛(发送侧)**:同步路径上的三处整文件驻留逐个消掉。
      ① 接收落地改逐块 `writeSync` 随机写 + `fsync` 后 rename,不再有整文件
      `Buffer.concat`(峰值从 ≈2× 文件降到 ≈1×);② 发送侧按偏移只读一块,
      不再 `readFileSync` 整文件(那还会撞 2GiB 硬上限);③ 发送侧给块响应
      加了**在途字节窗口**(默认 64MB,`docs/adr/0020-send-window-in-flight-bytes.md`):
      接收端是一次性把整个文件的缺块请求全发出去,发件箱原先无界,峰值 ∝ 文件大小
      × base64 —— 600MB 文件把发送 daemon 顶到 2.27GB RSS 且 11 分钟不收敛(接收端
      「432 block(s) never arrived」后放弃)。装窗口后同一 build 的 A/B:600MB 发送侧
      0.96GB 且约 2 秒收敛,1.2GB 两侧 sha256 一致。窗口闭在**读盘之前**,放不下就
      只挂元数据延迟重放(仍走同一条 `handleBlockRequest`,所有守卫重跑)。
      诚实边界:RSS 不会平在 64MB —— 每块现配新缓冲 + base64,V8 堆的高水位不回还给
      OS,RSS 只是峰不是活集;活集由 `test/send-window.test.ts` 用 `pendingOutboundBytes()`
      钉住,而不是用基准采样证明。
- [x] **断点续传(重启存活)**:已收的块不再攒在内存,而是当场落进目标文件旁边的中间态
      (`<目标>.syncx-tmp` 是在途内容,`<目标>.syncx-partial` 是它的块位图,见
      `docs/adr/0021-resume-state-on-disk-beside-the-target.md`)。重连 / 重启 / 崩溃后按位图
      逐个回读验哈希、只补缺的那几块;内容一变(哪怕只有一块)指纹就对不上,整对作废重传
      —— 宁可重传,不可错接。组提交顺序是 **fsync 字节再写位图**(每 8 槽一组),所以
      「位图说这块写了」= 它真的在盘上;落地的最后一道闸门是流式 `blocksMatchOnDisk`,
      不是把块拼回内存再比。顺带消掉接收侧剩下的那半个 O(文件) 峰值(上面那条只动了发送侧):
      同一份 `bench/rss-bench.mjs` 的接收端峰值 600MB 1.34GB → **0.64GB**、1.2GB 1.98GB →
      **1.16GB**、2.4GB **1.26GB**(文件翻倍只涨 0.1GB),三次两侧 sha256 一致。
      真机断点验证由 `bench/resume-kill-bench.mjs` 跑通:两个真 daemon 走环回,400MB 传到
      80MB 时 SIGKILL 接收端再换进程重启 —— 定长布局(400 槽、kill 时已提交 80)与 CDC 布局
      (1600 槽、已提交 336)都是接着传(tmp 长度重启后一格未塌),落地 sha256 与发送端一致。
      这条判据带负向对照:删掉位图再重启,同一测法立刻翻成「从头传」(tmp 塌到 2MB)而内容照样
      正确 —— 也就是说它不是「没观察到变化」凑出来的绿。
      诚实边界:① RSS 仍是峰不是活集,每块的分配 churn 照样推高 V8 水位,活集由
      `test/receive-shape.test.ts`(接收管线里不许出现块数组或 concat)与 executor 的
      192MB 拼接守卫钉住;② 磁盘守卫的净需求量已扣掉在途 tmp 已占的体积
      (`executor.partialBytes`,只认 manifest 已提交的槽位,指纹不符 / 无 tmp 一律不扣),
      余下的口径偏乐观仍在:预估把被覆盖的本地文件体积当「已释放」扣除,而落地前 tmp 与
      目标文件是同住的,覆盖前的版本快照也没计入;③ 中间态对同步**双向不可见**,代价是名字以这两个
      后缀结尾的真实文件从此不同步;④ 自动提交与「工作树有没有待提交内容」都用负向 pathspec
      排除这两个后缀 —— 中间态如今要躺一整个传输过程,不然为别的文件触发的那笔 `git add -A`
      会把几百 MB 的半截内容写进 git 历史,再经提交同步镜像给对端。
- [x] **抽样审计(drift 哨兵)**:定期与对端抽样比对若干块哈希,把「双落地覆盖」这类
      静默分叉在成灾前 surfaced。检查分两层、**分两处跑**:**A 索引 vs 对端宣告**
      (`runAudit`,零 IO、零流量,双方都有 CDC 视图时比 `cdh`/`clens`,否则比 `blocks`;只能在
      收到索引的那一刻做 —— 对端索引不落盘,离开那条消息就没有第二份宣告可比)与
      **B 宣告 vs 本机磁盘**(`runLocalAudit` + `executor.verifySampledSlots`,偏移口径复用
      `slotLayout`,与续传/磁盘守卫同一来源)。拆开跑的理由是**覆盖**:B 的输入全在本机
      (块哈希是必填字段、盘就在脚下),继续挂在索引交换上会让三类盘永远验不到 —— 对端长期离线、
      目录安静到没有索引交换、以及端到端加密的盲区设备;于是 B 改挂扫描心跳(`scanOnce` 尾部的
      `runLocalAuditPass`,与暂停/时段/目录身份/磁盘守卫同一节拍),A 留在 `onPeerIndex`,
      而且因为代价为零,现在每轮索引交换都能跑。
      候选集只取判成 `equal` 的条目 —— 那正是 `compareFileState` 只看版本向量、
      因而「同版本不同字节」永远不会产生任何动作、历史或日志的那块盲区。抽样是等距步进
      (每轮 8 条路径,不随机、下标单调,同输入同结果)加 (path, round) 哈希选槽(每条 1 槽,
      换轮换槽),成本上界摊死在**每轮 8 次「读一块 + 一次 sha256」、与目录有多少文件无关**
      (一块按被验的那套视图定:定长 ≤1MB、内容定义 ≤4MB,两侧都有 CDC 视图时典型 8MB、最坏
      32MB)—— 这些盘读如今全部落在 B 那道。闸门两道:B 要求本目录此刻没在传
      (`getSyncProgress().pending/sending` 为空)+ 距本目录上次巡检未到间隔;A 要求这条连接
      没在传(传输在途时两侧宣告本就处于收敛中间态,此刻比对只会产生假警报)+ 距本目录上次
      审计未到间隔。间隔与轮号**两套**:`FolderState.driftState`(对端轮)与
      `FolderState.localAuditState`(本地轮),各目录各一份、互不共享 —— 各连接各记各的话,
      一次检出会按存活连接各报一遍,轮号每次重连归零还会让 `(path, round)` 哈希出的槽位永远
      是同一个(两条都是 2026-09-30 双真 daemon 冒烟实测到的);两份状态若合成一份,谁先触发
      谁就把另一条腿饿掉一整个间隔,日志形态是「只有 `peer=<dev>` 行、`peer=local` 一条也没有」。
      旋钮只走环境变量 `SYNCX_DRIFT_SAMPLE_N` / `SYNCX_DRIFT_INTERVAL_MS`,不进 config.json,
      `N=0` 两种轮次一起关。**零协议变更**:A 只用已经在手的宣告,升级一侧就能单独跑起来,
      混版本舰队照样有效;B 更是与对端无关。处置是 **v1 只报不回修**(理由记在
      `docs/adr/0022-drift-sentinel-samples-and-reports.md`):每轮必出一行计数
      `audit folder=… peer=<dev|local> round=… candidates=… sampled=… declared=… disk=…
      unreadable=…`,计数那半句是负向对照的载体 —— 少了它「一切干净」与「哨兵从没跑起来」
      在日志里长得一模一样(`peer=local` 恒 `declared=0`、对端轮恒 `disk=0`,同一套 grep 与
      同一套判据读两种轮次)。B 层与扫描器共用 `isUnchanged` 口径:盘上字节与宣告不符有两类原因
      (本机在扫描后又改了 = 下一轮自己会收敛;真分叉),前者一律记 `unreadable` 而不是 drift,
      否则哨兵会把无数无害的过期项报成事故,而它唯一存在的理由是**大小与 mtime 都没变的损坏**。
      诚实边界:① 端到端加密的对端走不到 A(`onPeerIndex` 开头就返回,拿密文视图比明文盘
      等于把每条路径都报成分叉),但它的盘如今由 B 覆盖 —— 这是拆分带来的直接改观;
      ② 覆盖率受「每轮 8 条 × 换轮轮换」限制,大目录里同一条路径两次被抽中的间隔可以很长;
      ③ 2 秒 mtime 容差窗口内的本地编辑会被判 `index stale`(宁可少报不误报);④ 回修未做,
      前置条件是**先有真检出样本** —— 版本相等时没有证据判谁赢,强行覆盖等于把可能错的一方
      外推给全舰队;⑤ 2026-12-03 起检出除日志外还落同步历史的 `drift` 动作(带类别/块号/指纹
      证据,与上一轮同指纹不重复入库),目录栏「漂移审计」入口按该动作跨目录筛阅 —— 仍不回修,
      也不走 `folderErrors`(每文件夹单槽且被下一轮干净扫描清掉,放那里等于把事故报告设成自动
      消失);⑥ 目录级节流让 A 每个间隔只覆盖一个对端(三设备以上时安静的那些更少被审),要不要按
      `remoteDeviceId` 分键留给「有真需求」。
      测试:`test/drift.test.ts` 53 例,含「篡改一字节(真盘 + 真 executor)必须报 disk 且只报
      不改」「墓碑 / 占位 / 0 字节不进本地轮候选」「换轮真换槽」「对端一台都没有时 manager 扫描后
      必出 `peer=local` 计数行」,以及原有的各条;真机侧由 `bench/drift-smoke-bench.mjs` 用两个真
      daemon 复验五件事 —— 两种轮次的审计行都落到 daemon 日志且都干净、篡改后**不重启任何一方**
      由本地轮报红而对端轮保持 `disk=0`、**杀掉对端**后 B 照样报红、报完不回修(两侧 sha 仍不
      一致)、`N=0` 时一次审计都不报而同步照常。

## 远期(底层增强)

- [ ] **QUIC 传输**:弱网/丢包链路下比 TCP 明显更稳,块传输协议可平移。
      2026-09 调研结论:暂缓。① Node 官方二进制(24 LTS/26 current)均未编译
      `node:quic`(`process.features.quic=false`),内置路线不存在;
      ② js-quic(`@matrixai/quic`)是唯一有 win32-x64 预编译的通用绑定,
      主线停更于 2025-03,且原生 .node 无法进单文件发行物(同 node-pty,
      只在旁挂 node_modules 的开发安装形态可用,发行形态不可测);
      ③ `@chainsafe/libp2p-quic` 活跃且带 win32-msvc,但深绑 libp2p
      (multiaddr/Ed25519/libp2p-TLS),无法独立取用。
      等 Node 内置 QUIC 进入官方发行版后重启此项。
- [ ] **块内二进制 delta**:在 1MB 块之内再做局部差异传输(rolling hash 匹配 + 补丁),
      进一步压掉「巨型文件小改动」时的整块重传。2026-09 调研结论:暂缓。
      ① 现有传输已是块级增量(内容寻址块哈希,改动只波及所在 1MB 块),
      块内 delta 仅惠及「单文件局部小改且该块恰好巨大」的场景,收益边际;
      ② 真 delta 需要接收方先把旧块的弱指纹(rolling checksum)送上行——
      这是数据面上一个全新的双向往返 + 补丁引擎,而 BlockRequest/BlockResponse
      目前是「一问一答一块」的单向语义,改造落在正确性最关键的路径上;
      ③ 握手无能力协商(hello 只带版本号,dev 构建为 'dev' 不可比),
      兼容旧对端只能靠 request-driven 门控(旧对端永不发 delta 请求)兜住,
      可做但每条响应都要背双形态(全块/delta)的回退分支;
      ④ 综合估计 ~500–900 行含测试,风险/收益比不如前列候选。
      2026-09 进展:CDC 内容定义分块已落地(见下条),「改动波及定长 1MB 块」
      的场景已消失,块内 delta 的收益被消掉大半 —— 剩余受益场景收窄为
      「同一变长块(均值约 1MB、上限 4MB)内的多处小散改」。重启条件改为:
      出现实测「大文件高频小改」的带宽痛点反馈,且确认改动跨变长块的次数
      仍让传输量比实际改动大一个数量级。
- [x] **块格式升级:内容定义分块(CDC)**:块从定长 1MB 改为滚动哈希
      (32 位旋转窗 Buzhash)切分的变长内容块(256KB–4MB,均值约 1MB),
      块边界随内容而非偏移 —— 6MB 文件中部插 10KB 只重传含插入点的
      一块(该用例现在把期望过网量按内容算出来:本轮 332KB,定长口径同一次改动
      ≈5.7MB;不再是「实测 <2MB」那种调出来的魔数预算)。纯附加兼容:`cdh`/`clens`
      与 `blocks` 并存、握手零协商(旧对端永不宣告 CDC 视图,方案对它就
      不触发);本地无旧版可比对时退回定长全量,与旧行为一致。
      2026-09-30 更正:「只重传一块」当初只对碰运气的内容成立 —— 折叠式取自
      Buzhash 的形状却少了**窗口移出项**,rot^32 回到原值意味着扰动永不衰减,
      1 字节就地改写实测让其后所有块作废(复用 0);10KB 插入能过测试纯属低 20 位
      恰好转回 0。补上移出项后 1 字节改写在四个种子上都是「只废所在的那一块」。
      代价:所有历史 `cdh` 作废 → 改动过的文件整文件重传一次(不损坏数据),
      按本条自己定的规矩属协议级变更,记档见 ADR-0019。
      2026-09 混版本实测(v0.3.2 发行物 ↔ dev,双向):旧对端永不宣告 `cdh`,
      新端对它只用定长布局、过网量 ≈ 整文件,内容逐字节收敛正确;旧端读不到未知
      字段也不报错。兼容矩阵成立,但实测同时暴露两个**预存**缺陷(双落地静默分叉、
      fe80 反向发现 URL),已单列近期项。
- [x] **按需同步(稀疏文件)**:先同步索引不落盘,打开文件时再拉块——
      小盘设备(如 Android)的刚需大功能。
- [x] **多实例集中管理**:一个 UI 管理多个 daemon(fleet 视图),
      已有控制面 API + token 的基础。
