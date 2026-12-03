//! drift 哨兵(抽样审计)的判定侧。对应 Node 侧 `src/drift.ts` 与 MoonBit 的
//! `daemon/drift.mbt`。
//!
//! 要堵的盲区是精确的一行代码:`compare_file_state` 判 `Equal` **只看版本向量**,
//! 规划对 `Equal` 直接不产生动作。于是两条声明只要版本向量相等,尺寸与块哈希差得
//! 再远也不会产生动作 —— 不落盘、不记历史、不打日志。静默分叉正是靠这条缝活着:
//! 索引收敛了,内容没收敛,协议里没有第二种东西会注意到。
//!
//! 两道检查,成本差一个量级:
//!  - **A 声明 vs 声明**(本模块的 `run_declared_audit`):对判 `Equal` 的条目比
//!    `size` 与块哈希。用的是对端**这轮索引里已经送来的**宣告,零 IO、零流量,所以
//!    旧版对端也照样被审计(它只是不知道自己在被审计)。
//!  - **B 声明 vs 磁盘**(`plan_local_samples` + `judge_slot`):每槽一次定位读 +
//!    一次 sha256。本机索引在宣告某个块哈希,而盘上那段字节不是它 —— 这份谎会被
//!    本机外推给整个舰队。
//!
//! 两道**不在同一轮里跑**:A 只能在收到对端索引的那一刻做(本机不持久化每个对端的
//! 索引);B 的全部输入都在本机索引里,跟着扫描心跳跑。分开的收益是 B 覆盖到两类
//! 原本永远验不到的盘(对端长期离线的目录、端到端加密的盲区设备)。
//!
//! 两道都只报不修:回修要选一个赢家,而「谁的内容是对的」恰恰是这类故障里唯一还
//! 没有证据的事实。理由与代价见 docs/adr/0022。

use std::collections::{BTreeMap, HashSet};

use sha2::{Digest, Sha256};
use syncx_core::blockstore::{hash_block, BLOCK_SIZE};
use syncx_core::plan::{compare_file_state, FileStateRelation, IndexEntry};

use crate::entry::StoredEntry;

/// 每轮抽样的路径条数默认值。取 8 的理由是**读盘**那一侧的成本:本地巡检 = 8 次
/// 「读一块 + 一次 sha256」,与目录里有多少文件无关。
pub const DRIFT_SAMPLE_N_DEFAULT: usize = 8;
/// 两次同类审计的最小间隔默认值:半小时。哨兵抓的是以周为单位积累的静默分叉。
pub const DRIFT_INTERVAL_MS_DEFAULT: i64 = 30 * 60 * 1000;

/// 对端轮与本地巡检共用的一对旋钮。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DriftKnobs {
    /// 每轮抽样条数;0 = 整道关掉。
    pub sample_n: usize,
    /// 两次同类审计的最小间隔。
    pub interval_ms: i64,
}

/// 读两个旋钮。**在构造会话状态时读一次**,不做成模块常量:那会把值冻在进程启动的
/// 某一刻,而「把抽样数压到 2、间隔压到 0」正是集成用例走到这条路径的办法。
///
/// 解析口径与 Node `envInt` 一致:未设 / 空串 / 非数字 / 负数都退回默认值,0 是
/// **要能生效**的取值(整道关掉)。
pub fn read_drift_knobs() -> DriftKnobs {
    DriftKnobs {
        sample_n: env_int("SYNCX_DRIFT_SAMPLE_N", DRIFT_SAMPLE_N_DEFAULT as i64) as usize,
        interval_ms: env_int("SYNCX_DRIFT_INTERVAL_MS", DRIFT_INTERVAL_MS_DEFAULT),
    }
}

fn env_int(name: &str, fallback: i64) -> i64 {
    match std::env::var(name) {
        Ok(raw) if !raw.trim().is_empty() => match raw.trim().parse::<i64>() {
            Ok(value) if value >= 0 => value,
            _ => fallback,
        },
        _ => fallback,
    }
}

/// 一对「版本相等」的条目:检查 A 的两边,也是抽样的单位。
#[derive(Debug, Clone, PartialEq)]
pub struct DriftPair {
    pub path: String,
    pub local: IndexEntry,
    pub remote: IndexEntry,
}

/// 一条检出:哨兵只负责把它报出来,不裁决谁的内容是对的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriftFinding {
    pub kind: DriftKind,
    pub path: String,
    /// 定长口径的块下标;CDC 口径时指「第几个内容块」。-1 = 整体性不符(尺寸 /
    /// 块列表长度),没有具体槽位。
    pub slot: i64,
    /// 已排好版的原因片段,直接进日志行与同步历史。
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriftKind {
    /// 版本相等而两份宣告的内容不同。
    Declared,
    /// 本机宣告的块哈希与盘上那段字节不符。
    Disk,
    /// 盘读不出(文件被移走 / 无权限 / 索引已过期):**不计入漂移**。
    Unreadable,
}

impl DriftKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DriftKind::Declared => "declared",
            DriftKind::Disk => "disk",
            DriftKind::Unreadable => "unreadable",
        }
    }
}

/// 一轮审计的计数:日志必须能把「没检出」与「没跑」区分开。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AuditSummary {
    /// 抽样前的候选总量。
    pub candidates: usize,
    /// 本轮实际抽到、并把该道检查跑完的路径数。
    pub sampled: usize,
    /// A 检出数;本地轮恒为 0。
    pub declared: usize,
    /// B 检出数;对端轮恒为 0。
    pub disk: usize,
    /// 盘读不出,不计入漂移。
    pub unreadable: usize,
}

/// 一轮审计的产出。`findings` 为空且 `sampled > 0` 才是「这一片舰队没问题」的证据。
#[derive(Debug, Clone, PartialEq)]
pub struct DriftReport {
    /// 对端设备 id;本地巡检填 `local`。
    pub peer: String,
    /// **真正跑了**审计的第几轮(被门控跳过的轮不计数)。
    pub round: u64,
    pub summary: AuditSummary,
    pub findings: Vec<DriftFinding>,
}

/* ============================ 检查 A:宣告 vs 宣告 ============================ */

/// 两条声明的内容是否不符。一致时返回 `None`。
///
/// 比的是**内容事实**:`size` 先比(最便宜,且「同版本不同尺寸」几乎必然是坏的那类),
/// 再比块哈希。块哈希按两边都有的口径比 —— 双方都有可用 CDC 视图时比 `cdh`/`clens`
/// (对中部改动分辨力更强),否则比定长 `blocks`(旧对端只有这一套)。
///
/// 不看 `mtime`(不进 wire,线上永远比不出意义),不看 `version`(调用方已确认它相等,
/// 那正是本检查的前提)。
pub fn declared_drift(local: &IndexEntry, remote: &IndexEntry) -> Option<(String, i64)> {
    if local.size != remote.size {
        return Some((format!("size {} != {}", local.size, remote.size), -1));
    }

    if let (Some(l_cdc), Some(r_cdc)) = (cdc_view(local), cdc_view(remote)) {
        if l_cdc.1 != r_cdc.1 {
            return Some((
                format!(
                    "chunk lengths differ ({} vs {} chunk(s))",
                    l_cdc.0.len(),
                    r_cdc.0.len()
                ),
                -1,
            ));
        }
        let index = index_of_diff(l_cdc.0, r_cdc.0);
        if index >= 0 {
            let i = index as usize;
            return Some((
                format!(
                    "cdh[{index}] {}… != {}…",
                    short_hash(&l_cdc.0[i]),
                    short_hash(&r_cdc.0[i])
                ),
                index,
            ));
        }
        return None;
    }

    if local.blocks.len() != remote.blocks.len() {
        return Some((
            format!(
                "blocks length {} != {}",
                local.blocks.len(),
                remote.blocks.len()
            ),
            -1,
        ));
    }
    let index = index_of_diff(&local.blocks, &remote.blocks);
    if index >= 0 {
        let i = index as usize;
        return Some((
            format!(
                "blocks[{index}] {}… != {}…",
                short_hash(&local.blocks[i]),
                short_hash(&remote.blocks[i])
            ),
            index,
        ));
    }
    None
}

/// CDC 视图是否可用(与 `StoredEntry::has_cdc_view` / Node `cdcUsable` 同口径:
/// cdh 与 clens 等长且非空)。返回 (哈希, 长度列表)。
fn cdc_view(entry: &IndexEntry) -> Option<(&Vec<String>, &Vec<u64>)> {
    match (&entry.cdh, &entry.clens) {
        (Some(hashes), Some(lengths)) if !hashes.is_empty() && hashes.len() == lengths.len() => {
            Some((hashes, lengths))
        }
        _ => None,
    }
}

/// 哈希只截前 12 位进日志(整串 64 位读不出差异,只是噪声)。
fn short_hash(hash: &str) -> &str {
    if hash.len() <= 12 {
        hash
    } else {
        &hash[..12]
    }
}

/// 首个不同的下标(只为让日志可定位;列表等长才有意义)。
fn index_of_diff(a: &[String], b: &[String]) -> i64 {
    for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
        if x != y {
            return i as i64;
        }
    }
    -1
}

/// 从「本轮对端宣告 ∩ 本机索引」里挑出**版本相等**的条目对(检查 A 的候选集)。
///
/// 只审 `Equal` 是有意的:`LocalNewer` / `RemoteNewer` / `Conflict` 都还有动作要做,
/// 内容不一致是它们本职工作的一部分(下一轮自然收敛,或走冲突副本);把「尚未收敛」
/// 当成漂移报出来,等于给每条在途变更都发一张假警报。
///
/// 墓碑跳过(它的 blocks 是空的,与对端活条目「不等」是正常语义)。占位条目**留在
/// 候选里**:A 比的是宣告与宣告,占位条目块哈希齐备、审得动;要避开它的是 B。
pub fn equal_pairs(
    remote: &BTreeMap<String, IndexEntry>,
    local: &BTreeMap<String, StoredEntry>,
) -> Vec<DriftPair> {
    let mut out = Vec::new();
    for (path, remote_entry) in remote {
        if remote_entry.deleted {
            continue;
        }
        let Some(local_entry) = local.get(path) else {
            continue;
        };
        if local_entry.deleted {
            continue;
        }
        let core = local_entry.core();
        if compare_file_state(Some(&core), Some(remote_entry)) != FileStateRelation::Equal {
            continue;
        }
        out.push(DriftPair {
            path: path.clone(),
            local: core,
            remote: remote_entry.clone(),
        });
    }
    out
}

/// 等距抽样:每轮审 `n` 条,起始位置随轮次滚动,相邻轮次审的是不同文件。
///
/// 不用随机:轮转覆盖是可验证的性质(测试要能断言「第 k 轮抽到了这一条」),而随机
/// 抽样在小集合上会反复抽中同几条、大集合上又无法证明覆盖过。
pub fn stride_sample<T: Clone>(items: &[T], n: usize, round: u64) -> Vec<T> {
    if n == 0 || items.is_empty() {
        return Vec::new();
    }
    let step = items.len().div_ceil(n).max(1);
    let mut out = Vec::new();
    let mut i = (round as usize) % step;
    while i < items.len() {
        out.push(items[i].clone());
        i += step;
    }
    out
}

/// 跑一轮对端审计(只做 A)。
pub fn run_declared_audit(
    candidates: &[DriftPair],
    n: usize,
    round: u64,
    peer: &str,
) -> DriftReport {
    let sampled = stride_sample(candidates, n, round);
    let mut findings = Vec::new();
    for pair in &sampled {
        if let Some((detail, slot)) = declared_drift(&pair.local, &pair.remote) {
            findings.push(DriftFinding {
                kind: DriftKind::Declared,
                path: pair.path.clone(),
                slot,
                detail,
            });
        }
    }
    DriftReport {
        peer: peer.to_string(),
        round,
        summary: AuditSummary {
            candidates: candidates.len(),
            sampled: sampled.len(),
            declared: findings.len(),
            disk: 0,
            unreadable: 0,
        },
        findings,
    }
}

/* ============================ 检查 B:宣告 vs 磁盘 ============================ */

/// 本地巡检的候选:条目 + 这一轮该用哪套视图。
///
/// 带的是 [`StoredEntry`] 而不是 `IndexEntry`:验盘前要拿 `mtime` 判「索引是不是
/// 已经过期」(`StoredEntry::is_unchanged`),而 `mtime` 刻意不进协议条目。
#[derive(Debug, Clone, PartialEq)]
pub struct LocalCandidate {
    pub entry: StoredEntry,
    /// `true` = CDC 口径(偏移走 `clens` 前缀和);`false` = 定长口径。
    pub cdc: bool,
    pub hashes: Vec<String>,
}

/// 本地巡检的候选集(纯函数,不读盘):墓碑没有块列表、占位条目盘上没有实体、
/// 0 字节文件两套视图都空 —— 三者都只能得到一条假警报,一律不进候选。
pub fn local_audit_candidates(entries: &[StoredEntry]) -> Vec<LocalCandidate> {
    let mut out = Vec::new();
    for stored in entries {
        if stored.deleted || stored.placeholder {
            continue;
        }
        let entry = stored.core();
        if let Some((cdc, hashes)) = local_view(&entry) {
            out.push(LocalCandidate {
                entry: stored.clone(),
                cdc,
                hashes,
            });
        }
    }
    out
}

/// 选一套**本机条目上真的可用**的哈希视图:有 CDC 就用它(偏移走 `clens` 前缀和,
/// 正是 ADR-0021 记过的那条算断路径,值得专门验),否则退回定长 `blocks`。
/// 两套都空 = 这条没得验(0 字节文件)。
fn local_view(entry: &IndexEntry) -> Option<(bool, Vec<String>)> {
    if let Some((hashes, _)) = cdc_view(entry) {
        return Some((true, hashes.clone()));
    }
    if !entry.blocks.is_empty() {
        return Some((false, entry.blocks.clone()));
    }
    None
}

/// 一条要验盘的样本。
#[derive(Debug, Clone, PartialEq)]
pub struct SlotSample {
    pub entry: StoredEntry,
    pub cdc: bool,
    pub slot: usize,
    pub offset: u64,
    pub length: usize,
    /// 该槽位宣告的哈希。
    pub declared: String,
}

/// 为一个抽样条目定下**这一轮**要验盘的那个槽位。
///
/// 按 (路径, 轮次) 散列而不是固定读第 0 块:固定槽位永远只覆盖文件的开头,而真实
/// 坏掉的是偏移算术(ADR-0021 记过一次「3 参 write 把每块都写到文件开头」的错法 ——
/// 它偏偏让第 0 块看着是对的)。确定性(不用随机)是为了测试能断言具体槽位。
pub fn pick_slot(key: &str, slots: usize) -> usize {
    if slots <= 1 {
        return 0;
    }
    let digest = Sha256::digest(key.as_bytes());
    let value = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    (value as usize) % slots
}

/// 定位某槽位在文件里的 (offset, length):CDC 按 `clens` 前缀和,定长按
/// `slot × BLOCK_SIZE`(最后一块取剩余字节)。
pub fn slot_layout(entry: &IndexEntry, cdc: bool, slot: usize) -> (u64, usize) {
    if cdc {
        let Some(lengths) = entry.clens.as_ref() else {
            return (0, 0);
        };
        if slot >= lengths.len() {
            return (0, 0);
        }
        let offset: u64 = lengths[..slot].iter().sum();
        (offset, lengths[slot] as usize)
    } else {
        let offset = slot as u64 * BLOCK_SIZE as u64;
        let remain = entry.size.saturating_sub(offset);
        let length = remain.min(BLOCK_SIZE as u64) as usize;
        (offset, length)
    }
}

/// 对候选做等距抽样并给每条定槽位与偏移(纯函数,不读盘)。
pub fn plan_local_samples(candidates: &[LocalCandidate], n: usize, round: u64) -> Vec<SlotSample> {
    let sampled = stride_sample(candidates, n, round);
    let mut out = Vec::new();
    for candidate in sampled {
        let slots = candidate.hashes.len();
        let entry = candidate.entry.core();
        let slot = pick_slot(&format!("{}:{round}", entry.path), slots);
        let (offset, length) = slot_layout(&entry, candidate.cdc, slot);
        if length == 0 {
            continue;
        }
        let Some(declared) = candidate.hashes.get(slot).cloned() else {
            continue;
        };
        out.push(SlotSample {
            entry: candidate.entry,
            cdc: candidate.cdc,
            slot,
            offset,
            length,
            declared,
        });
    }
    out
}

/// 判一条样本:返回 `None` = 一致;`Some` = 检出(读不出时 `Unreadable`,**不是**漂移)。
///
/// 读不满也照哈希:短内容的哈希必然不等于宣告值,落进 `Disk`,不必再分一类 ——
/// 「盘上比索引说的少」正是索引在撒谎的一种。
pub fn judge_slot(sample: &SlotSample, bytes: Option<&[u8]>) -> Option<DriftFinding> {
    match bytes {
        None => Some(DriftFinding {
            kind: DriftKind::Unreadable,
            path: sample.entry.path.clone(),
            slot: sample.slot as i64,
            detail: "read failed".to_string(),
        }),
        Some(data) => {
            let actual = hash_block(data);
            if actual == sample.declared {
                None
            } else {
                Some(DriftFinding {
                    kind: DriftKind::Disk,
                    path: sample.entry.path.clone(),
                    slot: sample.slot as i64,
                    detail: format!(
                        "slot[{}] declared {}… != on disk {}…",
                        sample.slot,
                        short_hash(&sample.declared),
                        short_hash(&actual)
                    ),
                })
            }
        }
    }
}

/* ============================ 去重 ============================ */

/// 一条检出的去重指纹:同一处不一致连续命中不重复入库(否则一天几十条把时间线
/// 填满),消失后再出现要重新入库。`Unreadable` 不进指纹集 —— 它不是漂移。
pub fn drift_fingerprint(finding: &DriftFinding) -> Option<String> {
    if finding.kind == DriftKind::Unreadable {
        return None;
    }
    Some(format!(
        "{}|{}|{}|{}",
        finding.kind.as_str(),
        finding.path,
        finding.slot,
        finding.detail
    ))
}

/// 一整套指纹(供调用方整体替换上一轮的集合)。
pub fn drift_fingerprints(findings: &[DriftFinding]) -> HashSet<String> {
    findings.iter().filter_map(drift_fingerprint).collect()
}

/// 这一轮里**新出现**的检出(按指纹与上一轮比)。
pub fn new_drift_findings(
    previous: &HashSet<String>,
    findings: &[DriftFinding],
) -> Vec<DriftFinding> {
    findings
        .iter()
        .filter(|finding| match drift_fingerprint(finding) {
            Some(key) => !previous.contains(&key),
            None => false,
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn entry(path: &str, size: u64, blocks: &[&str]) -> IndexEntry {
        IndexEntry {
            path: path.to_string(),
            version: syncx_core::version::VersionVector::from([("a".to_string(), 1)]),
            size,
            deleted: false,
            blocks: blocks.iter().map(|s| s.to_string()).collect(),
            cdh: None,
            clens: None,
        }
    }

    fn stored(core: IndexEntry) -> StoredEntry {
        StoredEntry::new(core, Some(1_700_000_000_000), false)
    }

    #[test]
    fn declared_drift_reports_size_and_block_differences() {
        let a = entry("f", 10, &["aa", "bb"]);
        let mut b = entry("f", 10, &["aa", "bb"]);
        assert!(declared_drift(&a, &b).is_none());
        b = entry("f", 11, &["aa", "bb"]);
        assert_eq!(
            declared_drift(&a, &b),
            Some(("size 10 != 11".to_string(), -1))
        );
        b = entry("f", 10, &["aa", "cc"]);
        let (detail, slot) = declared_drift(&a, &b).expect("块哈希不同必须检出");
        assert_eq!(slot, 1);
        assert!(detail.starts_with("blocks[1] "));
        b = entry("f", 10, &["aa"]);
        assert_eq!(
            declared_drift(&a, &b),
            Some(("blocks length 2 != 1".to_string(), -1))
        );
    }

    #[test]
    fn declared_drift_prefers_cdc_view_when_both_sides_have_it() {
        let mut a = entry("f", 6, &["x"]);
        a.cdh = Some(vec!["h1".to_string(), "h2".to_string()]);
        a.clens = Some(vec![3, 3]);
        let mut b = a.clone();
        assert!(declared_drift(&a, &b).is_none());
        // 定长视图不同但 CDC 相同:两份内容事实一致 → 不算漂移
        b.blocks = vec!["other".to_string()];
        assert!(declared_drift(&a, &b).is_none());
        // 一侧 CDC 视图不完整(cdh 与 clens 不等长)→ 退回定长视图比较,
        // 而不是把「视图坏了」当成内容不符
        b.cdh = Some(vec!["h1".to_string(), "h2".to_string()]);
        b.clens = Some(vec![6]);
        assert!(matches!(
            declared_drift(&a, &b),
            Some((detail, 0)) if detail.starts_with("blocks[0] ")
        ));
    }

    #[test]
    fn equal_pairs_only_takes_equal_live_entries() {
        let mut remote = BTreeMap::new();
        remote.insert("same".to_string(), entry("same", 1, &["a"]));
        remote.insert("newer".to_string(), {
            let mut e = entry("newer", 1, &["a"]);
            e.version = syncx_core::version::VersionVector::from([("a".to_string(), 2)]);
            e
        });
        remote.insert("tomb".to_string(), {
            let mut e = entry("tomb", 0, &[]);
            e.deleted = true;
            e
        });
        let mut local = BTreeMap::new();
        local.insert("same".to_string(), stored(entry("same", 1, &["a"])));
        local.insert("newer".to_string(), stored(entry("newer", 1, &["a"])));
        local.insert("tomb".to_string(), {
            let mut e = entry("tomb", 0, &[]);
            e.deleted = true;
            e.version = syncx_core::version::VersionVector::from([("a".to_string(), 1)]);
            stored(e)
        });
        let pairs = equal_pairs(&remote, &local);
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].path, "same");
    }

    #[test]
    fn stride_sample_rotates_across_rounds() {
        let items: Vec<u32> = (0..10).collect();
        let first = stride_sample(&items, 3, 0);
        let second = stride_sample(&items, 3, 1);
        assert_eq!(first, vec![0, 4, 8]);
        assert_eq!(second, vec![1, 5, 9]);
        assert!(stride_sample(&items, 0, 0).is_empty());
        assert!(stride_sample::<u32>(&[], 3, 0).is_empty());
    }

    #[test]
    fn pick_slot_is_deterministic_and_bounded() {
        assert_eq!(pick_slot("a:1", 1), 0);
        let slot = pick_slot("dir/file.txt:3", 8);
        assert!(slot < 8);
        assert_eq!(slot, pick_slot("dir/file.txt:3", 8));
        // 不同轮次应能落到不同槽位(覆盖而不是固定开头)
        let rounds: HashSet<usize> = (0..16).map(|r| pick_slot(&format!("f:{r}"), 8)).collect();
        assert!(rounds.len() > 1);
    }

    #[test]
    fn slot_layout_uses_prefix_sums_for_cdc_and_block_size_otherwise() {
        let mut e = entry("f", 10, &["a", "b", "c"]);
        // 定长口径最后一块按 size 收口,不按 BLOCK_SIZE
        assert_eq!(slot_layout(&e, false, 0), (0, 10));
        e.size = (BLOCK_SIZE as u64) + 4;
        assert_eq!(slot_layout(&e, false, 0), (0, BLOCK_SIZE));
        assert_eq!(slot_layout(&e, false, 1), (BLOCK_SIZE as u64, 4));
        e.cdh = Some(vec!["a".to_string(), "b".to_string()]);
        e.clens = Some(vec![3, 7]);
        assert_eq!(slot_layout(&e, true, 1), (3, 7));
        assert_eq!(slot_layout(&e, true, 2), (0, 0));
    }

    #[test]
    fn local_candidates_skip_tombstones_placeholders_and_empty_views() {
        let live = entry("live", 4, &["h"]);
        let mut tomb = live.clone();
        tomb.deleted = true;
        let mut placeholder = stored(live.clone());
        placeholder.placeholder = true;
        let empty = entry("empty", 0, &[]);
        let candidates =
            local_audit_candidates(&[stored(live), stored(tomb), placeholder, stored(empty)]);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].entry.path, "live");
        assert!(!candidates[0].cdc);
    }

    #[test]
    fn judge_slot_distinguishes_read_failure_from_content_drift() {
        let sample = SlotSample {
            entry: stored(entry("f", 4, &["h"])),
            cdc: false,
            slot: 0,
            offset: 0,
            length: 4,
            declared: hash_block(b"good"),
        };
        assert!(judge_slot(&sample, Some(b"good")).is_none());
        let drift = judge_slot(&sample, Some(b"bad!")).expect("内容不同必须检出");
        assert_eq!(drift.kind, DriftKind::Disk);
        assert!(drift.detail.contains("declared"));
        // 读不满也照哈希:短内容必然落进 disk,而不是另算一类
        assert_eq!(
            judge_slot(&sample, Some(b"goo")).unwrap().kind,
            DriftKind::Disk
        );
        assert_eq!(
            judge_slot(&sample, None).unwrap().kind,
            DriftKind::Unreadable
        );
    }

    #[test]
    fn repeated_findings_are_reported_once_and_unreadable_never_is() {
        let finding = DriftFinding {
            kind: DriftKind::Declared,
            path: "f".to_string(),
            slot: 0,
            detail: "size 1 != 2".to_string(),
        };
        let unreadable = DriftFinding {
            kind: DriftKind::Unreadable,
            path: "g".to_string(),
            slot: 0,
            detail: "read failed".to_string(),
        };
        let previous = drift_fingerprints(std::slice::from_ref(&finding));
        assert!(new_drift_findings(&previous, std::slice::from_ref(&finding)).is_empty());
        // 消失后再出现要重新入库
        assert_eq!(
            new_drift_findings(&HashSet::new(), std::slice::from_ref(&finding)).len(),
            1
        );
        // unreadable 永不入库,也不影响指纹集
        assert!(new_drift_findings(&HashSet::new(), std::slice::from_ref(&unreadable)).is_empty());
        assert!(drift_fingerprints(&[unreadable]).is_empty());
    }
}
