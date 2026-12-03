# ADR-0022: The drift sentinel samples and reports; it never repairs

## Status

Accepted. v1 of the ROADMAP item 「抽样审计(drift 哨兵)」. It rests on ADR-0002 (version vectors are
the conflict primitive) and is deliberately shaped so it works on a mixed-version fleet (ADR-0018)
without a wire change. Amended 2026-09-30 (still within v1, no wire change): the disk check moved
off the peer round onto the scan clock — see 「The two checks run in different rounds」. Amended
2026-12-03 (reporting surface only, still no repair): findings are also recorded as `drift`
events in sync history and surfaced through a dedicated UI entry — see Consequences.

## Context

`compareFileState` decides `'equal'` from the **version vectors alone** (`src/index.ts:45-64` →
`compareVersions`, which compares per-device counters), and `planPath` returns `undefined` for
`'equal'` (`src/plan.ts:19-21`). So two declarations that carry the same version but different
bytes produce no action, no history record and no log line. The protocol has no second thing that
notices: once the vectors agree, the block hashes riding in the same index message are simply never
compared.

That gap is not hypothetical. The receive-claim ledger exists because of a case that lived in it —
two pipelines landing the same path, the second overwriting a local edit made during the window,
recorded as 「事后两侧索引一致、扫描无感 = 静默永久分叉」 (`src/peer.ts:185-193`). The echo-loop
incident (`src/plan.ts:58-66`) is the same shape one level up: hours of divergence with nothing
printed anywhere, because every individual step was "correct".

Making that class visible costs a periodic comparison of what each side *declares* against what is
actually on disk. Deciding **how much** to do with a detection is where the real trade lives, so it
gets written down.

## Decision

**Two checks, one candidate set, zero new frames** (`src/drift.ts`):

- **A — declaration vs declaration**: for pairs the round judged `equal`, compare `size`, then the
  hash lists — `cdh`/`clens` when both sides carry a usable CDC view, else `blocks`. No IO, no
  traffic: the peer's declarations are already in hand inside `onPeerIndex`.
- **B — declaration vs disk**: `executor.verifySampledSlots` reads *one slot* per sampled path and
  hashes it, using the same `slotLayout` `beginReceive` writes through, so the position verified and
  the position written cannot disagree with each other.

**Only `equal` pairs are candidates.** A path that is `local-newer`, `remote-newer` or `conflict`
has content disagreeing as part of its normal job; the next round converges it or files a conflict
copy. Calling that drift would print a false alarm for every in-flight change, and a sentinel that
cries wolf gets muted.

**Sampling is a deterministic stride, and the slot is hashed from (path, round).** Not random:
rotation coverage has to be assertable (`strideSample`, `pickSlot`, `test/drift.test.ts`), and random
picks re-audit the same few files on small sets while proving nothing on large ones. Not slot 0
either: a fixed slot only ever reads the head of the file, which is exactly the shape that hides an
offset-arithmetic bug — ADR-0021 records the "3-arg `writeSync` writes every block to the file
start" mistake, and under a fixed slot 0 that bug looks perfectly healthy.

**Cost ceiling: one slot read per sampled path** (default 8 per round **per folder**), independent
of folder size — 8 reads and 8 sha256. A slot is `BLOCK_SIZE` (1 MiB) on the fixed view but up to
`CDC_MAX_CHUNK` (4 MiB) on the content-defined view, which is what an audit between two
CDC-carrying sides uses, so a round reads ~8 MB typically and 32 MB in the worst case. All of those
reads live in the **local** round; the peer round reads nothing (below), so the per-interval budget
is the same one v1 had, spent where it now buys coverage that does not depend on a peer.
Knobs are environment-only —
`SYNCX_DRIFT_SAMPLE_N` (0 = off, both rounds together), `SYNCX_DRIFT_INTERVAL_MS` (30 min) — read
when the pipeline is built / the manager is constructed rather than as module constants so a test
can drive them.
They are not in `config.json` on purpose: a config key implies UI, migration and a user decision,
and this is a diagnostic that should never need touching.

**The two checks run in different rounds.** Not a detail of scheduling — it follows from where each
check's inputs live. A can only be computed the moment an index arrives: nothing persists a
per-peer index (`onPeerIndex` builds a request-local Map and drops it), so outside that message
there is no second declaration set to compare against. B needs nothing from a peer (`blocks` is a
required field of the local entry, `cdh`/`clens` are the same file's other view, and the bytes are
on this disk), so it is not tied to that message at all and runs at the tail of the folder's scan
pass (`runLocalAudit` via `runLocalAuditPass`, `sessionManager.scanOnce`) — the heartbeat that
already carries pause, schedule, folder-identity and disk-guard gates.

Splitting them buys two things v1 could not have:

- **Coverage.** On the peer-triggered schedule, a disk with no index traffic is never verified:
  a peer offline for weeks, a folder quiet enough that nothing changes, and — structurally — a
  blind (e2e) peer's folder, where the peer round returns before auditing anything. B follows the
  clock instead, so the local lie ("my index advertises a block my disk no longer holds") is
  checked on every folder that is being scanned, peers or not.
- **Zero cost on the wire-triggered path.** A is pure comparison of bytes already in hand, so the
  peer round can now run on *every* index exchange rather than sharing one interval budget with a
  disk read.

The peer round keeps its idle gate (`pending`/`serving` empty), but its reason changed: it no
longer protects the disk from contention (there is no IO left to contend with). With transfers in
flight the two sides' declarations are mid-convergence, and a mismatch there is a timing artifact —
false alarms are the sentinel's costliest failure, so the round waits for the connection to settle.

**The throttle state belongs to the folder, not to the connection** (`SyncPeerDeps.driftState`, one
object per `FolderState`, same reasoning as the receive-claim ledger in ADR-0021). A device pair runs
up to two connections, each with its own `SyncPeer`, and every one of them audits *the same local
index against the same disk*. Keeping `{ lastAt, round }` per connection made both halves of the
design wrong in a way only a real two-daemon run shows (`bench/drift-smoke-bench.mjs`, 2026-09-30):
one finding printed once per live connection — nine identical audit lines for three corrupted files —
and `round` restarted at 1 on every reconnect, which pins `pickSlot(path, round)` to the same slot
forever, i.e. the rotation that keeps an offset bug from hiding (above) silently stops happening.
Callers that pass no state (old callers, unit tests) keep the per-connection behaviour. What this costs
in per-peer coverage is recorded under Consequences.

**The local round keeps its own `{ lastAt, round }`** (`FolderState.localAuditState`), deliberately
not shared with the peer round's. They are two independent clocks: sharing one `lastAt` would let
whichever round fires first starve the other for the whole interval — visible in the log as
"only `peer=<dev>` lines, never a `peer=local` one" — and sharing `round` would couple the slot
rotation of the disk verification to unrelated index traffic.

**Report only. This is the load-bearing decision.** A detection produces a log line and nothing
else:

```
audit folder=<id> peer=<dev|local> round=<n> candidates=<c> sampled=<s> declared=<a> disk=<b> unreadable=<u>
drift folder=<id> peer=<dev|local> disk <path> slot=<i>: slot[i] declared abcd1234… != on disk ff00ee11…
```

`peer=local` is the local round: `declared` is always 0 there (no second device to disagree with),
and `disk` is always 0 on a peer round (no disk is read). Two counters, one line shape — the same
`grep` and the same judgement read both.

Repair is refused for v1 for three reasons:

1. **Fixing means choosing a winner, and the choice is the one fact a detection does not supply.**
   Check A says two devices disagree about bytes while both believe their own index; nothing in the
   evidence ranks the two copies. Check B says the local index lies about local disk — and the
   honest repair there ("re-index from disk") is a scan, which is not a sentinel's business and
   would run anyway on the next real change.
2. **The plausible-looking safe subset is not safe.** "Convert it to a conflict" stays inside the
   existing vocabulary, but conflict resolution is *also* version-based, so forcing it means
   bumping our own version — asserting authority over bytes we may not have. If the local index is
   the liar, that assertion pushes the wrong content to every device that trusts us, turning one
   bad copy into a fleet-wide one. The write this destroys user data is the one made on a guess.
3. **We do not yet know which side is usually wrong.** Until a detection sample exists, a repair is
   a guess with unrecoverable consequences; a log line is a guess with a grep. The first real
   findings decide what the fix should be — that is the precondition for revisiting this, not a
   timer.

**`unreadable` is a first-class verdict, never counted as drift**: file absent, path rejected, CDC
view incomplete, slot out of range, and — the one that actually bites — *the local index is known
stale for that path*. That last judgment reuses `isUnchanged` (`src/scanner.ts:22`), the scanner's
own hash-free fast-path predicate, rather than re-deriving it: one answer in the codebase to "does
this entry still represent this disk". `verifySampledSlots` never throws; a sample it cannot read is
a sample it did not check.

## Consequences

- **A round with nothing to audit still reports.** `candidates=0 sampled=0` is printed anyway,
  because "no drift" and "the sentinel never ran" must not be the same log. The counters are the
  negative control for the whole feature.
- **The report is now in history and the UI, but repair is still refused.** A real finding
  (`declared` / `disk`, never `unreadable`) is appended to the folder's sync history as a `drift`
  action with `kind`, `slot` and the hash evidence in `detail`. The 「漂移审计」 entry in the folder
  rail opens the global history filtered to that action, so a detection survives restarts and
  retention rotation like any other history row. It still does not go through `folderErrors`: that
  channel holds one slot per folder and a clean scan clears it, so a finding raised once per half
  hour would flash and vanish. `drift` rows are excluded from the weekly report because an audit
  finding is not a file change. Rows are deduplicated against the **immediately preceding round** by
  a `kind|path|slot|detail` fingerprint: an unrepaired divergence is re-sampled every round, and
  without this one bad block would add ~48 rows a day and bury the new event it is supposed to
  announce. Only the preceding round is remembered — a bounded window, deliberately not a durable
  ledger — so a finding that leaves the sample rotation and is hit again later is recorded again.
  The decision against auto-repair (above) is untouched.
- **A narrow false-positive window is accepted**: a local save landing within `MTIME_TOLERANCE_MS`
  (2 s) of the stat that produced the entry, same size, can raise one `disk` line that the next scan
  resolves on its own. Tightening it to a strict `mtime >` comparison would disable check B entirely
  on FAT/exFAT shares, where every re-stat reads up to 2 s newer than the recorded value.
- **Check A does not run for blind (e2e) peers**: `onPeerIndex` returns before any of this when
  `e2eKey` is set (`src/peer.ts:1047`), which is correct — a blind peer declares ciphertext-view
  hashes, and comparing those against the plaintext disk would report every path as drift. Check B
  is unaffected and is now the *only* thing auditing such a folder: it never looks at a peer.
- **Folder-level gating means one peer per interval, not every peer.** `{ lastAt, round }` is shared by
  *all* SyncPeers in the folder, so the first device to exchange an index after the interval fires the
  round and the rest are skipped until the next one. That now only limits check A, which compares
  against *that peer's* declarations; in a folder of three or more devices the quiet ones are audited
  less often than `(N/8) × interval` suggests. Check B moved off this schedule entirely (it is on
  `localAuditState`), so the disk side no longer inherits the gap. Keying the state per
  `remoteDeviceId` would restore per-peer coverage and still dedupe (the duplicate reports came from
  one device's two connections); it is the follow-up if that ever matters, and it is not taken now
  because the folder-level object is what the bench verified end to end, and no detection sample yet
  turns on *which* peer triggered.
- **The two rounds can disagree about the same path, and that is the design:** the local round
  reports "my disk does not match my own declaration", the peer round reports "your declaration does
  not match mine". A folder where only one of the two is red is information — e.g. a disk-only
  corruption is *invisible* to the peer round (both sides still declare the same, stale hashes)
  until the liar's next scan rewrites its own entry.
- **Coverage is a rotation, not a guarantee**: at 8 paths per round, a file is audited about once
  per `(N/8) × interval`. Three cases stay invisible by design: a path never sampled in the window,
  a fork where both devices' disks agree with their own declarations *and* the declarations are
  identical (nothing disagrees — only an out-of-band comparison to a known-good copy would catch
  it), and anything a blind peer holds.
- **Mixed-version fleet support is a property of the design, not an add-on**: check A reads the
  declarations old peers already send, so the sentinel works from the upgraded side alone. Nothing
  announces it and nothing can disagree about it.
- Deferred, and blocked on the first real detection rather than on a date: repair policy, a
  sampling-rate knob in config, and cross-checking a third device. The UI/history surface was
  added on 2026-12-03 without changing the sampling or repair decisions.
- **Two implementations, same two rounds** (as of 2026-12-03): Node in `src/drift.ts` with the
  peer round in `src/peer.ts` and the local pass in `src/session-manager.ts`; MoonBit in
  `moonbit/daemon/drift.mbt` with the same split (`execute_plan` tail / `do_scan` tail) and the same
  history rows. They do not share a sampling RNG or a slot hash — rounds are per-process, so only
  *what* is reported (and the `kind|path|slot|detail` fingerprint shape) has to agree. Rust has
  neither check yet.
