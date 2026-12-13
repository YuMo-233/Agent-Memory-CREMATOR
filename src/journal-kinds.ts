/**
 * The mount's journal vocabulary, as one closed list (CRITIC-022 P3 #14).
 *
 * A journal line is the only evidence an operator has for what the mount did,
 * and every consumer reads it by a literal `kind`. While the kinds were bare
 * strings, a typo in one `journal('...')` call was a line no reader ever saw and
 * no compiler ever caught. The union below closes the vocabulary: `journal` in
 * `./plugin.ts` takes `RacoonsJournalKind`, so a misspelling is a compile error.
 *
 * ADR-0028 removed the judge pass, so the table loop has one caller (the bulk
 * prune) and its kinds are literal `prune-*` spellings; the `judge-*` and
 * gate-verdict kinds it wrote are gone with the seam that wrote them.
 *
 * This module has no imports on purpose: both the mount and the seams it hands
 * a `MountJournal` to need the type, and a leaf keeps those wires acyclic.
 */

/** Every kind this mount journals. */
export const CREMATOR_JOURNAL_KINDS = [
  // mount lifecycle
  'mounted', 'capabilities', 'telemetry',
  // a second apply of one durable root joined the live mount instead of being
  // refused (ISSUE-577; ADR-0075: two terminals on one folder must both work).
  // `status: 'reused'` and `scope: 'process'` name the join, `shares` counts the
  // holders (this one included), and the root rides as `storageRoot`/`storage`.
  // The joined apply's own options are not adopted by the live mount.
  'mount-shared',
  // this mount could not publish its record under the root's `mounts/` folder
  // (ISSUE-578): the folder or the record could not be written. The mount
  // still completes — a record is presence evidence, never an admission gate,
  // and `reason` names the failure. Other processes simply see one mount fewer.
  'mount-record-error',
  // a subagent's parent as `subagent/start` named it (ISSUE-1375, ADR-0140):
  // `sessionId` is the child, `parentSessionId` the session whose settings the
  // override inherits. `subagent/end` clears the pair without a line.
  'subagent-parent',
  // a session's clean ending released its open entry (ISSUE-377): the drain
  // flushed owed appends first, then the same per-entry release `close()` uses
  // closed the owned ledger and evicted the per-session maps. `reason` names
  // the host event that triggered it.
  'session-evicted',
  // step and turn boundaries
  'at-rest', 'at-rest-error', 'publish',
  // storage (ADR-0013)
  'storage-plan', 'storage-retry', 'storage-recovered', 'storage-unavailable',
  // the prune pass (ISSUE-022; ADR-0028: the ONE table ask left)
  // ISSUE-1279: `prune-seed` names `rawPrefix`, how many of the seed's messages
  // ride as the host's own records. The ask can claim main's prefix only while it
  // is above 0, so a leg can tell a claimed ask from a re-render; 0 says the fork
  // cannot claim and never says why (the gate is `hostMessages`).
  'prune-requested', 'prune-off', 'prune-unseeded', 'prune-plan', 'prune-seed',
  'prune-seed-refused', 'prune-send-refused', 'prune-skip', 'prune-table',
  // a unit a retention rule keeps out of the pass (ISSUE-519, ADR-0084
  // decision 3, ADR-0118): `reason` is `receipt-text-retained` for the product's
  // own receipt line, or `contained-in-live-result` with `containedInNodeId`
  // naming the longer live result whose bytes already carry this unit. A recall
  // answer is not kept by any rule now, so this line no longer carries its old
  // `recall-answer-retained` reason. The unit was never planned, so the pass
  // frees none of its bytes.
  'prune-retained',
  // the bulk prune's ask COST (ISSUE-178): one line per table send, answered or
  // refused, carrying the host's `usage` reading. ISSUE-792: the answered line
  // also records the reply's shape — `replyHead` and `replyTail`
  // (160 characters each), `replyChars`, `replyLines` and one `replyShape` word
  // — so an unreadable ask can be named instead of guessed. Additive: the
  // `prune-table` line keeps its meaning and an old journal still parses. An
  // absent `usage` field means the host claimed nothing, never a zero reading.
  // ADR-0081: a `per-kind` pass's `prune-table` and `prune-ask` lines ADD `turn`
  // (the pass's send ordinal) and `kinds` (the unit kinds that send asked). No
  // new kind exists for the split: a send is still one table and one cost
  // reading. The loop's single-turn path writes neither field; the correction
  // states both (`kinds: ['all']`) because it is a send too.
  'prune-ask',
  // the pass's ONE correction turn (ISSUE-113): one line per correction turn
  // actually sent, naming the rows it re-asked, the reason per index and how
  // many it recovered. A pass whose first answer was clean writes no such line.
  'prune-correction',
  'prune-verdict', 'prune-recorded', 'prune-threshold', 'prune-error',
  // ADR-0130: one line per session naming the two fallback numbers a pass reads
  // while the host window is unknown — `t1BarTokens` for the tier-1 growth fire
  // and `escalationTokens` for the post-pass reading that arms the fold.
  'prune-window-fallback',
  // ADR-0131: one line per decision row the pass read and did not apply.
  // `prune-verdict-kept` names a row whose answer keeps its unit whole — a
  // `keeplines` that names every line is a keep — so nothing is removed for it
  // and nothing is refused. `prune-verdict-ignored` names a row the pass turned
  // into no removal; nothing is removed for it either and `reason` says why
  // (`no-removal`). Both carry `unitId`, `action` and the pass `round`, and
  // every other row of the same answer applies as it stands.
  'prune-verdict-kept', 'prune-verdict-ignored',
  // a verdict on a scope unit (ADR-0079): the row was judged, but its bytes live
  // in a tool-call argument string or an assistant message dsh refuses to
  // rewrite, so nothing was applied. One line per answered verdict, naming the
  // `unitId`, its `unitKind` (`kind` is the record's own discriminator), the
  // `action` and the pass `round`. No receipt, recall id or ledger row exists
  // for one: nothing left the context to restore.
  'prune-withheld',
  // the stored rebuild's nine lines (ADR-0085, ISSUE-1282). One firing
  // of the `agent/request` listener journals what the batch did: `rebuild-applied`
  // after a block landed, carrying `lastSeqBeforeBlock` (the fork point, one
  // below the log length at entry) and the block's last `seq`; `rebuild-withheld`, one line
  // per verdict the block leaves out, naming the `unitId`, its `unitKind`
  // (`kind` is the record's own discriminator), the `action` and the `reason`;
  // `rebuild-refused` when no plan was written at all, naming the `reason` and,
  // when the begin row stays open for the repair, `stage: 'begin'` or
  // `stage: 'finish'`;
  // `rebuild-skipped` when the firing wrote nothing by rule (`reason` names it);
  // `rebuild-no-plan` when the answers left nothing to plan, so no block was
  // attempted at all: `withheld` counts the `rebuild-withheld` lines this firing
  // wrote and `kinds` names the unit kinds that left no plan (ISSUE-1282);
  // `rebuild-repaired` and `rebuild-abandoned` are the repair's two outcomes
  // (ISSUE-689, ISSUE-690); `rebuild-hook-missing` names a step that opened and
  // sent nothing to the listener (ISSUE-694); `rebuild-request-failed` names a
  // failed request a block prepared, carrying `lastSeqBeforeBlock` and the
  // failure `code`, and appends nothing.
  'rebuild-applied', 'rebuild-withheld', 'rebuild-refused', 'rebuild-skipped',
  'rebuild-no-plan', 'rebuild-repaired', 'rebuild-abandoned', 'rebuild-hook-missing',
  'rebuild-request-failed',
  // ISSUE-1376: a fold that landed spent the batch the forced tier-1 pass of the
  // same boundary left in the hand-off. The fold's one replacement covers the
  // span those verdicts stood in, so the block they planned would replace the
  // fold's own row and copy every row after it back as a new node. One line per
  // fold that had a batch to spend, naming `verdicts` and `removedUnits`; the
  // map entry and the durable fact both go, so a reopen cannot re-arm it.
  'rebuild-fold-spent',
  // the open's backfill of the engine's `prepared` row (ISSUE-817). A block
  // that landed before ISSUE-812 left its applied intent with the ledger's bare
  // row only, and every later pass stood down as `recovery-pending`.
  // `rebuild-engine-row-backfilled`: one line per block whose row the open
  // wrote; `intentId` and `boundarySeq` name the block. Nothing is journaled
  // for a row the ledger already holds. `rebuild-engine-row-backfill-failed`:
  // a row the open could not read the ledger for or could not write, naming
  // the block and the failure `message`; the session opens as it was and the
  // next open tries again.
  'rebuild-engine-row-backfilled', 'rebuild-engine-row-backfill-failed',
  // `prune-round-error`: a durable round/latch/queue write failed (the
  // in-memory fact still serves this process) or was refused because a
  // transient read failure would have republished a merged empty document over
  // intact facts (ISSUE-499; `refused: true`, `fact`, `reason`). Reads name a
  // refused document or record the same way before failing open.
  'prune-round-error', 'prune-round-resumed',
  // the depth latch's state came back from the round file on remount
  // (ISSUE-336): one line naming the restored post-pass baseline
  'prune-trigger-resumed',
  'prune-apply', 'prune-apply-error', 'prune-apply-skipped',
  // the host's own compaction, observed never touched (ISSUE-029)
  'native-compaction',
  // per-request token accounting (G8, ISSUE-045 D1): a reconciled reading, and
  // an `assistant/message` step that carried no usage row at all
  'usage-reconciled', 'usage-missing',
  // the manual forget tool's apply leg (G1, ISSUE-045 D2): one line per request
  // the mount drained at a boundary, and one for a drain that threw. A thrown
  // process applied nothing, so the request is re-queued and its durable record
  // stands: the `forget-error` row carries `requeued: true` (ISSUE-523 item 3).
  'forget', 'forget-error',
  // a boundary's flush of committed-but-unpublished append applications
  // (ISSUE-342) threw: `pending` counts the requests still queued for the next
  // boundary's retry, and `message` is the host append's own error. A PERMANENT
  // failure is set aside instead of stalling the queue (ISSUE-523 item 2):
  // `permanent: true`, `code` names it, `intentId` names the request, and
  // `pending` counts what remains behind it.
  'append-publish-failed',
  // the durable pending-append intent (ISSUE-374) could not be written: the
  // in-memory queue still flushes this process, only the restart durability
  // is lost. `pending` counts the records the write carried; `message` names
  // the storage error. Fail-open, like every other mount seam.
  'append-persist-error',
  // an invalid fixed `judgeRoute` (ISSUE-427): one line at mount naming the
  // field whose runtime type was not a string. The pass and both ask lanes
  // then run as if no route were configured, never as if one were guessed.
  'route-invalid',
  // the native status card could not be opened or closed (ISSUE-429). `phase`
  // is `open` or `close`, `commandId` pairs the attempt, `cardKind` names the
  // outcome the close tried to write, and `message` is the host seam's own
  // error. The ask still runs and settles: the card is presentation, never a
  // product outcome.
  'ask-card-error',
  // the host refused the tool registration at mount (ISSUE-443). Registration
  // is all-or-nothing, so `registered` is 0 and `offered` names the inventory
  // the mount tried to advertise; `message` is the host `register` error. The
  // apply still completes (fail-open): a mount with no tools is a named state,
  // never silent.
  'tool-registration-error',
  // the tool outcome when registration did NOT throw (ISSUE-454 / ISSUE-1450):
  // status is pending, registered or absent; registered counts the tools
  // advertised (0 before registration or when absent), and offered names the
  // inventory. A cold mount may write pending then registered when Cordis supplies
  // the optional service; a context without injection reports absent with
  // reason: 'no-tools-service'.
  'tool-registration',
  // a pending-append intent this session's round file carries is malformed
  // (ISSUE-430): on a fresh process the corrupt record is dropped fail-open,
  // and this line names the position and the defect instead of reading as an
  // empty queue.
  'pending-append-corrupt',
  // the install boundary (ISSUE-414): one line per mount of a durable session,
  // naming the mount generation and whether this mount recorded the first one
  // (`fresh: true`) or resumed state this session already owned. A fresh mount
  // over a session with pre-install history records that history as the
  // session's inherited set; the set is fork/clone identity evidence, never an
  // eligibility gate, so a later pass tables and removes those results exactly
  // like one the mount observed land. The count of recorded node ids rides
  // beside the line.
  'install-boundary',
  // a durable mount-state write (install identity, pending forgets, receipts)
  // failed: the in-memory state still serves this process, only its restart
  // durability is lost. Fail-open, like every other mount seam. ISSUE-499: a
  // read this build could not trust is named the same way — `refused: true`,
  // the `fact` and its `reason`; a writer then refuses to republish a merged
  // empty document over the facts it could not read. A malformed record inside
  // a readable document is named here too, before the read fails open.
  'mount-state-error',
  // the durable install identity could not be written (ISSUE-439). The mount
  // never journals a boundary it did not record: `state` names the boundary the
  // failed write was for, and the next boundary retries the same identity until
  // it lands (ADR-0065).
  'install-persist-error',
  // a mount with no readable install record classified itself `restart`
  // instead of `inherited` on ledger evidence (ISSUE-460). `reason` says which
  // evidence: `ledger-rows` when this session's own rows were read (a fork's
  // copied rows carry the parent's id and do not count), `ledger-unreadable`
  // when the read itself failed (ISSUE-573) — the mount cannot prove absence,
  // so it keeps recovery on and promotes nothing. Either way `source` names
  // where the inherited set came from (`preinstall-record` when the mount's own
  // durable proof answers, `surface-unsafe` when no proof exists and the
  // surface's results are recorded by name), and `preInstall` counts that set
  // (ISSUE-477).
  'install-fallback',
  // a fork mount dropped the parent's owed durable work from the child's copy
  // (ISSUE-437): `parentSessionId` names the session the copied state belongs
  // to, and `forgets`/`appends` count the facts cleared, with `round`/`latch`
  // naming the parent's header facts when one was dropped. Skipping a durable
  // fact is not removing it, and a later child mount would replay it as its own.
  'fork-state-dropped',
  /** ISSUE-1349 / ADR-0134: a fork with no parent state starts cold (baseline at its first reading). */
  'fork-baseline-pending',
  // a fork's clear of an inherited fact failed (ISSUE-456): `file` names the
  // sibling file (`mount-state.json` for a forget, `prune-round.json` for an
  // append), `fact` names the inherited fact and `count` how many copies
  // remain. The drop line never claims a fact whose write
  // returned false, and the fork keeps the parent's install identity so the
  // next mount re-forks and retries.
  'fork-clear-failed',
  // a fork mount still owed the parent's fact clear (ISSUE-478): the durable
  // preinstall record carries `pendingClear`, the withheld install identity is
  // not the marker, and `ids` counts the pre-install set the fork keeps so a
  // child's own results are never reclassified as inherited history.
  'fork-clear-pending',
  // the durable preinstall record could not be written (ISSUE-477/ISSUE-478):
  // `preInstall` counts the ids it carried and `pendingClear` says whether it
  // was the fork's pending-clear marker. Fail-open: the in-memory state still
  // serves this process, only the proof across a restart is lost.
  'preinstall-persist-error',
  // a queued manual forget came back from the durable mount state on mount
  // (ISSUE-417): `count` names how many were re-queued for the boundary drain.
  'forget-recovered',
  // the durable pending-forget write failed (ISSUE-417). The mount refuses the
  // tool's "scheduled" answer rather than promise an unload-durable removal;
  // `message` names the storage error.
  'forget-persist-error',
  // applied receipts came back from the durable mount state on mount
  // (ISSUE-417): a prepared ledger row the previous process landed can now be
  // resolved by the port's `lookupReceipt` instead of blocking recovery.
  'receipts-resumed',
  // ADR-0064 decision 2 (ISSUE-956): the open seeded the durable receipts and
  // this session's own prepared row still has no provable receipt, so it was
  // closed exactly once with a durable `abandoned` row before the first pass.
  // `intentId` names the row and `reason` is `no-durable-receipt`. A row a
  // later pass writes is never settled in-process, and a second open writes
  // nothing more.
  'intent-abandoned',
  // ADR-0064 / ISSUE-956: the settle step found a prepared row named by an OPEN
  // stored-rebuild begin row, so it left the intent to that lane's own repair
  // (`rebuild-applied` or `rebuild-abandoned`). `intentId` names the row and
  // `reason` is `rebuild-begin-open`. One line per skipped row per open; a row
  // the repair already finished is never skipped because it is finished first.
  'intent-settle-skipped',
  // ADR-0064 (ISSUE-956): the settle step's ledger read or `abandoned` append
  // threw. Nothing is half-applied: the prepared row stands as it was and the
  // next open retries the step. `fact` names `prepared-read` or
  // `abandoned-write`, `intentId` the row when its append failed, and
  // `message` the ledger's own error.
  'prepared-settle-error',
  // ISSUE-423: a host compaction landed while an ask/apply window was open, so
  // the depth latch was NOT re-armed mid-flight. `phase` and `generation` name
  // the compaction; `window` names the open lane (`prune`; ISSUE-501). The
  // window's end re-arms the latch once no apply is running (ADR-0050's
  // native-compaction backstop).
  'native-compaction-deferred',
  // ISSUE-432: the live host route changed under this session id, so the
  // per-entry floor was re-derived and stamped with its provider/model. `from`
  // and `to` name the old and new route/floor; `window` names what is not
  // model-derived (a mount option) instead of pretending it refreshed.
  'model-refresh',
  // ISSUE-606: no main request has been observed yet (a restarted mount), so the
  // seed's tool list came from the host's logged request header instead of a
  // capture; `tools` counts them (`0` when the header states none — ADR-0077)
  // and `promptNode` records whether surface node 0 was a `system/message`. With
  // `reason` instead, that fallback was refused by name (`no-header`,
  // `header-threw`, `malformed-tools`) and the ask keeps its `no-seed`.
  'seed-prefix',
  // the routed model's context window (ADR-0071, ADR-0072): `window-resolved`
  // names the route and the source when the host model-info seam answers;
  // `window-unresolved` names why a route's lookup produced no window, once per
  // route and session; `model-switch` names a route change that re-armed the
  // depth latch without forcing a pass.
  // ISSUE-1377: `window-changed` names a route whose declared context window
  // moved under a live mount (the one refresh path at the boundary), and
  // `baseline-window-changed` names a restored baseline re-armed because the
  // window or model it was measured under is not the one this mount runs.
  'window-changed', 'baseline-window-changed',
  // ISSUE-1375 / ADR-0140: a per-model T1 size above the window was refused
  // and dropped; the entry's other fields stay in force.
  'model-settings-refused',
  'window-resolved', 'window-unresolved', 'window-changed',
  'model-switch',
  // tiered compaction (ADR-0095): T2 deterministic fold and T3 checkpoint
  // summary applied or skipped, plus T3 ask cost accounting for token-alarm.
  // ISSUE-1327: a `t3-summary-skipped` row with `reason`
  // `incomplete-projection` names the prefix `missingSeqs` the host could not
  // project, so no summary is asked and no span is spliced.
  // ADR-0099: `tier-hijack` records the prepended pre-step's prediction of the
  // host's own compaction (`source` names the host meter or the mount's
  // fallback reading, `reading`/`threshold` the numbers, `postFoldTokens` the
  // queued tier-2 fold's dry depth, `t3SoftLine` the first reading over the
  // tier-3 share, `decision` `write-t2` or `run-t3`, and `escalation` `t3-line`
  // on the decision-10 rung that abandons the fold for tier 3), and
  // `tier-hijack-fallback` records the one session state where the hijack
  // moment could not be detected, naming `reason`; the host's compaction then
  // runs on its own.
  // ADR-0129 decision 5: a `t2-folded` row carries the count of the folded chat
  // taken at once — `foldCount`, `foldCountChars` by kind and `foldCountSource`
  // `kept-rows`, or `foldCountReason` when none could be taken; `foldCountLine`,
  // `foldCountBand` and `foldCountVerdict` (`over`, `within-band`, `under`,
  // `unavailable`, `no-line`); `tier3Decision` (`runs-in-hijack` or
  // `next-billed-reading`); and the host probe's cross-check `hostCount`,
  // `hostCountSource` and `hostCountReason`. A `tier-hijack` row with `tier` `t3`
  // and `reason` `fold-count-over-line` names the summary that count bought in
  // the same hijack.
  // ISSUE-1181 D2: `tier-probe-fallback` records every boundary whose host
  // compaction probe threw and fell back to the mount's point. It names the
  // `source` (`fallback`), the `reason`, the local `estimatedTokens` and the
  // `window`. Unlike `tier-hijack-fallback` it is written even when no hijack
  // follows, so a boundary that never queues tier 2 still leaves a trace.
  't2-folded', 't2-fold-skipped',
  't3-summarized', 't3-summary-skipped', 't3-compact-ask',
  'tier-hijack', 'tier-hijack-fallback', 'tier-probe-fallback',
  // ADR-0099 R-B/R-C: the two host-side checks the hijack runs before it acts.
  // `tier-hijack-lock` names an unmatched `compaction/start` the host still
  // holds (`seq` the marker, a manual compaction in flight or a killed one);
  // the queue stays queued and the host's own compaction runs as today.
  // `tier-hijack-prune` names the host's deterministic tool-result prune step:
  // `decision` `stand-down` when the re-measured depth is under the host
  // threshold, `proceed` when it is not, and `reason` a pruner that threw
  // (the hijack then proceeds on its prior prediction).
  'tier-hijack-lock', 'tier-hijack-prune',
  // ADR-0100: the forced tier-1 pass the hijack runs before its dry fold or
  // tier-3 run. `reason` is `hijack-forced` (the pass did not cross the bar),
  // `outcome` the pass's own `finished`/`failed` status, `removed` its applied
  // removal count on a finished pass, `code`/`message` its named failure, and
  // `postPassReading` the fresh host reading a finished pass leaves the fold
  // (null when the pass failed and the pre-pass reading stands).
  'tier-hijack-t1',
  // ISSUE-1372 / ADR-0133: a host point that was due while the chain's own
  // gate was closed. `reason` names the one condition that refused it
  // (`manual-request`, `cremate-command-step`, `pass-running`,
  // `step-already-spliced`, `t3-retained-prefix-above-host-point`,
  // `window-unknown`, `automatic-trigger-off`, `tiered-compaction-off`);
  // `reading`, `threshold` and `source` are the probe's own answer; `window`,
  // `windowSource`, `provider` and `model` name the window in force. A route
  // whose model info names no window writes one `window-unknown` record.
  'tier-hijack-off',
  // ADR-0122: the popover's two manual items. One row per press: `item` is
  // the label (`T1 cremate now` or `T2 cremate now`), `tier` the rung it ran,
  // `decision` `write-t2` or `skip`, plus the `reading`, the tier `softLine`,
  // `postFoldTokens` the dry depth, and `queued` (a queued tier 2 stood and
  // was spent). The manual tier-2 pass writes this row in place of
  // `tier-hijack`, which records the host's own point, not a person's click.
  'cremate-command',
  // the host web server refused a mount's route registration (ISSUE-958):
  // `route` names the path and `reason` the registrar's own error. The mount
  // continues without that route (fail-open), but a collision is named once
  // instead of silently disabling the counter and the policy dock.
  'route-registration-error',
] as const;

/** One journal record's kind. */
export type RacoonsJournalKind = (typeof CREMATOR_JOURNAL_KINDS)[number];

/** One journal call: a kind from the closed list plus its fields. */
export type MountJournal = (kind: RacoonsJournalKind, fields: Record<string, unknown>) => void;
