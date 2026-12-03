/// drift 哨兵(抽样审计)的判定侧:定期抽几条路径,验「索引说的」与「对端说的 /
/// 盘上字节」是否一致。对齐 Node `src/drift.ts` 与 `src/peer.ts` 的
/// `runDriftAudit` / `session-manager` 的 `runLocalAuditPass`。
///
/// 要堵的盲区是精确的一行判定:`compare_file_state` 判 `Equal` **只看版本向量**,
/// 规划对 `Equal` 直接返回「无动作」—— 两条声明只要版本向量相等,尺寸与块哈希差
/// 得再远也不会产生动作:不落盘、不记历史、不打日志。「双落地覆盖」这类静默分叉
/// 正是靠这条缝活下来的:索引收敛了,内容没收敛,而协议里没有第二种东西会注意到。
///
/// 因此有两道检查,成本差一个量级:
///  - **A 声明 vs 声明**(对端轮的 `run_declared_audit`,零 IO、零流量):对判定
///    `Equal` 的条目比 `size` 与块哈希。用的哈希是对端**这轮索引里已经送来的**
///    那几条宣告,不新发任何帧、不要对端配合 —— 旧版对端也照样被审计。
///  - **B 声明 vs 磁盘**(本地巡检:`plan_local_samples` 定位 + `judge_slot` 判
///    哈希):本机索引在宣告某个块哈希,而盘上那段字节不是它。这份谎会被本机
///    外推给整个舰队。
///
/// 两道**不在同一轮里跑**。A 只能在收到对端索引的那一刻做(本机不持久化每个
/// 对端的索引,离开那轮消息就没有「对端宣告」可比);B 的全部输入都在本机索引里,
/// 所以它跟着扫描心跳跑 —— 于是两类原本永远验不到的盘也覆盖了:对端长期离线的
/// 目录、端到端加密的盲区设备(那边只能比密文视图)。
///
/// 两道都**只报不回修**:回修要选一个赢家,而「谁的内容是对的」恰恰是这类故障里
/// 唯一还没有证据的事实(理由与代价见 docs/adr/0022)。

///|
/// 每轮抽样的路径条数默认值。取 8 的理由是**读盘**那一侧的成本:本地巡检一轮
/// = 8 次「定位读一块 + 一次 sha256」,与目录里有多少文件无关。对端轮比同样多条
/// 宣告,但它零 IO,不占这份预算。
pub const DRIFT_SAMPLE_N_DEFAULT : Int = 8

///|
/// 两次同类审计的最小间隔默认值:半小时。哨兵要抓的是「静默分叉」,它以周为单位
/// 积累,半小时一轮已经把覆盖转完一圈绰绰有余;再收紧只是在给一个几乎不响的东西
/// 分配盘读预算。
pub const DRIFT_INTERVAL_MS_DEFAULT : Int64 = 1800000L

///|
/// 两个旋钮(抽样条数 / 最小间隔)。由 actor **构造时**读一次,不做成模块常量:
/// 那会把值冻在 import 那一刻,而「把抽样数压到 2、间隔压到 0」正是集成用例走到
/// 这条路径的办法。
pub(all) struct DriftKnobs {
  sample_n : Int
  interval_ms : Int64
}

///|
/// 读整型环境旋钮:未设 / 空串 / 解析失败 / 负数都退回默认值。**0 是要能生效的
/// 取值**(把整道关掉)。
pub fn read_drift_knobs() -> DriftKnobs {
  {
    sample_n: drift_env_int("SYNCX_DRIFT_SAMPLE_N", DRIFT_SAMPLE_N_DEFAULT),
    interval_ms: drift_env_ms("SYNCX_DRIFT_INTERVAL_MS", DRIFT_INTERVAL_MS_DEFAULT),
  }
}

///|
fn drift_env_raw(name : String) -> String {
  @env.get_env_var(name).unwrap_or("")
}

///|
fn drift_env_int(name : String, fallback : Int) -> Int {
  let raw = drift_env_raw(name)
  if raw == "" {
    return fallback
  }
  let value = @string.parse_int(raw) catch { _ => return fallback }
  if value < 0 {
    fallback
  } else {
    value
  }
}

///|
fn drift_env_ms(name : String, fallback : Int64) -> Int64 {
  let raw = drift_env_raw(name)
  if raw == "" {
    return fallback
  }
  let value = @string.parse_int64(raw) catch { _ => return fallback }
  if value < 0L {
    fallback
  } else {
    value
  }
}

///|
/// 一轮审计的计数:日志必须能把「没检出」与「没跑」区分开。
pub(all) struct DriftSummary {
  /// 抽样前的候选总量。对端轮 = 版本相等的条目对;本地轮 = 盘上该有实体且
  /// 有宣告可验的本机条目。
  candidates : Int
  /// 本轮实际抽到、并把该道检查跑完的路径数。
  sampled : Int
  /// A 检出数:版本相等而声明内容不同。本地轮恒为 0。
  declared : Int
  /// B 检出数:声明与盘上字节不符。对端轮恒为 0。
  disk : Int
  /// 盘读不出(文件被移走 / 无权限 / 索引已过期):**不计入漂移**。
  unreadable : Int
}

///|
/// 一条检出:哨兵只负责把它报出来,不裁决谁的内容是对的。
pub(all) struct DriftFinding {
  /// `declared` / `disk` / `unreadable`
  kind : String
  path : String
  /// 定长口径的块下标;CDC 口径时指「第几个内容块」(偏移可由 clens 前缀和还原)。
  /// -1 = 尺寸 / 块列表长度这类整体性不符,没有具体槽位。
  slot : Int
  /// 已排好版的原因片段,直接进日志行与同步历史。
  detail : String
}

///|
/// 一轮审计的产出。`findings` 为空且 `sampled > 0` 才是「这一片舰队没问题」的证据。
pub(all) struct DriftReport {
  /// 对端设备 id;本地巡检填 `local`。只用于把日志行归到那条连接。
  peer : String
  /// **真正跑了**审计的第几轮(被门控跳过的轮不计数;抽样起点与槽位散列的盐)。
  round : Int
  summary : DriftSummary
  findings : Array[DriftFinding]
}

///|
/// CDC 视图是否可用(与 `IndexEntry::has_cdc_view` / Node `cdcUsable` 同一口径:
/// cdh 与 clens 等长且非空)。
fn entry_cdc_view(entry : Entry) -> (Array[String], Array[Int64])? {
  match (entry.cdh, entry.clens) {
    (Some(hashes), Some(lengths)) =>
      if hashes.length() > 0 && hashes.length() == lengths.length() {
        Some((hashes, lengths))
      } else {
        None
      }
    _ => None
  }
}

///|
/// 哈希只截前 12 位进日志(整串 64 位在日志行里读不出差异,只是噪声)。
fn short_hash(hash : String) -> String {
  if hash.length() <= 12 {
    hash
  } else {
    hash[0:12].to_owned()
  }
}

///|
/// 首个不同的下标(只为把日志写得可定位;列表等长才有意义)。
fn index_of_diff(a : Array[String], b : Array[String]) -> Int {
  let mut i = 0
  while i < a.length() && i < b.length() {
    if a[i] != b[i] {
      return i
    }
    i = i + 1
  }
  -1
}

///|
/// 两条声明的内容是否不符(检查 A)。一致时返回 `None`。
///
/// 比的是**内容事实**:`size` 先比(它最便宜,且「同版本不同尺寸」几乎必然是坏的
/// 那一类),再比块哈希。块哈希按两边都有的口径比 —— 双方都有可用的 CDC 视图时
/// 比 `cdh`/`clens`(它对中部改动的分辨力更强),否则比定长 `blocks`(旧对端只有
/// 这一套)。
///
/// 不看 `mtime`:它不进 wire,线上永远比不出意义。不看 `version`:调用方已经确认
/// 它相等,这正是本检查的前提 —— 版本相等而内容不等才是漂移。
pub fn declared_drift(local_entry : Entry, remote : Entry) -> (String, Int)? {
  if local_entry.size != remote.size {
    return Some(("size \{local_entry.size} != \{remote.size}", -1))
  }
  match (entry_cdc_view(local_entry), entry_cdc_view(remote)) {
    (Some((l_hashes, l_lens)), Some((r_hashes, r_lens))) => {
      let lengths_differ = l_lens.length() != r_lens.length() ||
        {
          let mut diff = false
          let mut i = 0
          while i < l_lens.length() && i < r_lens.length() {
            if l_lens[i] != r_lens[i] {
              diff = true
              break
            }
            i = i + 1
          }
          diff
        }
      if lengths_differ {
        return Some(
          (
            "chunk lengths differ (\{l_hashes.length()} vs \{r_hashes.length()} chunk(s))",
            -1,
          ),
        )
      }
      let i = index_of_diff(l_hashes, r_hashes)
      if i >= 0 {
        return Some(
          (
            "cdh[\{i}] \{short_hash(l_hashes[i])}… != \{short_hash(r_hashes[i])}…",
            i,
          ),
        )
      }
      None
    }
    _ => {
      if local_entry.blocks.length() != remote.blocks.length() {
        return Some(
          (
            "blocks length \{local_entry.blocks.length()} != \{remote.blocks.length()}",
            -1,
          ),
        )
      }
      let i = index_of_diff(local_entry.blocks, remote.blocks)
      if i >= 0 {
        return Some(
          (
            "blocks[\{i}] \{short_hash(local_entry.blocks[i])}… != \{short_hash(remote.blocks[i])}…",
            i,
          ),
        )
      }
      None
    }
  }
}

///|
/// 从「本轮对端宣告 ∩ 本机索引」里挑出**版本相等**的条目对(检查 A 的候选集)。
///
/// 只审 `Equal` 是有意的:local-newer / remote-newer / conflict 都还有动作要做,
/// 内容不一致是它们本职工作的一部分(下一轮自然收敛,或走冲突副本);把「尚未
/// 收敛」当成漂移报出来,等于给每条在途变更都发一张假警报。
///
/// 墓碑(`deleted`)跳过:它的 blocks 是空的,与对端的活条目「不等」是正常语义。
/// 占位条目(on-demand,盘上无实体)**留在候选里**:A 比的是宣告与宣告,占位条目
/// 块哈希齐备、审得动;要避开它的是 B,而 B 的候选自己过滤。
pub fn equal_pairs(
  remote : Map[String, Entry],
  local_index : Map[String, Entry],
) -> Array[(String, Entry, Entry)] {
  let out : Array[(String, Entry, Entry)] = []
  for path, r in remote {
    if r.deleted {
      continue
    }
    let l = match local_index.get(path) {
      Some(entry) => entry
      None => continue
    }
    if l.deleted {
      continue
    }
    if @core.compare_file_state(Some(core_of(l)), Some(core_of(r))) !=
      @core.FileStateRelation::Equal {
      continue
    }
    out.push((path, l, r))
  }
  out
}

///|
/// 等距抽样:每轮审 `n` 条,起始位置随轮次滚动,所以相邻轮次审的是不同文件。
///
/// 不用随机:轮转覆盖是可验证的性质(测试要能断言「第 k 轮抽到了这一条」),而
/// 随机抽样在小集合上会反复抽中同几条、大集合上又无法证明覆盖过。单趟遍历、
/// 不排序、不复制整表(全量轮次的候选集可能是几万条)。
fn[T] stride_sample(
  items : Array[T],
  n : Int,
  round : Int,
) -> Array[T] {
  let out : Array[T] = []
  if n <= 0 || items.length() == 0 {
    return out
  }
  let count = items.length()
  let step = if (count + n - 1) / n < 1 { 1 } else { (count + n - 1) / n }
  let mut i = round % step
  while i < count {
    out.push(items[i])
    i = i + step
  }
  out
}

///|
fn hex_value(ch : Char) -> Int {
  if ch >= '0' && ch <= '9' {
    ch.to_int() - '0'.to_int()
  } else if ch >= 'a' && ch <= 'f' {
    ch.to_int() - 'a'.to_int() + 10
  } else if ch >= 'A' && ch <= 'F' {
    ch.to_int() - 'A'.to_int() + 10
  } else {
    0
  }
}

///|
/// 为一个抽样条目定下**这一轮**要验盘的那个槽位。
///
/// 按 (路径, 轮次) 散列而不是固定读第 0 块:固定槽位永远只覆盖文件的开头,而真实
/// 坏掉的是偏移算术(ADR-0021 记过一次「3 参 write 把每块都写到文件开头」那种错法
/// —— 它偏偏让第 0 块看着是对的)。轮次进散列,同一文件在不同轮被审到时换槽位;
/// 路径进散列,同一轮里抽到的不同文件不都落在同一个下标上。
///
/// 确定性(不用随机)是为了测试能断言具体槽位。取 sha256 的前 32 位与 Node
/// `pickSlot` 同构(不要求同值:轮次本就各走各的,只要求「同一 key 稳定、不同轮
/// 换槽」)。
pub fn pick_slot(key : String, slots : Int) -> Int {
  if slots <= 1 {
    return 0
  }
  let digest = @core.hash_block(@utf8.encode(key))
  let mut value = 0
  let mut taken = 0
  for ch in digest {
    if taken >= 8 {
      break
    }
    value = value * 16 + hex_value(ch)
    taken = taken + 1
  }
  value % slots
}

///|
/// 本地巡检(检查 B)的一个抽样:该路径按给定口径的第 `slot` 个槽位要验盘。
pub(all) struct SlotSample {
  /// 被验的本机条目(验盘前还要拿它判「索引是否已过期」:盘上 size/mtime 与
  /// 它不符时,拿旧宣告验新字节只会得到一条假 drift)。
  entry : Entry
  /// CDC 口径(clens 前缀和定偏移)还是定长口径(slot × BLOCK_SIZE)。
  cdc : Bool
  slot : Int
  /// 该槽位在文件里的起始偏移(两种口径都由这里统一算,验的位置 = 写的位置)。
  offset : Int64
  /// 该槽位的字节数。
  length : Int
  /// 索引宣告的这块内容哈希(验盘就是拿它比)。
  declared : String
}

///|
/// 选一套**本机条目上真的可用**的哈希视图:有可用的 CDC 视图就用它(它的偏移走
/// `clens` 前缀和,正是 ADR-0021 记过的那条算断路径,值得专门验),否则退回定长
/// `blocks`。两套都空 = 这条没得验(0 字节文件就是这种)。
fn local_view(entry : Entry) -> (Bool, Array[String])? {
  match entry_cdc_view(entry) {
    Some((hashes, _)) => Some((true, hashes))
    None =>
      if entry.blocks.length() > 0 {
        Some((false, entry.blocks))
      } else {
        None
      }
  }
}

///|
/// 定位某槽位在文件里的 (offset, length):CDC 按 `clens` 前缀和,定长按
/// `slot × BLOCK_SIZE`(最后一块取剩余字节)。
fn drift_slot_layout(entry : Entry, cdc : Bool, slot : Int) -> (Int64, Int) {
  if cdc {
    let lengths = match entry.clens {
      Some(items) => items
      None => return (0L, 0)
    }
    if slot < 0 || slot >= lengths.length() {
      return (0L, 0)
    }
    let mut offset = 0L
    let mut i = 0
    while i < slot {
      offset = offset + lengths[i]
      i = i + 1
    }
    (offset, lengths[slot].to_int())
  } else {
    let offset = slot.to_int64() * @core.BLOCK_SIZE.to_int64()
    let remain = entry.size - offset
    let limit = @core.BLOCK_SIZE.to_int64()
    let length = if remain > limit {
      @core.BLOCK_SIZE
    } else if remain > 0L {
      remain.to_int()
    } else {
      0
    }
    (offset, length)
  }
}

///|
/// 本地巡检的候选集(纯函数,不读盘):墓碑没有块列表、占位条目盘上没有实体
/// (内容全在别端)、0 字节文件两套视图都空 —— 三者都只能得到一条假警报,一律
/// 不进候选。过滤口径留在这里,不让调用方各写一遍。
pub(all) struct LocalCandidate {
  entry : Entry
  /// CDC 口径(优先:它的偏移走 `clens` 前缀和,正是 ADR-0021 记过的那条算断
  /// 路径,值得专门验)还是定长口径。
  cdc : Bool
  hashes : Array[String]
}

///|
pub fn local_audit_candidates(entries : Array[Entry]) -> Array[LocalCandidate] {
  let out : Array[LocalCandidate] = []
  for entry in entries {
    if entry.deleted || entry.placeholder {
      continue
    }
    match local_view(entry) {
      Some((cdc, hashes)) => out.push({ entry, cdc, hashes })
      None => ()
    }
  }
  out
}

///|
/// 对候选做等距抽样并给每条定槽位与偏移(纯函数,不读盘)。调用方拿着返回的
/// 样本去读盘,再用 `judge_slot` 判。
pub fn plan_local_samples(
  candidates : Array[LocalCandidate],
  n : Int,
  round : Int,
) -> Array[SlotSample] {
  let sampled = stride_sample(candidates, n, round)
  let out : Array[SlotSample] = []
  for candidate in sampled {
    let entry = candidate.entry
    let hashes = candidate.hashes
    let slot = pick_slot("\{entry.path}:\{round}", hashes.length())
    let (offset, length) = drift_slot_layout(entry, candidate.cdc, slot)
    if length <= 0 {
      continue
    }
    out.push({
      entry,
      cdc: candidate.cdc,
      slot,
      offset,
      length,
      declared: hashes[slot],
    })
  }
  out
}

///|
/// 判一条样本:返回 `None` = 一致;`Some` = 检出(读不出时 `kind = unreadable`,
/// **不是漂移** —— 刚改完、正被移走的文件是常态)。
///
/// 读不满也照哈希:短内容的哈希必然不等于宣告值,落进 drift,不必再分一类 ——
/// 「盘上比索引说的少」正是索引在撒谎的一种。
pub fn judge_slot(sample : SlotSample, bytes : Bytes?) -> DriftFinding? {
  let path = sample.entry.path
  match bytes {
    None =>
      Some({
        kind: "unreadable",
        path,
        slot: sample.slot,
        detail: "read failed",
      })
    Some(data) => {
      let actual = @core.hash_block(data)
      if actual == sample.declared {
        None
      } else {
        Some({
          kind: "disk",
          path,
          slot: sample.slot,
          detail: "slot[\{sample.slot}] declared \{short_hash(sample.declared)}… != on disk \{short_hash(actual)}…",
        })
      }
    }
  }
}

///|
/// 跑一轮对端审计(只做 A):等距抽 `n` 条「版本相等」的条目对,逐条比两份声明。
pub fn run_declared_audit(
  candidates : Array[(String, Entry, Entry)],
  n : Int,
  round : Int,
  peer : String,
) -> DriftReport {
  let sampled = stride_sample(candidates, n, round)
  let findings : Array[DriftFinding] = []
  let mut declared = 0
  for pair in sampled {
    match declared_drift(pair.1, pair.2) {
      Some((detail, slot)) => {
        declared = declared + 1
        findings.push({ kind: "declared", path: pair.0, slot, detail })
      }
      None => ()
    }
  }
  {
    peer,
    round,
    summary: {
      candidates: candidates.length(),
      sampled: sampled.length(),
      declared,
      disk: 0,
      unreadable: 0,
    },
    findings,
  }
}

///|
/// 由一轮审计的检出算「这一轮的指纹集」(`unreadable` 不计 —— 它不是漂移,每轮
/// 都可能出现不同的读失败,记进去会让下一轮的真检出去重失效)。
pub fn drift_fingerprints(findings : Array[DriftFinding]) -> Map[String, Unit] {
  let out : Map[String, Unit] = Map([])
  for f in findings {
    if f.kind == "unreadable" {
      continue
    }
    out.set(drift_fingerprint(f), ())
  }
  out
}

///|
/// 一条检出的去重指纹:同一处不一致连续命中不重复入库(否则一天 48 条把时间线
/// 填满),消失后再出现要重新入库。
pub fn drift_fingerprint(finding : DriftFinding) -> String {
  "\{finding.kind}|\{finding.path}|\{finding.slot}|\{finding.detail}"
}

///|
/// 这一轮里**新出现**的检出(按指纹与上一轮比)。
pub fn new_drift_findings(
  previous : Map[String, Unit],
  findings : Array[DriftFinding],
) -> Array[DriftFinding] {
  let out : Array[DriftFinding] = []
  for f in findings {
    if f.kind == "unreadable" {
      continue
    }
    if previous.contains(drift_fingerprint(f)) {
      continue
    }
    out.push(f)
  }
  out
}
