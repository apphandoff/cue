//! `.cue/space.sqlite` (00 space anatomy): the canonical log (append-only, hash-chained, WAL),
//! the `runs` table (every Run FSM transition is written before its side effects, 03 §10),
//! gates (no timeout, survive restarts, 03 §12), verb transaction records (idempotency per
//! `call_id` and the source of orphan repair, 03 §10.1) and beat lineage (04 §6).
//!
//! Several processes write it: the app (run states, provider deltas) and the stdio MCP server
//! an ACP agent spawned (tool calls and results). Appends take SQLite's write lock with
//! `BEGIN IMMEDIATE`, read the last row's hash and insert in one transaction, so the chain
//! stays linear whoever writes.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use cue_contracts::ids::{BeatId, CallId, GateId, RunId, Seq};
use cue_contracts::log::{GENESIS, LogEvent, LogKind, TxRecord};
use cue_contracts::run::{Gate, GateAnswer, RunState};
use cue_contracts::traits::LineageKind;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::HarnessError;

const SCHEMA: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS events(
    seq INTEGER PRIMARY KEY, run TEXT, ts_ms INTEGER NOT NULL, kind TEXT NOT NULL,
    payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'the canonical log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'the canonical log is append-only'); END;
CREATE TABLE IF NOT EXISTS runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT, state TEXT NOT NULL, json TEXT NOT NULL, seq INTEGER, ts_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gates(
    id TEXT PRIMARY KEY, run TEXT NOT NULL, json TEXT NOT NULL, answer TEXT, created_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tx(
    call TEXT PRIMARY KEY, verb TEXT NOT NULL, applied INTEGER NOT NULL, diff TEXT, result TEXT NOT NULL, ts_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS beat_lineage(
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_beat TEXT NOT NULL, to_json TEXT NOT NULL, cut_version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
";

fn e(err: impl std::fmt::Display) -> HarnessError {
    HarnessError::Storage(err.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn kind_name(k: &LogKind) -> String {
    serde_json::to_value(k)
        .ok()
        .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(str::to_owned))
        .unwrap_or_default()
}

/// One space's database.
pub struct SpaceDb {
    conn: Mutex<Connection>,
}

impl std::fmt::Debug for SpaceDb {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SpaceDb").finish_non_exhaustive()
    }
}

impl SpaceDb {
    pub fn open(path: &Path) -> Result<SpaceDb, HarnessError> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).map_err(e)?;
        }
        let conn = Connection::open(path).map_err(e)?;
        conn.busy_timeout(std::time::Duration::from_secs(30)).map_err(e)?;
        // the app, the run driver and an agent's MCP server share this file: readers never block the writer
        conn.pragma_update(None, "journal_mode", "WAL").map_err(e)?;
        conn.execute_batch(SCHEMA).map_err(e)?;
        Ok(SpaceDb { conn: Mutex::new(conn) })
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, HarnessError> {
        self.conn.lock().map_err(|_| e("space db lock poisoned"))
    }

    // ── the canonical log ─────────────────────────────────────────────────────────────────

    /// Append one event, linking the chain. Returns the stored row.
    pub fn append(&self, run: Option<&RunId>, payload: LogKind) -> Result<LogEvent, HarnessError> {
        self.append_all(run, vec![payload]).map(|mut v| v.remove(0))
    }

    /// Append several events atomically (one write lock, contiguous seqs).
    pub fn append_all(&self, run: Option<&RunId>, payloads: Vec<LogKind>) -> Result<Vec<LogEvent>, HarnessError> {
        let mut c = self.conn()?;
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(e)?;
        let last: Option<(i64, String)> = tx
            .query_row("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(e)?;
        let (mut seq, mut prev) = last.map_or((0u64, GENESIS.to_owned()), |(s, h)| (s as u64, h));
        let mut out = Vec::with_capacity(payloads.len());
        for payload in payloads {
            seq += 1;
            let ev = LogEvent { seq: Seq(seq), run: run.cloned(), ts_ms: now_ms(), payload, prev_hash: prev.clone() };
            let hash = ev.hash();
            tx.execute(
                "INSERT INTO events(seq, run, ts_ms, kind, payload, prev_hash, hash) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    seq as i64,
                    ev.run.as_ref().map(|r| r.as_str().to_owned()),
                    ev.ts_ms,
                    kind_name(&ev.payload),
                    serde_json::to_string(&ev.payload).map_err(e)?,
                    ev.prev_hash,
                    hash
                ],
            )
            .map_err(e)?;
            prev = hash;
            out.push(ev);
        }
        tx.commit().map_err(e)?;
        Ok(out)
    }

    fn read(&self, sql: &str, arg: i64) -> Result<Vec<LogEvent>, HarnessError> {
        let c = self.conn()?;
        let mut st = c.prepare(sql).map_err(e)?;
        let rows = st
            .query_map([arg], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(e)?;
        let mut out = Vec::new();
        for row in rows {
            let (seq, run, ts_ms, payload, prev_hash) = row.map_err(e)?;
            out.push(LogEvent {
                seq: Seq(seq as u64),
                run: run.map(|r| RunId::parse(&r)).transpose().map_err(e)?,
                ts_ms,
                payload: serde_json::from_str(&payload).map_err(e)?,
                prev_hash,
            });
        }
        Ok(out)
    }

    /// Every event after `seq` (the resumable stream's replay, 03 §14).
    pub fn events_after(&self, seq: Seq) -> Result<Vec<LogEvent>, HarnessError> {
        self.read("SELECT seq, run, ts_ms, payload, prev_hash FROM events WHERE seq > ?1 ORDER BY seq", seq.0 as i64)
    }

    /// The whole log.
    pub fn events(&self) -> Result<Vec<LogEvent>, HarnessError> {
        self.events_after(Seq(0))
    }

    /// The last sequence number (0 when empty).
    pub fn last_seq(&self) -> Result<Seq, HarnessError> {
        let s: Option<i64> =
            self.conn()?.query_row("SELECT max(seq) FROM events", [], |r| r.get(0)).map_err(e)?;
        Ok(Seq(s.unwrap_or(0) as u64))
    }

    // ── verb transactions ────────────────────────────────────────────────────────────────

    /// Record a finished verb call (idempotency per call id; orphan repair reads it).
    pub fn put_tx(
        &self,
        call: &CallId,
        verb: &str,
        rec: &TxRecord,
        result: &serde_json::Value,
    ) -> Result<(), HarnessError> {
        self.conn()?
            .execute(
                "INSERT OR REPLACE INTO tx(call, verb, applied, diff, result, ts_ms) VALUES(?1,?2,?3,?4,?5,?6)",
                params![call.as_str(), verb, rec.applied, rec.diff, result.to_string(), now_ms()],
            )
            .map_err(e)?;
        Ok(())
    }

    /// A call's recorded result, when it already ran (an idempotent retry returns it).
    pub fn tx_result(&self, call: &CallId) -> Result<Option<serde_json::Value>, HarnessError> {
        let s: Option<String> = self
            .conn()?
            .query_row("SELECT result FROM tx WHERE call = ?1", [call.as_str()], |r| r.get(0))
            .optional()
            .map_err(e)?;
        s.map(|s| serde_json::from_str(&s).map_err(e)).transpose()
    }

    /// Every transaction record, for orphan repair.
    pub fn tx_records(&self) -> Result<BTreeMap<CallId, TxRecord>, HarnessError> {
        let c = self.conn()?;
        let mut st = c.prepare("SELECT call, applied, diff FROM tx").map_err(e)?;
        let rows = st
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, Option<String>>(2)?)))
            .map_err(e)?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (call, applied, diff) = row.map_err(e)?;
            out.insert(CallId::parse(&call).map_err(e)?, TxRecord { applied, diff });
        }
        Ok(out)
    }

    // ── run states ───────────────────────────────────────────────────────────────────────

    /// Persist a run state (before its side effects run).
    pub fn put_run_state(&self, s: &RunState, seq: Option<Seq>) -> Result<(), HarnessError> {
        self.conn()?
            .execute(
                "INSERT INTO runs(run, state, json, seq, ts_ms) VALUES(?1,?2,?3,?4,?5)",
                params![
                    s.run().map(|r| r.as_str().to_owned()),
                    s.name(),
                    serde_json::to_string(s).map_err(e)?,
                    seq.map(|q| q.0 as i64),
                    now_ms()
                ],
            )
            .map_err(e)?;
        Ok(())
    }

    /// The latest persisted run state (Idle when none).
    pub fn run_state(&self) -> Result<RunState, HarnessError> {
        let j: Option<String> = self
            .conn()?
            .query_row("SELECT json FROM runs ORDER BY id DESC LIMIT 1", [], |r| r.get(0))
            .optional()
            .map_err(e)?;
        Ok(match j {
            Some(j) => serde_json::from_str(&j).map_err(e)?,
            None => RunState::Idle,
        })
    }

    // ── gates ────────────────────────────────────────────────────────────────────────────

    pub fn put_gate(&self, g: &Gate) -> Result<(), HarnessError> {
        self.conn()?
            .execute(
                "INSERT OR REPLACE INTO gates(id, run, json, answer, created_seq) VALUES(?1,?2,?3,?4,?5)",
                params![
                    g.id.as_str(),
                    g.run.as_str(),
                    serde_json::to_string(g).map_err(e)?,
                    g.resolved.as_ref().map(serde_json::to_string).transpose().map_err(e)?,
                    g.created_seq.0 as i64
                ],
            )
            .map_err(e)?;
        Ok(())
    }

    pub fn gate(&self, id: &GateId) -> Result<Option<Gate>, HarnessError> {
        let j: Option<(String, Option<String>)> = self
            .conn()?
            .query_row("SELECT json, answer FROM gates WHERE id = ?1", [id.as_str()], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(e)?;
        j.map(|(g, a)| {
            let mut g: Gate = serde_json::from_str(&g).map_err(e)?;
            g.resolved = a.map(|a| serde_json::from_str(&a)).transpose().map_err(e)?;
            Ok(g)
        })
        .transpose()
    }

    /// Record an answer. A gate answers once; the answer must pick offered options.
    pub fn resolve_gate(&self, id: &GateId, answer: &GateAnswer) -> Result<Gate, HarnessError> {
        let mut g = self.gate(id)?.ok_or_else(|| HarnessError::NotFound(format!("gate {id}")))?;
        if g.resolved.is_some() {
            return Err(HarnessError::Conflict(format!("gate {id} is already answered")));
        }
        if !g.accepts(answer) {
            return Err(HarnessError::Args(format!(
                "choose among {}",
                g.options.iter().map(|o| o.id.as_str()).collect::<Vec<_>>().join(", ")
            )));
        }
        g.resolved = Some(answer.clone());
        self.put_gate(&g)?;
        Ok(g)
    }

    /// Gates still waiting for the user.
    pub fn open_gates(&self) -> Result<Vec<Gate>, HarnessError> {
        let ids: Vec<String> = {
            let c = self.conn()?;
            let mut st = c.prepare("SELECT id FROM gates WHERE answer IS NULL ORDER BY created_seq").map_err(e)?;
            st.query_map([], |r| r.get(0)).map_err(e)?.collect::<Result<_, _>>().map_err(e)?
        };
        let mut out = Vec::new();
        for id in ids {
            if let Some(g) = self.gate(&GateId::parse(&id).map_err(e)?)? {
                out.push(g);
            }
        }
        Ok(out)
    }

    // ── beat lineage (04 §6) ─────────────────────────────────────────────────────────────

    pub fn put_lineage(&self, from: &BeatId, kind: &LineageKind, cut_version: u32) -> Result<(), HarnessError> {
        self.conn()?
            .execute(
                "INSERT INTO beat_lineage(from_beat, to_json, cut_version) VALUES(?1,?2,?3)",
                params![from.as_str(), serde_json::to_string(kind).map_err(e)?, cut_version],
            )
            .map_err(e)?;
        Ok(())
    }

    pub fn lineage(&self) -> Result<Vec<(BeatId, LineageKind, u32)>, HarnessError> {
        let c = self.conn()?;
        let mut st = c.prepare("SELECT from_beat, to_json, cut_version FROM beat_lineage ORDER BY id").map_err(e)?;
        let rows = st
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u32>(2)?)))
            .map_err(e)?;
        let mut out = Vec::new();
        for row in rows {
            let (b, k, v) = row.map_err(e)?;
            out.push((BeatId::parse(&b).map_err(e)?, serde_json::from_str(&k).map_err(e)?, v));
        }
        Ok(out)
    }

    // ── small key/value state ────────────────────────────────────────────────────────────

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), HarnessError> {
        self.conn()?
            .execute("INSERT OR REPLACE INTO meta(key, value) VALUES(?1, ?2)", params![key, value])
            .map_err(e)?;
        Ok(())
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>, HarnessError> {
        self.conn()?.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(e)
    }
}
