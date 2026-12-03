//! 会话状态机:把扫描、执行、各连接的会话层串成**单线程串行**的一个 loop。
//!
//! Node 侧这一层的并发保证来自「单线程事件循环 + 每个 await 之间不让出决策权」。
//! Rust 侧用两种东西共同复刻它:
//!
//!  1. **一条串行命令通道**:所有状态变更经 `Cmd` 进入同一处理函数,不存在两条
//!     命令交错改同一份索引的可能。
//!  2. **`Rc` 而不是 `Arc`**:索引与认领台账刻意不实现 `Send`,于是「跨线程共享
//!     它们」在类型层面就是不可能的 —— 编译器替我们守住这条不变量。
//!
//! 对外只暴露两样东西:命令(`Cmd`)与只读快照(`StatusSnapshot`)。快照用
//! `Arc<Mutex<..>>` 原子替换,读状态的一方(HTTP 接口、状态推送)不必持锁等待,
//! 也不会看到半更新的状态。
//!
//! 网络驱动**不在**本模块:连接上的收发由 `syncx-net` 的 async task 负责,收进来的
//! 帧转成 [`Cmd::PeerIndex`] 等命令投递回来。这样「谁碰状态」只有一条路。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{mpsc, Arc, Mutex};

use syncx_core::ignore::{is_hard_ignored, IgnoreRuleset};
use syncx_core::plan::IndexEntry;
use syncx_net::wire::{WireBlockRequest, WireBlockResponse, WireEntry};

use crate::drift::{self, DriftFinding, DriftKind, DriftPair, DriftReport, SlotSample};
use crate::entry::StoredEntry;
use crate::executor::{resolve_share_path, LocalExecutor};
use crate::indexstore::{IndexCounts, IndexStore, StoreError};
use crate::peer::{
    ConflictPolicy, IndexMode, Outbound, Peer, PeerDeps, Progress, SharedIndex, SharedLedger,
    SyncEvent,
};
use crate::scanner::{scan_folder, ScanDiff};

/// 单个共享目录的运行期状态。
pub struct Folder {
    pub id: String,
    /// 磁盘上的绝对根。
    pub root: PathBuf,
    pub index: Rc<IndexStore>,
    pub executor: Rc<LocalExecutor>,
    pub local_index: SharedIndex,
    pub ledger: SharedLedger,
    pub rules: IgnoreRuleset,
    /// 规则原文指纹(装配层 composed_ignore_lines 的产物)。每轮扫描前 CLI 会重读
    /// 发来 `Cmd::ReloadIgnore`,这里用于去重:内容没变就短路,不白刷 peers 的判定
    /// 函数、也不重复跑回溯清理。
    pub rules_lines: Option<Vec<String>>,
    pub receive_only: bool,
    pub conflict_policy: ConflictPolicy,
    /// 暂停(目录级):数据面整体停摆,控制面照常。
    pub paused: bool,
    /// 暂停的单个文件(相对路径)。
    pub paused_files: Vec<String>,
    /// 基线扫描未跑完:首扫的存量文件不算「新增」,不写历史。
    pub baseline_pending: bool,
    /// 盘上残留的冲突副本数(目录卡徽标)。
    pub conflict_count: usize,
    /// 磁盘守卫拦下的原因(空 = 未拦截)。每次发布快照时按各连接状态重算。
    pub disk_blocked: Option<String>,
    /// drift 哨兵的旋钮(构造时读一次,与 Node「建管线时读」同一口径)。
    pub drift_sample_n: usize,
    pub drift_interval_ms: i64,
    /// 对端轮(检查 A)的节流状态。同一目录所有会话共用:两连接各记各的会把一次
    /// 分叉按连接报两遍,而轮次归零等于抽样槽位永远不轮换。
    pub drift_round: u64,
    pub drift_last_at: i64,
    /// 本地巡检(检查 B)的节流状态。
    pub local_audit_round: u64,
    pub local_audit_last_at: i64,
    /// 上一轮报过的检出指纹:同一处不一致连续命中不重复入库(消失后再出现要重新
    /// 入库,所以每轮整体替换)。
    pub drift_reported: HashSet<String>,
    /// 待写入同步历史的 drift 检出(由 [`Folder::drain_events`] 取走)。
    pub drift_events: Vec<SyncEvent>,
    /// 已建立的连接。每条连接有自己的会话层实例,共享 `local_index` 与 `ledger`。
    /// 槽位与 `sinks` 一一对应;连接拆除后槽位置 `None`(索引不变,避免错位串线)。
    pub peers: Vec<Option<Peer>>,
    /// 每条连接的出站通道。驱动层在这里等自己的帧。
    ///
    /// 用 tokio 的无界通道而不是 `std::sync::mpsc`:驱动层是 async 任务,`recv()`
    /// 直接就是 future;发送端是无界的 `send`,在 actor 线程(非 async)上也不会阻塞。
    pub sinks: Vec<Option<tokio::sync::mpsc::UnboundedSender<Outbound>>>,
    /// 兜底全量抑制台账(remote_device_id → (时刻, 指纹)):跨 attach 保留,
    /// 会话重建不清;所有连接共享,见 `SharedFullIndexSent` 与
    /// `INITIAL_FALLBACK_SUPPRESS_MS`。
    pub full_index_sent: crate::peer::SharedFullIndexSent,
}

impl Folder {
    /// 一条连接的会话层。`device_id`/`remote_device_id` 在该连接上固定不变。
    pub fn open_peer(
        &mut self,
        device_id: String,
        remote_device_id: String,
        sink: tokio::sync::mpsc::UnboundedSender<Outbound>,
    ) -> usize {
        let peer = Peer::new(PeerDeps {
            local_index: Rc::clone(&self.local_index),
            ledger: Rc::clone(&self.ledger),
            index: Rc::clone(&self.index),
            executor: Some(Rc::clone(&self.executor)),
            device_id,
            remote_device_id,
            root: self.root.clone(),
            rules: self.rules.clone(),
            receive_only: self.receive_only,
            conflict_policy: self.conflict_policy,
            now: Rc::new(crate::peer::wall_clock),
            on_demand: None,
            is_paused: {
                let paused = self.paused_files.clone();
                Some(Rc::new(move |path: &str| paused.iter().any(|p| p == path)))
            },
            check_disk_space: {
                // 量盘走 cfg(unix) 的 statvfs;量不到就放行(守卫是防御性的,
                // 不该反过来把同步卡死在一条读不出容量的路径上)。
                let root = self.root.clone();
                let check: crate::peer::SpaceCheck =
                    Rc::new(move |needed| crate::diskguard::disk_allows(&root, needed));
                Some(check)
            },
            full_index_sent: Rc::clone(&self.full_index_sent),
        });
        // 复用已拆除的槽位,避免长跑进程里槽位无限增长
        if let Some(slot) = self.peers.iter().position(|p| p.is_none()) {
            self.peers[slot] = Some(peer);
            self.sinks[slot] = Some(sink);
            return slot;
        }
        self.peers.push(Some(peer));
        self.sinks.push(Some(sink));
        self.peers.len() - 1
    }

    /// 拆除一条连接:作废在途接收、释放认领、丢弃出站通道。
    pub fn close_peer(&mut self, slot: usize) {
        if let Some(Some(peer)) = self.peers.get_mut(slot) {
            peer.dispose();
            peer.release_claims();
        }
        if let Some(entry) = self.peers.get_mut(slot) {
            *entry = None;
        }
        if let Some(sink) = self.sinks.get_mut(slot) {
            *sink = None;
        }
    }

    /// 取走各连接的运行期事件,并带回「(来源设备, 落地条目)」列表供中转。
    fn drain_events(&mut self, drain: &mut FolderDrain) -> Vec<(String, Vec<WireEntry>)> {
        // drift 检出与普通同步记录同一条出口:装配层只认 `drain.events`。
        drain.events.append(&mut self.drift_events);
        let mut batches = Vec::new();
        for peer in self.peers.iter_mut().flatten() {
            drain.events.append(&mut peer.drain_events());
            drain.hard_ignored.append(&mut peer.drain_hard_ignored());
            drain.stall_dropped.append(&mut peer.drain_stall_dropped());
            if drain.initial_outcome.is_none() {
                drain.initial_outcome = peer.take_initial_outcome();
            }
            let entries = peer.drain_relay();
            if !entries.is_empty() {
                batches.push((peer.remote_device_id().to_string(), entries));
            }
        }
        batches
    }

    /// 中转(ADR-0014):把各来源的落地条目分发给同目录的其余连接。
    ///
    /// 按设备去重:同一设备可能挂着两条连接,每台至多发一份,来源设备的其余连接
    /// 也不收 —— 它刚发过,再收只会诱发对端重复落地。回声的第二道闸在接收端:
    /// 来源端对「自己刚发来的版本」判 equal 直接空操作;两道闸叠加,版本向量一旦
    /// 全网一致,所有比较都变 equal,消息图自然静止。
    fn relay_to_siblings(&mut self, batches: Vec<(String, Vec<WireEntry>)>) {
        for (source_device, entries) in batches {
            let mut covered = std::collections::HashSet::from([source_device]);
            for peer in self.peers.iter_mut().flatten() {
                let device = peer.remote_device_id().to_string();
                if covered.contains(&device) {
                    continue;
                }
                covered.insert(device);
                peer.relay_entries(&entries);
            }
        }
    }

    fn peer(&mut self, slot: usize) -> Option<&mut Peer> {
        self.peers.get_mut(slot).and_then(|p| p.as_mut())
    }

    /// 把本目录各连接的待发帧推给各自的驱动层。
    pub fn flush_outbound(&mut self) {
        for (slot, peer) in self.peers.iter_mut().enumerate() {
            let Some(peer) = peer.as_mut() else { continue };
            let frames = peer.drain_outbound();
            if frames.is_empty() {
                continue;
            }
            let Some(sink) = self.sinks.get(slot).and_then(|s| s.as_ref()) else {
                continue;
            };
            for frame in frames {
                // 驱动层已退出 = 连接已死,剩余帧直接丢弃(release 时自会收敛)
                if sink.send(frame).is_err() {
                    break;
                }
            }
        }
    }

    /// 重新加载忽略规则并按当前配置刷新每条连接的判定函数。
    ///
    /// 连接建立后再改 `.syncxignore` 也即时生效 —— 快照一份就要等重连,那正是
    /// ADR-0012 里「改了规则不生效,文件还是被覆盖」的形态。
    ///
    /// 每轮扫描前 CLI 都会把重读的规则发过来(与 Node 扫描管线「规则每轮重读」
    /// 同口径,.gitignore 是目录里的普通文件,不走配置热重载),所以这里先按内容
    /// 去重:没变化直接短路,避免每 30 秒白刷一遍 peers 判定函数。
    pub fn refresh_rules(&mut self, lines: &[String]) {
        if self.rules_lines.as_deref() == Some(lines) {
            return;
        }
        self.rules_lines = Some(lines.to_vec());
        self.rules = IgnoreRuleset::from_lines(lines);
        for peer in self.peers.iter_mut().flatten() {
            peer.set_rules(self.rules.clone());
        }
        // 规则变更回溯清理:把「不再参与同步」的历史活条目摘除(库 + local_index)
        self.purge_now_ignored();
    }

    /// 回溯清理:ignore 规则变更后,把「不再参与同步」的历史活条目从索引库与
    /// local_index 中摘除(与 Node session-manager 的 purgeNowIgnoredEntries 同口径)。
    ///
    /// 规则每轮重读,但索引库只会增量写:规则加入之前扫进去的条目(如 .gitignore
    /// 补 target/ 之前的 rust/target 构建产物,2026-11-23 实测 10.4 万条)不会被
    /// 追认删除,长期滞留 —— 指纹永远含这些僵尸,对端每次会话都因指纹不等索要
    /// 全量索引,弱机端要反复消化几万条,追平从秒级退化到分钟级。
    ///
    /// 只摘**非墓碑**:墓碑(deleted)是删除传播的载体,保留;单文件暂停的路径双向
    /// 冻结,不动。摘除**不产生墓碑**(与扫描器拒绝为忽略路径生成墓碑同一理由:
    /// 墓碑会把对端的真实文件删进回收站);静默摘除让两端各自收敛 —— 对端升级到
    /// 带同款清理的版本后,它自己的扫描也会摘掉这些条目,指纹重新一致。过渡期
    /// (对端旧版本)它会在全量交换时把这些条目回推,本机接收闸门按现行规则过滤,
    /// 不落盘 —— 有噪声、无损伤。
    fn purge_now_ignored(&self) {
        let stale: Vec<String> = self
            .local_index
            .borrow()
            .iter()
            .filter(|(path, entry)| {
                !entry.deleted
                    && !self.paused_files.iter().any(|p| p == *path)
                    && (is_hard_ignored(path) || self.rules.is_ignored(path, false))
            })
            .map(|(path, _)| path.clone())
            .collect();
        let mut removed = 0usize;
        for path in &stale {
            if self.index.remove_entry(path).is_ok() {
                self.local_index.borrow_mut().remove(path);
                removed += 1;
            }
        }
        if removed > 0 {
            tracing::info!(
                folder = %self.root.display(),
                "回溯清理 {removed} 条不再参与同步的索引条目(忽略规则变更后)"
            );
        }
    }

    /// 扫一轮:对比索引,产出改动/墓碑并落到索引里。
    pub fn scan(
        &mut self,
        device_id: &str,
        nested_roots: &[PathBuf],
    ) -> Result<ScanDiff, StoreError> {
        if self.paused {
            return Ok(ScanDiff::default());
        }
        let diff = scan_folder(
            &self.root,
            &self.index,
            &self.rules,
            device_id,
            nested_roots,
        )?;
        self.conflict_count = diff.conflict_count;

        for tomb in &diff.tombstones {
            if self.paused_files.iter().any(|p| p == &tomb.path) {
                continue; // 冻结路径连本地删除也不外推
            }
            let _ = self.executor.apply_delete(&self.index, &tomb.path, tomb);
            self.local_index
                .borrow_mut()
                .insert(tomb.path.clone(), tomb.clone());
        }

        let mut sends: Vec<StoredEntry> = diff
            .tombstones
            .iter()
            .filter(|t| !self.paused_files.iter().any(|p| p == &t.path))
            .cloned()
            .collect();

        for path in &diff.changed {
            if self.paused_files.iter().any(|p| p == path) {
                continue; // 本机改动不外推
            }
            match self.executor.apply_send(&self.index, path, device_id) {
                Ok(updated) => {
                    self.local_index
                        .borrow_mut()
                        .insert(path.clone(), updated.clone());
                    sends.push(updated);
                }
                // 文件在扫描后被删除/改名:下一轮扫描按墓碑处理
                Err(_) => continue,
            }
        }

        if !sends.is_empty() && !self.receive_only {
            self.broadcast(&sends);
        }
        self.baseline_pending = false;
        // 扫描心跳兼两件事:①空间恢复后重放被磁盘守卫拦下的那轮索引;②drift 哨兵
        // 的本地巡检(验「本机宣告 vs 本机盘」)。两者都必须在本轮扫描之后 —— 刚落地
        // 的文件要先回读索引,拿旧宣告验新字节只会得到假 drift。
        self.retry_disk_blocked();
        self.maybe_run_local_audit();
        Ok(diff)
    }

    /* ---------------- 磁盘守卫 ---------------- */

    /// 空间恢复后重放被拦下的那轮索引。
    ///
    /// 每轮扫描都试一次:量盘是廉价系统调用,而「空间什么时候空出来」没有事件可订阅。
    /// 重放走的是与首次规划完全相同的路径(`on_peer_index`),守卫会再判一次 —— 这次
    /// 判不过就重新挂回待重放态,不会半途开始收。
    fn retry_disk_blocked(&mut self) {
        for slot in 0..self.peers.len() {
            let Some(peer) = self.peer(slot) else { continue };
            if !peer.disk_blocked() {
                continue;
            }
            let candidates = peer.retry_disk_blocked();
            self.audit_declared(slot, candidates);
        }
    }

    /* ---------------- drift 哨兵(ADR-0022) ---------------- */

    /// 对端轮(检查 A:宣告 vs 宣告,零 IO)。
    ///
    /// 三道门:①旋钮关到 0;②这条会话此刻有传输在跑(`pending` 非空 = 本机正在收,
    /// `serving` 非空 = 本机正在供块)。理由**不是**别跟传输抢盘(A 不读盘),而是
    /// 在途期间两边的宣告各自都在动:这一刻拿到的对端索引可能比本机刚落地的内容旧,
    /// 比出来的不等是时序假象而不是持久分叉,而误报是哨兵最贵的失败;③距**本目录**
    /// 上次审计未到间隔 —— 状态挂在 Folder 上,所以这条闸门管整个目录,间隔到点后
    /// 第一个交换索引的对端跑掉这一轮,其余对端整个窗口内被跳过。
    fn audit_declared(&mut self, slot: usize, candidates: Vec<DriftPair>) {
        if self.drift_sample_n == 0 {
            return;
        }
        let Some(peer) = self.peer(slot) else { return };
        let progress = peer.progress();
        if progress.pending > 0 || progress.sending > 0 {
            return;
        }
        let remote_device = peer.remote_device_id().to_string();
        let now = crate::peer::wall_clock();
        if now - self.drift_last_at < self.drift_interval_ms {
            return;
        }
        self.drift_last_at = now;
        self.drift_round += 1;
        // 没有候选也照发报告:日志里的 sampled 计数就是「这一轮真跑了」的证据。
        // 少了它,「一切干净」与「哨兵从没跑起来」在日志里长得一模一样。
        let report = drift::run_declared_audit(
            &candidates,
            self.drift_sample_n,
            self.drift_round,
            &remote_device,
        );
        self.report_drift(report);
    }

    /// 本地巡检(检查 B:本机宣告 vs 本机盘),跟着扫描心跳跑。
    ///
    /// 与对端轮的分工按**数据来源**划:A 只在收到对端索引的那一刻拿得起候选集;
    /// B 的输入全在本机索引里,不需要任何对端配合 —— 于是对端长期离线、目录安静到
    /// 没有索引交换的盘,以及端到端加密的盲区设备,也能被验到。
    ///
    /// 目录里任一条会话在收 / 在供就不巡检:一是别跟传输抢盘(每槽一次定位读),
    /// 二是刚落地的文件可能还没回读索引,拿旧宣告验新字节只会得到假 drift。
    fn maybe_run_local_audit(&mut self) {
        if self.drift_sample_n == 0 {
            return;
        }
        // 先看间隔(绝大多数扫描到这里就返回,不必为每条会话算一遍进度)
        let now = crate::peer::wall_clock();
        if now - self.local_audit_last_at < self.drift_interval_ms {
            return;
        }
        for peer in self.peers.iter_mut().flatten() {
            let progress = peer.progress();
            if progress.pending > 0 || progress.sending > 0 {
                return;
            }
        }
        self.local_audit_last_at = now;
        self.local_audit_round += 1;
        let stored: Vec<StoredEntry> = self.local_index.borrow().values().cloned().collect();
        let candidates = drift::local_audit_candidates(&stored);
        let samples =
            drift::plan_local_samples(&candidates, self.drift_sample_n, self.local_audit_round);
        let mut findings = Vec::new();
        for sample in &samples {
            if let Some(finding) = self.verify_sample(sample) {
                findings.push(finding);
            }
        }
        let mut summary = drift::AuditSummary {
            candidates: candidates.len(),
            sampled: samples.len(),
            ..Default::default()
        };
        for finding in &findings {
            match finding.kind {
                DriftKind::Disk => summary.disk += 1,
                DriftKind::Unreadable => summary.unreadable += 1,
                DriftKind::Declared => {}
            }
        }
        self.report_drift(DriftReport {
            peer: "local".to_string(),
            round: self.local_audit_round,
            summary,
            findings,
        });
    }

    /// 验一条样本:路径解析 → 盘上尺寸/mtime 与索引是否还对得上 → 定位读一块 → 比哈希。
    ///
    /// 返回 `None` = 一致;读不出来一律归 `Unreadable`,**不是**漂移(刚改完、正被
    /// 移走的文件是常态)。
    fn verify_sample(&self, sample: &SlotSample) -> Option<DriftFinding> {
        let unreadable = |detail: &str| {
            Some(DriftFinding {
                kind: DriftKind::Unreadable,
                path: sample.entry.path.clone(),
                slot: sample.slot as i64,
                detail: detail.to_string(),
            })
        };
        let abs = match resolve_share_path(&self.root, &sample.entry.path, false) {
            Ok(path) => path,
            Err(_) => return unreadable("unsafe path"),
        };
        let Ok(meta) = std::fs::metadata(&abs) else {
            return unreadable("file absent");
        };
        let Some(mtime) = crate::executor::file_mtime_ms(&abs) else {
            return unreadable("file absent");
        };
        // 本机正在改这份文件:索引还没跟上,盘上字节与旧宣告不符是**预期**,不是漂移。
        // 判据与扫描器的免哈希快速路径同源(`StoredEntry::is_unchanged`)—— 它自己
        // 都不信这种条目的块哈希,哨兵再拿它当基准去验盘,就是拿一张已知过期的收据对账。
        if !sample.entry.is_unchanged(meta.len(), mtime) {
            return unreadable("index stale (edited locally since scan)");
        }
        let bytes = read_slot_at(&abs, sample.offset, sample.length);
        drift::judge_slot(sample, bytes.as_deref())
    }

    /// 一轮审计的去向:计数行落日志,**真实检出**另落同步历史。
    ///
    /// 计数行无条件打(哪怕 `sampled = 0`):没有它,「这一片舰队内容一致」与「哨兵
    /// 根本没跑起来」在日志里是同一副样子。检出明细按去重规则只报新出现的 ——
    /// 同一处不一致连续命中不重复入库,否则一天几十条把时间线填满。
    fn report_drift(&mut self, report: DriftReport) {
        let fresh = drift::new_drift_findings(&self.drift_reported, &report.findings);
        self.drift_reported = drift::drift_fingerprints(&report.findings);
        let summary = &report.summary;
        tracing::info!(
            folder = %self.id,
            peer = %report.peer,
            round = report.round,
            candidates = summary.candidates,
            sampled = summary.sampled,
            declared = summary.declared,
            disk = summary.disk,
            unreadable = summary.unreadable,
            "audit"
        );
        for finding in &fresh {
            tracing::warn!(
                folder = %self.id,
                path = %finding.path,
                slot = finding.slot,
                detail = %finding.detail,
                "漂移检出"
            );
            self.drift_events
                .push(SyncEvent::drift(finding, report.peer.clone()));
        }
    }

    /// 本机改动外推到所有连接。
    fn broadcast(&mut self, entries: &[StoredEntry]) {
        let wire: Vec<WireEntry> = entries
            .iter()
            .map(|e| WireEntry::from_entry(&e.core(), e.mtime.unwrap_or(0)))
            .collect();
        for peer in self.peers.iter_mut().flatten() {
            peer.send_delta(wire.clone());
        }
    }

    /// 当前在途接收/发送的合计进度(各连接求和)。
    pub fn progress(&mut self) -> Progress {
        let mut total = Progress::default();
        for peer in self.peers.iter_mut().flatten() {
            let one = peer.progress();
            total.pending += one.pending;
            total.sending += one.sending;
            total.receiving += one.receiving;
            total.send_rate += one.send_rate;
            total.receive_rate += one.receive_rate;
            total.files.extend(one.files);
        }
        total
    }

    pub fn counts(&self) -> Result<IndexCounts, StoreError> {
        self.index.count_entries()
    }

    /// 从索引库重新装入内存索引(启动时一次)。
    ///
    /// 装载期回溯清理(与 [`Self::purge_now_ignored`] 同口径):硬忽略条目**含墓碑**
    /// 一起断根(2026-09-15 的 .git 入库事故遗留);用户级规则命中的活条目摘除 ——
    /// 规则加入之前扫进去的条目早已不参与同步,滞留库里只白占空间。两类都不产生
    /// 墓碑,静默收敛;单文件暂停的路径不动。
    pub fn load_index(&self) -> Result<(), StoreError> {
        let entries = self.index.list_entries()?;
        let mut index = self.local_index.borrow_mut();
        index.clear();
        for entry in entries {
            let purgeable = !self.paused_files.iter().any(|p| p == &entry.path)
                && (is_hard_ignored(&entry.path)
                    || (!entry.deleted && self.rules.is_ignored(&entry.path, false)));
            if purgeable {
                let _ = self.index.remove_entry(&entry.path);
                continue;
            }
            index.insert(entry.path.clone(), entry);
        }
        Ok(())
    }
}

/// 一条命令。网络驱动与定时器都只能通过它改变状态。
pub enum Cmd {
    /// 扫描某个目录(定时器驱动)。
    Scan,
    /// 只扫一个目录(watcher 事件触发;定时兜底全扫仍走 [`Cmd::Scan`])。
    ///
    /// 判定与 [`Cmd::Scan`] 完全同管线,只是范围收窄到该目录。目录不存在时为空操作:
    /// watcher 的请求与 actor 的状态之间没有事务,目录可能在请求排队期间被移除。
    ScanFolder { folder: String },
    /// 对端索引到达。
    PeerIndex {
        folder: String,
        peer: usize,
        entries: Vec<WireEntry>,
        mode: IndexMode,
        relayed: bool,
    },
    /// 对端块请求到达。
    PeerBlockRequest {
        folder: String,
        peer: usize,
        request: WireBlockRequest,
    },
    /// 对端块响应到达。
    PeerBlockResponse {
        folder: String,
        peer: usize,
        response: WireBlockResponse,
    },
    /// 一条新连接接入某个目录。
    ///
    /// 槽位必须由 actor 线程分配(它拥有 `peers` 表),而驱动层拿到槽位才能投递后续
    /// 命令,所以这里带一个一次性回执通道。`spawn_actor` 的线程内构造保证了
    /// `Peer`(含 `Rc`)从不在别的线程上被碰。
    PeerAttach {
        folder: String,
        remote_device_id: String,
        sink: tokio::sync::mpsc::UnboundedSender<Outbound>,
        reply: tokio::sync::oneshot::Sender<Option<usize>>,
    },
    /// 会话建立:开始初始索引交换。
    PeerOpen { folder: String, peer: usize },
    /// 对端索引指纹到达(初始交换第一阶段)。
    PeerIndexFingerprint {
        folder: String,
        peer: usize,
        fingerprint: String,
    },
    /// 对端确认两侧索引一致。
    PeerIndexAck { folder: String, peer: usize },
    /// 对端请求本机全量索引。
    PeerIndexRequest { folder: String, peer: usize },
    /// 驱动层已把一条出站块响应真正写进 socket:释放发送窗口并重放延迟队列。
    ///
    /// 必须带字节数与目标连接:窗口是**每条连接**独立的账,漏扣会让该连接的窗口
    /// 永久关闭(症状是「同步卡住但没有任何错误」,比当初的 OOM 更难查)。
    Flushed {
        folder: String,
        peer: usize,
        bytes: usize,
    },
    /// 会话拆除:释放认领、作废在途接收。
    PeerClose { folder: String, peer: usize },
    /// 用户点名优先同步某文件。
    Prioritize { folder: String, path: String },
    /// 按需同步:把占位条目拉回来。
    Materialize { folder: String, path: String },
    /// 刷新忽略规则。
    ReloadIgnore { folder: String, lines: Vec<String> },
    /// 处理到期的重试与租约。
    Poll,
    /// 取走各目录各连接的运行期事件(同步记录、中转落地、丢弃计数)。
    ///
    /// 会话层把这些暂存在 `Peer` 里,装配层要写进 `HistoryStore`、要算冲突计数、
    /// 要把落地条目继续中转出去 —— 但 `SessionActor.folders` 与 `Peer` 都是私有且
    /// `!Send` 的,只能在 actor 线程上取。所以这里用一条带一次性回执的命令把它们
    /// 整体搬出来,而不是给会话层开一堆只读访问器(那样反而会让「谁是唯一写入者」
    /// 变模糊)。
    Drain {
        reply: tokio::sync::oneshot::Sender<Vec<FolderDrain>>,
    },
    /// 取某目录的全部索引条目(含墓碑)。目录不存在回 `None`。
    ///
    /// 控制面 `folder-index-request` 要按对端请求回快照;索引在 actor 线程上,
    /// 只能这样搬出来。
    IndexSnapshot {
        folder: String,
        reply: tokio::sync::oneshot::Sender<Option<Vec<StoredEntry>>>,
    },
    /// 查某目录的一条索引。目录/条目不存在回 `None`。
    EntryLookup {
        folder: String,
        path: String,
        reply: tokio::sync::oneshot::Sender<Option<StoredEntry>>,
    },
    /// 控制面在目录内落了一个文件:把新条目写进索引库与内存索引。
    ///
    /// 与 `Folder::scan` / `Peer::on_peer_index` 并列,是**第三种**写入路径
    /// (人工「同步这一处」)。它必须走 actor:索引库只有 actor 线程持有,
    /// 旁路直接写库会让内存索引与库不一致,下一轮扫描把同一条改动重发一遍。
    StoreEntry { folder: String, entry: StoredEntry },
    /// 控制面按「本机此刻的配置」重建目录列表。
    ///
    /// 配置热重载 / 接受邀请 / 忽略规则变更都会改变目录集合、根路径、忽略规则与
    /// 暂停状态。`Folder` 含 `Rc`,只能在 actor 线程构造,所以这里递的是纯数据
    /// ([`FolderSpec`])。
    Reload { specs: Vec<FolderSpec> },
    /// 退出。
    Shutdown,
}

/// 由配置折算出的目录构造参数(纯数据,可跨线程)。
///
/// 路径一律由装配层按 `<configDir>/index-<hash>.db` 算好 —— 与 Node 共用同一个
/// 数据目录,拼错一个字符就是「换后端之后索引全空、对端文件成批删除」。
pub struct FolderSpec {
    pub id: String,
    pub root: PathBuf,
    pub index_path: PathBuf,
    pub trash_dir: PathBuf,
    pub versions_dir: PathBuf,
    pub versions_per_path: Option<usize>,
    pub rules: IgnoreRuleset,
    /// 规则原文(见 [`Folder::rules_lines`])。
    pub rules_lines: Vec<String>,
    pub receive_only: bool,
    pub conflict_policy: ConflictPolicy,
    pub paused: bool,
    pub paused_files: Vec<String>,
    /// 基线未跑完:首扫的存量文件不算「新增」。
    pub baseline_pending: bool,
}

/// 一个目录这一轮被取走的事件。
#[derive(Debug, Default)]
pub struct FolderDrain {
    pub folder: String,
    pub events: Vec<crate::peer::SyncEvent>,
    /// 因硬忽略被丢弃的对端路径。
    pub hard_ignored: Vec<String>,
    /// 因长时间拿不到块而放弃的路径与缺失块数。
    pub stall_dropped: Vec<(String, usize)>,
    /// 初始索引交换的结论(`fallback` / `fallback-suppressed` / `skipped` /
    /// `request-served`)。只报一次。
    pub initial_outcome: Option<&'static str>,
}

/// 磁盘守卫的目录卡横幅文案。与 Node `checkFolderDiskSpace` 同一句话(含半角
/// 标点):三端共用一个目录卡,换了后端不该换说法。字节折成 MB 向上取整,
/// 最少报 1 MB(净需很小时写「约 0 MB」没有意义)。
pub(crate) fn disk_blocked_message(needed: u64) -> String {
    let mb = if needed == 0 {
        1
    } else {
        needed.div_ceil(1024 * 1024)
    };
    format!(
        "磁盘空间不足:准备接收约 {mb} MB,低于保留水位,已暂停入向同步;\
         释放空间后自动恢复(出向与删除不受影响)"
    )
}

/// 只读状态快照。上层(HTTP / 状态推送)读它,不必与 actor 抢锁。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StatusSnapshot {
    pub folders: Vec<FolderStatus>,
    pub total_entries: u64,
    pub total_tombstones: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FolderStatus {
    pub id: String,
    pub path: String,
    pub paused: bool,
    pub receive_only: bool,
    pub peers: usize,
    pub entries: u64,
    pub tombstones: u64,
    pub conflicts: usize,
    pub disk_blocked: Option<String>,
    pub progress: Progress,
}

/// 会话状态机本体。所有方法都在**同一线程**上调用;`Rc` 字段天然拦住跨线程使用。
pub struct SessionActor {
    device_id: String,
    folders: Vec<Folder>,
    snapshot: Arc<Mutex<StatusSnapshot>>,
}

impl SessionActor {
    pub fn new(device_id: impl Into<String>, snapshot: Arc<Mutex<StatusSnapshot>>) -> Self {
        Self {
            device_id: device_id.into(),
            folders: Vec::new(),
            snapshot,
        }
    }

    /// 快照句柄(可跨线程克隆读取)。
    pub fn snapshot(&self) -> Arc<Mutex<StatusSnapshot>> {
        Arc::clone(&self.snapshot)
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn add_folder(&mut self, folder: Folder) -> Result<(), StoreError> {
        folder.load_index()?;
        self.folders.push(folder);
        Ok(())
    }

    pub fn folder_mut(&mut self, id: &str) -> Option<&mut Folder> {
        self.folders.iter_mut().find(|f| f.id == id)
    }

    pub fn folder(&self, id: &str) -> Option<&Folder> {
        self.folders.iter().find(|f| f.id == id)
    }

    /// 处理一条命令。返回 `false` 表示该退出循环。
    pub fn handle(&mut self, cmd: Cmd) -> bool {
        match cmd {
            Cmd::Shutdown => return false,
            Cmd::Scan => self.scan_subset(None),
            Cmd::ScanFolder { folder } => self.scan_subset(Some(&folder)),
            Cmd::Poll => self.poll_all(),
            Cmd::PeerIndex {
                folder,
                peer,
                entries,
                mode,
                relayed,
            } => {
                // 返回值是 drift 哨兵 A 侧的候选集(见 Peer::on_peer_index):门控与
                // 抽样归目录层,因为节流状态按目录共享,不是每条连接一份。
                let candidates =
                    self.with_peer_ret(&folder, peer, |p| p.on_peer_index(entries, mode, relayed));
                if let (Some(state), Some(candidates)) = (self.folder_mut(&folder), candidates) {
                    state.audit_declared(peer, candidates);
                }
            }
            Cmd::PeerBlockRequest {
                folder,
                peer,
                request,
            } => {
                self.with_peer(&folder, peer, |p| p.on_block_request(request));
            }
            Cmd::PeerBlockResponse {
                folder,
                peer,
                response,
            } => {
                self.with_peer(&folder, peer, |p| p.on_block_response(response));
            }
            Cmd::PeerAttach {
                folder,
                remote_device_id,
                sink,
                reply,
            } => {
                // 本机设备 ID 归 actor 所有:连接方不必再传一次(传错会让冲突副本
                // 落到错误的名字上,而这里根本没有第二个来源)
                let device_id = self.device_id.clone();
                let slot = self
                    .folder_mut(&folder)
                    .map(|state| state.open_peer(device_id, remote_device_id, sink));
                // 回执失败 = 驱动层已经走了,槽位稍后会被 PeerClose 收掉;
                // 这里不主动回收,免得与「同一槽位刚被另一条连接接手」竞态。
                let _ = reply.send(slot);
            }
            Cmd::PeerOpen { folder, peer } => {
                self.with_peer(&folder, peer, |p| p.begin_initial_exchange());
            }
            Cmd::PeerIndexFingerprint {
                folder,
                peer,
                fingerprint,
            } => {
                self.with_peer(&folder, peer, |p| p.on_index_fingerprint(&fingerprint));
            }
            Cmd::PeerIndexAck { folder, peer } => {
                self.with_peer(&folder, peer, |p| p.on_index_ack());
            }
            Cmd::PeerIndexRequest { folder, peer } => {
                self.with_peer(&folder, peer, |p| p.on_index_request());
            }
            Cmd::Flushed {
                folder,
                peer,
                bytes,
            } => {
                if let Some(state) = self.folder_mut(&folder) {
                    if let Some(p) = state.peer(peer) {
                        p.note_flushed(bytes);
                        p.pump_deferred();
                    }
                }
            }
            Cmd::PeerClose { folder, peer } => {
                if let Some(state) = self.folder_mut(&folder) {
                    state.close_peer(peer);
                }
            }
            Cmd::Prioritize { folder, path } => {
                if let Some(f) = self.folder_mut(&folder) {
                    for peer in f.peers.iter_mut().flatten() {
                        peer.mark_priority(&path);
                    }
                }
            }
            Cmd::Materialize { folder, path } => {
                if let Some(f) = self.folder_mut(&folder) {
                    for peer in f.peers.iter_mut().flatten() {
                        peer.materialize(&path);
                    }
                }
            }
            Cmd::ReloadIgnore { folder, lines } => {
                if let Some(f) = self.folder_mut(&folder) {
                    f.refresh_rules(&lines);
                }
            }
            Cmd::Drain { reply } => {
                let _ = reply.send(self.drain_all());
            }
            Cmd::IndexSnapshot { folder, reply } => {
                let entries = self
                    .folder(&folder)
                    .map(|f| f.index.list_entries())
                    .transpose()
                    .ok()
                    .flatten();
                let _ = reply.send(entries);
            }
            Cmd::EntryLookup {
                folder,
                path,
                reply,
            } => {
                let entry = self
                    .folder(&folder)
                    .and_then(|f| f.index.get_entry(&path).ok().flatten());
                let _ = reply.send(entry);
            }
            Cmd::StoreEntry { folder, entry } => {
                if let Some(f) = self.folder_mut(&folder) {
                    // 先写库再改内存索引:反过来时若写库失败,内存里就多了一条库里
                    // 没有的条目 —— 重启后它消失,表现为「文件在盘上但不同步」。
                    if f.index.save_entry(&entry).is_ok() {
                        f.local_index.borrow_mut().insert(entry.path.clone(), entry);
                    }
                }
            }
            Cmd::Reload { specs } => self.reload(specs),
        }
        self.flush_outbound();
        self.publish();
        true
    }

    fn with_peer(&mut self, folder: &str, peer: usize, f: impl FnOnce(&mut Peer)) {
        if let Some(state) = self.folder_mut(folder) {
            if let Some(p) = state.peer(peer) {
                f(p);
            }
        }
    }

    /// 同 [`Self::with_peer`],但把会话层方法的返回值带出来。
    ///
    /// 目录不存在 / 槽位为空都返回 `None` —— 与「调用了但没结论」区分开要靠调用方
    /// 自己判断,这里不做兜底值。
    fn with_peer_ret<T>(
        &mut self,
        folder: &str,
        peer: usize,
        f: impl FnOnce(&mut Peer) -> T,
    ) -> Option<T> {
        let state = self.folder_mut(folder)?;
        state.peer(peer).map(f)
    }

    /// 扫一轮。`only` 为 `Some` 时只扫指定目录(watcher 触发的单目录重扫)。
    ///
    /// 重入闸与现状一致:所有命令在本线程串行处理,同一时刻至多一轮扫描;排队的
    /// 重扫请求在前一轮结束后依次执行,不做合并 —— 聚合层(watcher 模块)已把同一
    /// 目录的请求压到每窗口一条,这里的队列不会堆积。嵌套共享根仍由全部目录的绝对
    /// 根换算而来,与全扫同一口径。
    fn scan_subset(&mut self, only: Option<&str>) {
        let roots: Vec<PathBuf> = self
            .folders
            .iter()
            .map(|f| crate::scanner::normalize_path(&f.root))
            .collect();
        let device_id = self.device_id.clone();
        for index in 0..self.folders.len() {
            if let Some(only) = only {
                if self.folders[index].id != only {
                    continue;
                }
            }
            let mine = roots[index].clone();
            let nested: Vec<PathBuf> = roots.iter().filter(|r| **r != mine).cloned().collect();
            let folder = &mut self.folders[index];
            if let Err(error) = folder.scan(&device_id, &nested) {
                tracing::warn!(folder = %folder.id, %error, "扫描失败");
            }
        }
    }

    /// 取走全部目录的全部运行期事件(见 [`Cmd::Drain`]),并把落地条目中转给兄弟连接。
    fn drain_all(&mut self) -> Vec<FolderDrain> {
        let mut out = Vec::with_capacity(self.folders.len());
        for folder in &mut self.folders {
            let mut drain = FolderDrain {
                folder: folder.id.clone(),
                ..Default::default()
            };
            let batches = folder.drain_events(&mut drain);
            folder.relay_to_siblings(batches);
            out.push(drain);
        }
        out
    }

    /// 按新配置重建目录列表:保留仍存在目录的**连接槽位与索引**,只替换构造参数。
    ///
    /// 不能整体重建 —— 热重载是常态(改忽略规则就会触发),重建会把所有已建立的
    /// 连接槽位置空,对端那边看到的是一次无端的断线重连风暴。所以按 id 对齐:
    /// 老的留、新的加、消失的拆。
    fn reload(&mut self, specs: Vec<FolderSpec>) {
        let keep: Vec<String> = specs.iter().map(|s| s.id.clone()).collect();
        // 移除:先拆连接(释放认领),再丢弃整份状态
        let mut index = 0usize;
        while index < self.folders.len() {
            if keep.contains(&self.folders[index].id) {
                index += 1;
                continue;
            }
            let mut gone = self.folders.remove(index);
            for slot in 0..gone.peers.len() {
                gone.close_peer(slot);
            }
        }

        for spec in specs {
            if let Some(existing) = self.folders.iter_mut().find(|f| f.id == spec.id) {
                // 根路径变了等于换了一个目录:索引寿命 = 目录实例寿命,重开库。
                if crate::scanner::normalize_path(&existing.root)
                    != crate::scanner::normalize_path(&spec.root)
                {
                    existing.root = spec.root;
                    if let Ok(store) = IndexStore::open(&spec.index_path) {
                        existing.index = Rc::new(store);
                        let _ = existing.load_index();
                        existing.baseline_pending = existing
                            .local_index
                            .borrow()
                            .values()
                            .all(|entry| entry.deleted);
                    }
                }
                let rules_changed =
                    existing.rules_lines.as_deref() != Some(spec.rules_lines.as_slice());
                existing.rules = spec.rules;
                existing.rules_lines = Some(spec.rules_lines);
                if rules_changed {
                    // 配置热重载改了忽略规则:同口径回溯清理(新目录走 load_index 清)
                    existing.purge_now_ignored();
                }
                existing.receive_only = spec.receive_only;
                existing.conflict_policy = spec.conflict_policy;
                existing.paused = spec.paused;
                existing.paused_files = spec.paused_files;
                continue;
            }

            // 新目录:索引库不存在就是空的 → 基线未跑完
            let index = match IndexStore::open(&spec.index_path) {
                Ok(store) => Rc::new(store),
                Err(error) => {
                    tracing::warn!(folder = %spec.id, %error, "索引库打开失败,跳过该目录");
                    continue;
                }
            };
            let executor = Rc::new(LocalExecutor::new(
                spec.root.clone(),
                spec.trash_dir,
                Some(spec.versions_dir),
                spec.versions_per_path,
            ));
            let knobs = drift::read_drift_knobs();
            let folder = Folder {
                id: spec.id,
                root: spec.root,
                index,
                executor,
                local_index: Rc::new(std::cell::RefCell::new(std::collections::BTreeMap::new())),
                ledger: Rc::new(std::cell::RefCell::new(HashMap::new())),
                rules: spec.rules,
                rules_lines: Some(spec.rules_lines),
                receive_only: spec.receive_only,
                conflict_policy: spec.conflict_policy,
                paused: spec.paused,
                paused_files: spec.paused_files,
                baseline_pending: spec.baseline_pending,
                conflict_count: 0,
                disk_blocked: None,
                drift_sample_n: knobs.sample_n,
                drift_interval_ms: knobs.interval_ms,
                drift_round: 0,
                drift_last_at: 0,
                local_audit_round: 0,
                local_audit_last_at: 0,
                drift_reported: HashSet::new(),
                drift_events: Vec::new(),
                peers: Vec::new(),
                sinks: Vec::new(),
                full_index_sent: Rc::new(std::cell::RefCell::new(HashMap::new())),
            };
            if let Err(error) = self.add_folder(folder) {
                tracing::warn!(%error, "目录索引加载失败");
            }
        }
    }

    fn poll_all(&mut self) {
        let now = crate::peer::wall_clock();
        for folder in &mut self.folders {
            for peer in folder.peers.iter_mut().flatten() {
                peer.poll_timeouts(now);
                peer.pump_deferred();
            }
        }
    }

    /// 把各目录各连接的待发帧推给各自的驱动层。
    pub fn flush_outbound(&mut self) {
        for folder in &mut self.folders {
            folder.flush_outbound();
        }
    }

    /// 重新生成只读快照并原子替换。读侧永远看到完整的一份。
    pub fn publish(&mut self) {
        let mut folders = Vec::with_capacity(self.folders.len());
        let mut total_entries = 0u64;
        let mut total_tombstones = 0u64;
        for folder in &mut self.folders {
            let counts = folder.counts().unwrap_or_default();
            total_entries += counts.entries;
            total_tombstones += counts.tombstones;
            // 守卫是**每条连接**各自挂的(拦下的是那条连接这一轮索引);目录级只看
            // 有没有任一条在拦,按那轮的净需字节报出「准备接收约 N MB」。文案与
            // Node 逐字一致 —— 三端共用一个目录卡,措辞不同会让人以为是两回事。
            folder.disk_blocked = folder
                .peers
                .iter()
                .flatten()
                .find_map(Peer::disk_blocked_needed)
                .map(disk_blocked_message);
            folders.push(FolderStatus {
                id: folder.id.clone(),
                path: folder.root.display().to_string(),
                paused: folder.paused,
                receive_only: folder.receive_only,
                peers: folder.peers.iter().filter(|p| p.is_some()).count(),
                entries: counts.entries,
                tombstones: counts.tombstones,
                conflicts: folder.conflict_count,
                disk_blocked: folder.disk_blocked.clone(),
                progress: folder.progress(),
            });
        }
        let next = StatusSnapshot {
            folders,
            total_entries,
            total_tombstones,
        };
        if let Ok(mut slot) = self.snapshot.lock() {
            *slot = next;
        }
    }
}

/// 命令发送端(可跨线程克隆)。
#[derive(Clone)]
pub struct ActorHandle {
    tx: mpsc::Sender<Cmd>,
    snapshot: Arc<Mutex<StatusSnapshot>>,
}

impl ActorHandle {
    pub fn send(&self, cmd: Cmd) -> bool {
        self.tx.send(cmd).is_ok()
    }

    /// 请求 actor 为一个目录开一条连接槽位。
    ///
    /// 会话层状态(`Rc`)只能在 actor 线程创建,所以这里只递「构造参数」并等回执。
    /// 目录不存在返回 `None`(调用方应直接断开);actor 已退出也返回 `None`。
    pub async fn attach_peer(
        &self,
        folder: impl Into<String>,
        remote_device_id: impl Into<String>,
        sink: tokio::sync::mpsc::UnboundedSender<Outbound>,
    ) -> Option<usize> {
        let (reply, rx) = tokio::sync::oneshot::channel();
        let sent = self.send(Cmd::PeerAttach {
            folder: folder.into(),
            remote_device_id: remote_device_id.into(),
            sink,
            reply,
        });
        if !sent {
            return None;
        }
        rx.await.ok().flatten()
    }

    /// 目录 id → 槽位。连接建立时用来把 wire 里的 `folder` 字段映射到本地目录。
    pub fn has_folder(&self, folder: &str) -> bool {
        self.snapshot
            .lock()
            .map(|s| s.folders.iter().any(|f| f.id == folder))
            .unwrap_or(false)
    }

    pub fn snapshot(&self) -> StatusSnapshot {
        self.snapshot.lock().map(|s| s.clone()).unwrap_or_default()
    }
}

/// 在**专属线程**上跑一个 actor loop。
///
/// 用 `std::thread` 而不是 `tokio::spawn`:状态里有 `Rc`,`!Send`,放进 tokio 的
/// 工作线程池就直接编译不过 —— 这正是我们要的保证。所以这里收的是一个**构造函数**,
/// 状态在线程内部创建、也从不离开那个线程;线程外只拿得到 `Send` 的命令通道与快照。
///
/// 单线程 + 阻塞收命令就是 Node 侧「单线程事件循环」的等价物。
pub fn spawn_actor<F>(build: F) -> ActorHandle
where
    F: FnOnce(Arc<Mutex<StatusSnapshot>>) -> SessionActor + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<Cmd>();
    let snapshot = Arc::new(Mutex::new(StatusSnapshot::default()));
    let thread_snapshot = Arc::clone(&snapshot);
    std::thread::Builder::new()
        .name("syncx-actor".to_string())
        .spawn(move || {
            let mut actor = build(thread_snapshot);
            actor.publish();
            while let Ok(cmd) = rx.recv() {
                if !actor.handle(cmd) {
                    break;
                }
            }
            // 退出前把手上的会话全部收口:句柄关闭、认领释放
            for folder in &mut actor.folders {
                for peer in folder.peers.iter_mut().flatten() {
                    peer.dispose();
                    peer.release_claims();
                }
            }
        })
        .expect("actor 线程应能创建");
    ActorHandle { tx, snapshot }
}

/// 把索引条目转成 wire 形态(供上层构造初始索引)。
pub fn wire_entries(entries: &[StoredEntry]) -> Vec<WireEntry> {
    entries
        .iter()
        .map(|e| WireEntry::from_entry(&e.core(), e.mtime.unwrap_or(0)))
        .collect()
}

/// 由配置构造一个目录状态。`data_dir` 下按目录 id 分仓(索引库与回收站)。
pub fn build_folder(
    id: impl Into<String>,
    root: impl Into<PathBuf>,
    data_dir: &Path,
    rules: IgnoreRuleset,
) -> Result<Folder, StoreError> {
    let id = id.into();
    let root = root.into();
    let dir = data_dir.join("index").join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| StoreError::Corrupt(e.to_string()))?;
    let index = Rc::new(IndexStore::open(&dir.join("index.db"))?);
    let executor = Rc::new(LocalExecutor::new(
        root.clone(),
        data_dir.join("trash").join(&id),
        Some(data_dir.join("versions").join(&id)),
        None,
    ));
    let knobs = drift::read_drift_knobs();
    Ok(Folder {
        id,
        root,
        index,
        executor,
        local_index: Rc::new(std::cell::RefCell::new(std::collections::BTreeMap::new())),
        ledger: Rc::new(std::cell::RefCell::new(HashMap::new())),
        rules,
        rules_lines: None,
        receive_only: false,
        conflict_policy: ConflictPolicy::KeepBoth,
        paused: false,
        paused_files: Vec::new(),
        baseline_pending: false,
        conflict_count: 0,
        disk_blocked: None,
        drift_sample_n: knobs.sample_n,
        drift_interval_ms: knobs.interval_ms,
        drift_round: 0,
        drift_last_at: 0,
        local_audit_round: 0,
        local_audit_last_at: 0,
        drift_reported: HashSet::new(),
        drift_events: Vec::new(),
        peers: Vec::new(),
        sinks: Vec::new(),
        full_index_sent: Rc::new(std::cell::RefCell::new(HashMap::new())),
    })
}

/// 定位读一段字节,读不满也返回实际读到的部分(`None` = 打不开 / 读失败)。
///
/// 与 `executor` 的 `read_at_fully` 差别就在「读不满」上:这里要照哈希 ——
/// 「盘上比索引说的少」正是索引在撒谎的一种(见 [`crate::drift::judge_slot`])。
fn read_slot_at(path: &Path, offset: u64, length: usize) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};

    if length == 0 {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; length];
    let mut filled = 0usize;
    while filled < length {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return None,
        }
    }
    buf.truncate(filled);
    Some(buf)
}

/// 条目 → 相对路径的规范化(供上层比对用)。
pub fn entry_path(entry: &IndexEntry) -> &str {
    &entry.path
}

#[cfg(test)]
mod tests {
    //! 中转(ADR-0014)的行为测试:落地条目只发给同目录其余连接、按设备去重、
    //! 排除来源设备;full 交换与只收模式不中转。

    use super::*;

    #[test]
    fn disk_blocked_message_matches_node_wording() {
        // 3 MiB + 1 字节 → 4 MB(向上取整;四舍五入会少报,用户按它腾空间)
        let text = disk_blocked_message(3 * 1024 * 1024 + 1);
        assert!(text.contains("准备接收约 4 MB"), "{text}");
        assert!(text.contains("已暂停入向同步"), "{text}");
        assert!(text.contains("(出向与删除不受影响)"), "{text}");
        assert!(disk_blocked_message(0).contains("约 1 MB"));
    }

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "syncx-actor-relay-{}-{}-{tag}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// 建一个挂了 A(来源)、B、B'、C 四条连接的目录;返回目录与各连接的接收端。
    /// `receive_only` 在 open_peer 之前生效:它是进 PeerDeps 的构造期快照。
    fn folder_with_peers(
        tag: &str,
        receive_only: bool,
    ) -> (
        TempDir,
        Folder,
        Vec<tokio::sync::mpsc::UnboundedReceiver<Outbound>>,
    ) {
        let dir = TempDir::new(tag);
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let mut folder =
            build_folder("f1", root, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap();
        folder.receive_only = receive_only;
        let mut rxs = Vec::new();
        for remote in ["dev-a", "dev-b", "dev-b", "dev-c"] {
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            folder.open_peer("local".to_string(), remote.to_string(), tx);
            rxs.push(rx);
        }
        (dir, folder, rxs)
    }

    fn empty_file_entry() -> WireEntry {
        WireEntry {
            path: "a.txt".to_string(),
            version: vec![("dev-a".to_string(), 1)],
            size: 0,
            deleted: false,
            blocks: Vec::new(),
            mtime: 1750000000123.456,
            cdh: None,
            clens: None,
        }
    }

    fn take_entries(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<Outbound>,
    ) -> Vec<(bool, bool, WireEntry)> {
        let mut out = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            if let Outbound::Entries {
                entries,
                full,
                relayed,
            } = frame
            {
                out.push((full, relayed, entries[0].clone()));
            }
        }
        out
    }

    #[test]
    fn delta_landed_entries_relay_to_siblings_with_device_dedup() {
        let (_dir, mut folder, mut rxs) = folder_with_peers("delta", false);
        // A(槽 0)增量送达一条新文件 → 落地
        folder.peer(0).unwrap().on_peer_index(
            vec![empty_file_entry()],
            crate::peer::IndexMode::Delta,
            false,
        );
        let mut drain = FolderDrain::default();
        let batches = folder.drain_events(&mut drain);
        folder.relay_to_siblings(batches);
        folder.flush_outbound();

        // 来源端 A 不回弹;B 两条连接只收一份(去重);C 收到;全部是增量 + relayed
        assert!(take_entries(&mut rxs[0]).is_empty(), "来源端不得收到回弹");
        let b = take_entries(&mut rxs[1]);
        assert_eq!(b.len(), 1, "B 的第一条连接应恰好收到一份中转");
        assert!(!b[0].0, "中转必须是增量");
        assert!(b[0].1, "中转必须打 relayed 标记");
        assert_eq!(b[0].2.path, "a.txt");
        assert!(
            take_entries(&mut rxs[2]).is_empty(),
            "同一设备的第二条连接不得重复收"
        );
        let c = take_entries(&mut rxs[3]);
        assert_eq!(c.len(), 1, "C 应收到中转");
        // mtime 原样出线:newest-wins 靠它跨机比较,不能在枢纽被顶替
        assert_eq!(b[0].2.mtime, 1750000000123.456);
        assert_eq!(c[0].2.mtime, 1750000000123.456);
    }

    #[test]
    fn full_exchange_is_never_relayed() {
        let (_dir, mut folder, mut rxs) = folder_with_peers("full", false);
        folder.peer(0).unwrap().on_peer_index(
            vec![empty_file_entry()],
            crate::peer::IndexMode::Full,
            false,
        );
        let mut drain = FolderDrain::default();
        let batches = folder.drain_events(&mut drain);
        assert!(
            batches.is_empty(),
            "full 交换后整网已收敛,不得再进入中转集合"
        );
        folder.relay_to_siblings(batches);
        folder.flush_outbound();
        for rx in rxs.iter_mut() {
            assert!(take_entries(rx).is_empty());
        }
    }

    #[test]
    fn receive_only_folder_does_not_relay() {
        let (_dir, mut folder, mut rxs) = folder_with_peers("ro", true);
        folder.peer(0).unwrap().on_peer_index(
            vec![empty_file_entry()],
            crate::peer::IndexMode::Delta,
            false,
        );
        let mut drain = FolderDrain::default();
        let batches = folder.drain_events(&mut drain);
        assert!(batches.is_empty(), "只收模式的契约是不外推任何索引帧");
        folder.relay_to_siblings(batches);
        folder.flush_outbound();
        for rx in rxs.iter_mut() {
            assert!(take_entries(rx).is_empty());
        }
    }

    /// watcher 触发的单目录重扫:`Cmd::ScanFolder` 只落指定目录,不波及别的目录。
    /// 判定与全扫同管线(这里直接验证索引产出)。
    #[test]
    fn scan_folder_command_scans_only_that_folder() {
        let dir = TempDir::new("scan-one");
        let root_a = dir.path().join("a");
        let root_b = dir.path().join("b");
        std::fs::create_dir_all(&root_a).unwrap();
        std::fs::create_dir_all(&root_b).unwrap();
        let mut actor = SessionActor::new(
            "dev",
            Arc::new(Mutex::new(StatusSnapshot::default())),
        );
        actor
            .add_folder(
                build_folder("f-a", &root_a, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap(),
            )
            .unwrap();
        actor
            .add_folder(
                build_folder("f-b", &root_b, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap(),
            )
            .unwrap();
        let indexed = |actor: &SessionActor, id: &str| -> Vec<String> {
            actor
                .folder(id)
                .unwrap()
                .index
                .list_entries()
                .unwrap()
                .into_iter()
                .map(|entry| entry.path)
                .collect()
        };

        // 两个目录各落一个文件,但只点名扫 f-b
        std::fs::write(root_a.join("only-in-a.txt"), "x").unwrap();
        std::fs::write(root_b.join("only-in-b.txt"), "x").unwrap();
        assert!(actor.handle(Cmd::ScanFolder { folder: "f-b".to_string() }));
        assert!(
            indexed(&actor, "f-b").contains(&"only-in-b.txt".to_string()),
            "点名的目录应被扫描入索引"
        );
        assert!(
            indexed(&actor, "f-a").is_empty(),
            "单目录重扫不得波及其它目录"
        );

        // 再点名 f-a:它自己的文件入索引,f-b 不受影响
        assert!(actor.handle(Cmd::ScanFolder { folder: "f-a".to_string() }));
        assert!(indexed(&actor, "f-a").contains(&"only-in-a.txt".to_string()));
        assert_eq!(indexed(&actor, "f-b").len(), 1);

        // 点名不存在的目录:空操作,不崩
        assert!(actor.handle(Cmd::ScanFolder { folder: "gone".to_string() }));
    }

    /// 数一条接收端里的全量索引帧(不关心内容,空索引也算一份全量)。
    fn count_fulls(rx: &mut tokio::sync::mpsc::UnboundedReceiver<Outbound>) -> usize {
        let mut n = 0;
        while let Ok(frame) = rx.try_recv() {
            if matches!(
                frame,
                Outbound::Entries {
                    full: true,
                    relayed: false,
                    ..
                }
            ) {
                n += 1;
            }
        }
        n
    }

    #[test]
    fn initial_fallback_suppressed_on_reattach_within_window() {
        // 2026-11-04 风暴回归:旧版对端不认指纹,每次会话重建都触发兜底全量;
        // 窗口内 + 本机指纹未变时,重连后的兜底必须被抑制(对齐 MoonBit/Node)。
        let dir = TempDir::new("suppress");
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let mut folder =
            build_folder("f1", &root, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap();
        let now = crate::peer::wall_clock();

        // 第一次 attach:台账为空,兜底照发全量
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        folder.open_peer("local".to_string(), "dev-b".to_string(), tx);
        folder.peer(0).unwrap().begin_initial_exchange();
        folder.peer(0).unwrap().poll_timeouts(now + 2_500);
        folder.flush_outbound();
        assert_eq!(count_fulls(&mut rx), 1);

        // 会话重建(同设备重开一条连接,旧连接 dispose):窗口内指纹未变 → 抑制
        folder.peer(0).unwrap().dispose();
        let (tx2, mut rx2) = tokio::sync::mpsc::unbounded_channel();
        folder.open_peer("local".to_string(), "dev-b".to_string(), tx2);
        folder.peer(1).unwrap().begin_initial_exchange();
        folder.peer(1).unwrap().poll_timeouts(now + 5_000);
        folder.flush_outbound();
        assert_eq!(count_fulls(&mut rx2), 0, "窗口内重连不得重发同指纹全量");
    }

    #[test]
    fn rule_change_purges_now_ignored_live_entries_but_keeps_tombstones() {
        // 2026-11-23 实测回归:.gitignore 补 target/ 之前,rust/target 十万级构建产物
        // 已入库;索引只增不删,指纹永远含僵尸,对端每次会话都因指纹不等索要全量,
        // 弱机端追平退化到分钟级。口径:活条目摘除(库 + local_index),墓碑保留。
        let dir = TempDir::new("purge");
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("keep.txt"), b"keep").unwrap();
        std::fs::write(root.join("target/a.o"), b"junk-a").unwrap();
        std::fs::write(root.join("target/b.o"), b"junk-b").unwrap();
        let mut folder =
            build_folder("f1", &root, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap();

        // 首扫:target/ 尚未被忽略,全部正常入库
        folder.scan("dev-local", &[]).unwrap();
        assert!(folder.local_index.borrow().contains_key("target/a.o"));

        // 规则化之前的真实删除先生成墓碑(此时 target/ 还没被忽略,扫描器肯写墓碑)
        std::fs::remove_dir_all(root.join("target")).unwrap();
        folder.scan("dev-local", &[]).unwrap();
        assert!(folder
            .local_index
            .borrow()
            .get("target/b.o")
            .map(|e| e.deleted)
            .unwrap_or(false));

        // 重建 a.o:活条目;此时加规则 → 回溯清理只摘活条目,墓碑原样保留
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("target/a.o"), b"junk-a-v2").unwrap();
        folder.scan("dev-local", &[]).unwrap();
        assert!(!folder
            .local_index
            .borrow()
            .get("target/a.o")
            .map(|e| e.deleted)
            .unwrap_or(true));

        folder.refresh_rules(&["target/".to_string()]);
        let index_now = folder.local_index.borrow();
        assert!(index_now.get("target/a.o").is_none(), "活条目应从 local_index 摘除");
        let tomb = index_now
            .get("target/b.o")
            .expect("墓碑必须保留(删除传播的载体)");
        assert!(tomb.deleted);
        assert!(index_now.contains_key("keep.txt"));
        drop(index_now);
        let db_rows = folder.index.list_entries().unwrap();
        assert!(
            !db_rows.iter().any(|e| e.path == "target/a.o"),
            "活条目也应从索引库摘除"
        );
        assert!(
            db_rows.iter().any(|e| e.path == "target/b.o" && e.deleted),
            "墓碑在库里保留"
        );
    }

    #[test]
    fn load_index_roots_out_hard_ignored_and_now_ignored_entries() {
        // 装载期同口径清理:硬忽略(含墓碑)断根,用户级规则命中的活条目摘除,
        // 规则命中的墓碑保留。
        let dir = TempDir::new("purge-load");
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let folder =
            build_folder("f1", &root, dir.path(), IgnoreRuleset::from_lines(&["tmp/".to_string()])).unwrap();
        // 直接造库:keep(合法)、tmp/live(规则命中的活条目)、tmp/gone(规则命中的墓碑)、
        // .git/x(硬忽略,含墓碑两条)
        let seed = |path: &str, deleted: bool| {
            folder
                .index
                .save_entry(&StoredEntry {
                    path: path.to_string(),
                    version: std::collections::BTreeMap::from([(
                        "dev-local".to_string(),
                        if deleted { 2 } else { 1 },
                    )]),
                    size: 1,
                    deleted,
                    blocks: Vec::new(),
                    cdh: None,
                    clens: None,
                    mtime: None,
                    placeholder: false,
                })
                .unwrap();
        };
        seed("keep.txt", false);
        seed("tmp/live.o", false);
        seed("tmp/gone.o", true);
        seed(".git/x", false);
        seed(".git/y", true);

        folder.load_index().unwrap();
        let index_now = folder.local_index.borrow();
        assert!(index_now.contains_key("keep.txt"));
        assert!(!index_now.contains_key("tmp/live.o"), "规则命中的活条目装载即摘");
        assert!(
            index_now.get("tmp/gone.o").map(|e| e.deleted).unwrap_or(false),
            "规则命中的墓碑保留(删除传播载体)"
        );
        assert!(!index_now.contains_key(".git/x"), "硬忽略活条目断根");
        assert!(!index_now.contains_key(".git/y"), "硬忽略墓碑一并断根");
        drop(index_now);
        let db_rows = folder.index.list_entries().unwrap();
        assert!(db_rows.iter().all(|e| e.path != "tmp/live.o"));
        assert!(db_rows.iter().all(|e| e.path != ".git/x" && e.path != ".git/y"));
    }

    /* ---------------- 磁盘守卫 ---------------- */

    /// 取走一条接收端里的全部块请求(顺带清空,后续断言只看新帧)。
    fn count_block_requests(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<Outbound>,
    ) -> usize {
        let mut count = 0;
        while let Ok(frame) = rx.try_recv() {
            if matches!(frame, Outbound::BlockRequest(_)) {
                count += 1;
            }
        }
        count
    }

    #[test]
    fn disk_guard_blocks_absurd_incoming_index_without_requesting_blocks() {
        // 净需远超可用空间时必须整轮跳过接收:宁可推迟,也不要写到一半失败。
        // 1 PiB 是「盘肯定放不下」的确定性取值,不必读真实容量。
        let (_dir, mut folder, mut rxs) = folder_with_peers("disk-guard", false);
        let mut huge = empty_file_entry();
        huge.size = 1u64 << 50;
        huge.blocks = vec![syncx_core::blockstore::hash_block(b"x")];
        folder.peer(0).unwrap().on_peer_index(
            vec![huge],
            crate::peer::IndexMode::Delta,
            false,
        );
        folder.flush_outbound();

        assert!(
            folder.peer(0).unwrap().disk_blocked(),
            "净需超过可用空间 + 水位时必须拦下"
        );
        assert_eq!(
            count_block_requests(&mut rxs[0]),
            0,
            "被拦下的一轮不得请求任何块"
        );
        let mut drain = FolderDrain::default();
        let batches = folder.drain_events(&mut drain);
        assert!(batches.is_empty(), "没有落地就没有中转");
    }

    #[test]
    fn disk_guard_lets_smaller_index_through_after_blocked_round() {
        // 对端把体积改小(或盘变大)后,下一轮必须放行并真的开始收。
        let (_dir, mut folder, mut rxs) = folder_with_peers("disk-recover", false);
        let mut huge = empty_file_entry();
        huge.size = 1u64 << 50;
        huge.blocks = vec![syncx_core::blockstore::hash_block(b"x")];
        folder.peer(0).unwrap().on_peer_index(
            vec![huge],
            crate::peer::IndexMode::Delta,
            false,
        );
        folder.flush_outbound();
        assert!(folder.peer(0).unwrap().disk_blocked());
        assert_eq!(count_block_requests(&mut rxs[0]), 0);

        let mut small = empty_file_entry();
        small.size = 4;
        small.blocks = vec![syncx_core::blockstore::hash_block(b"abcd")];
        folder.peer(0).unwrap().on_peer_index(
            vec![small],
            crate::peer::IndexMode::Delta,
            false,
        );
        folder.flush_outbound();
        assert!(
            !folder.peer(0).unwrap().disk_blocked(),
            "体积回落后必须放行"
        );
        assert!(
            count_block_requests(&mut rxs[0]) > 0,
            "放行后应开始请求块"
        );
    }

    /* ---------------- drift 哨兵 ---------------- */

    #[test]
    fn declared_audit_reports_same_version_with_different_content() {
        // 版本向量相等而块哈希不同 —— 这正是「静默分叉」的形状:规划判 Equal,
        // 没有任何动作,不落盘也不记历史,只有哨兵能看见。
        let (_dir, mut folder, _rxs) = folder_with_peers("drift-declared", false);
        let mut local = empty_file_entry();
        local.size = 3;
        local.blocks = vec![syncx_core::blockstore::hash_block(b"abc")];
        folder.local_index.borrow_mut().insert(
            "a.txt".to_string(),
            StoredEntry::new(local.to_entry(), Some(1_700_000_000_000), false),
        );

        let mut remote = empty_file_entry();
        remote.size = 3;
        remote.blocks = vec![syncx_core::blockstore::hash_block(b"xyz")];
        let candidates = folder.peer(0).unwrap().on_peer_index(
            vec![remote],
            crate::peer::IndexMode::Delta,
            false,
        );
        assert_eq!(candidates.len(), 1, "同版本同路径应进入候选");
        folder.audit_declared(0, candidates);

        let drift: Vec<&SyncEvent> = folder
            .drift_events
            .iter()
            .filter(|e| e.action == crate::peer::SyncAction::Drift)
            .collect();
        assert_eq!(drift.len(), 1, "同版本不同内容必须检出");
        assert_eq!(drift[0].kind, Some("declared"));
        assert_eq!(drift[0].slot, Some(0));
        assert_eq!(drift[0].path, "a.txt");
        assert_eq!(drift[0].direction, "remote");
    }

    #[test]
    fn local_audit_reports_tampered_bytes_as_disk_drift() {
        use std::time::{Duration, SystemTime};

        let dir = TempDir::new("drift-local");
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), b"good").unwrap();
        let mut folder =
            build_folder("f1", &root, dir.path(), IgnoreRuleset::from_lines(&[])).unwrap();
        folder.scan("dev-local", &[]).unwrap();
        assert!(folder.drift_events.is_empty(), "内容一致时不该有检出");

        let mtime = folder
            .local_index
            .borrow()
            .get("a.txt")
            .and_then(|e| e.mtime)
            .expect("扫描应记下 mtime");
        // 原地篡改:同尺寸,并把 mtime 恢复成索引里的值 —— 否则 `is_unchanged` 判
        // stale,只会得到 unreadable(那是「索引过期」,不是漂移)。
        std::fs::write(root.join("a.txt"), b"evil").unwrap();
        {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(root.join("a.txt"))
                .unwrap();
            file.set_times(
                std::fs::FileTimes::new()
                    .set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(mtime as u64)),
            )
            .unwrap();
        }

        folder.local_audit_last_at = 0; // 本轮不被间隔挡住
        folder.maybe_run_local_audit();
        let disk: Vec<&SyncEvent> = folder
            .drift_events
            .iter()
            .filter(|e| e.kind == Some("disk"))
            .collect();
        assert_eq!(disk.len(), 1, "索引宣告的字节与盘上不符,必须检出");
        assert_eq!(disk[0].path, "a.txt");
        // 本地巡检没有对端:方向是 local,也不带 deviceId
        assert_eq!(disk[0].direction, "local");
        assert!(disk[0].device_id.is_empty());
    }
}
