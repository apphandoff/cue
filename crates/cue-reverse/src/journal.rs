//! The run journal: an append-only JSONL file of [`ReverseEnvelope`]s. It is the run's only
//! state. A reconnecting interface replays it from the last `seq` it saw; a resumed run reads
//! back what was measured, which stages finished and how much of the budget is spent, so a
//! multi-hour run survives a crash or a reboot without redoing work.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use cue_contracts::reverse::{
    Measured, ReverseEnvelope, ReverseEvent, ReverseStage, ReverseStageState, ToolsmithResult,
};

use crate::ReverseError;

/// Called with every event as it is written (the IPC bridge to the interface).
pub type Listener = Box<dyn FnMut(&ReverseEnvelope) + Send>;

/// One run's journal.
pub struct Journal {
    path: PathBuf,
    run: String,
    file: File,
    events: Vec<ReverseEnvelope>,
    t0: Instant,
    /// The run time already spent before this process (a resumed run's clock continues).
    base_ms: u64,
    listener: Option<Listener>,
}

impl std::fmt::Debug for Journal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Journal").field("path", &self.path).field("events", &self.events.len()).finish_non_exhaustive()
    }
}

fn io(p: &Path, e: impl std::fmt::Display) -> ReverseError {
    ReverseError::Io(format!("{}: {e}", p.display()))
}

impl Journal {
    /// Open (or create) `dir/journal.jsonl` for run `run`. A torn last line (a crash mid-write)
    /// is cut off, so the file always ends on a whole event.
    ///
    /// # Errors
    /// The file cannot be read or written, or holds another run's events.
    pub fn open(dir: &Path, run: &str) -> Result<Journal, ReverseError> {
        std::fs::create_dir_all(dir).map_err(|e| io(dir, e))?;
        let path = dir.join("journal.jsonl");
        let mut events = Vec::new();
        let mut good = 0u64;
        if path.exists() {
            let f = File::open(&path).map_err(|e| io(&path, e))?;
            let mut r = BufReader::new(f);
            let mut line = String::new();
            loop {
                line.clear();
                let n = r.read_line(&mut line).map_err(|e| io(&path, e))?;
                if n == 0 || !line.ends_with('\n') {
                    break;
                }
                let Ok(ev) = serde_json::from_str::<ReverseEnvelope>(line.trim_end()) else { break };
                if ev.run != run {
                    return Err(ReverseError::Io(format!("{} belongs to run {}, not {run}", path.display(), ev.run)));
                }
                events.push(ev);
                good += n as u64;
            }
        }
        // cut a torn tail through a writable (not append-only) handle: Windows refuses
        // `set_len` on an append handle
        if path.exists() && std::fs::metadata(&path).map_err(|e| io(&path, e))?.len() != good {
            OpenOptions::new().write(true).open(&path).and_then(|f| f.set_len(good)).map_err(|e| io(&path, e))?;
        }
        let file = OpenOptions::new().create(true).append(true).open(&path).map_err(|e| io(&path, e))?;
        let base_ms = events.last().map_or(0, |e| e.t_ms);
        Ok(Journal { path, run: run.to_owned(), file, events, t0: Instant::now(), base_ms, listener: None })
    }

    /// Stream every new event to `f` as well.
    pub fn listen(&mut self, f: Listener) {
        self.listener = Some(f);
    }

    /// Append one event and flush it to disk before anyone hears of it.
    ///
    /// # Errors
    /// The write fails.
    pub fn emit(&mut self, event: ReverseEvent) -> Result<&ReverseEnvelope, ReverseError> {
        let seq = self.events.last().map_or(1, |e| e.seq + 1);
        let t_ms = self.base_ms + u64::try_from(self.t0.elapsed().as_millis()).unwrap_or(u64::MAX);
        let env = ReverseEnvelope { run: self.run.clone(), seq, t_ms, event };
        let mut line = serde_json::to_string(&env).map_err(|e| io(&self.path, e))?;
        line.push('\n');
        self.file.write_all(line.as_bytes()).map_err(|e| io(&self.path, e))?;
        self.file.sync_data().map_err(|e| io(&self.path, e))?;
        if let Some(l) = self.listener.as_mut() {
            l(&env);
        }
        self.events.push(env);
        Ok(&self.events[self.events.len() - 1])
    }

    /// Every event, in order.
    #[must_use]
    pub fn events(&self) -> &[ReverseEnvelope] {
        &self.events
    }

    /// The events after `seq` (a reconnecting interface's replay).
    #[must_use]
    pub fn since(&self, seq: u64) -> &[ReverseEnvelope] {
        let i = self.events.partition_point(|e| e.seq <= seq);
        &self.events[i..]
    }

    /// Whether the run already started (a resume).
    #[must_use]
    pub fn started(&self) -> bool {
        self.events.iter().any(|e| matches!(e.event, ReverseEvent::Started { .. }))
    }

    /// Whether `stage` finished (done or skipped) in an earlier pass.
    #[must_use]
    pub fn stage_closed(&self, stage: ReverseStage) -> bool {
        self.events.iter().any(|e| {
            matches!(&e.event, ReverseEvent::Stage { stage: s, state } if *s == stage && *state != ReverseStageState::Started)
        })
    }

    /// The references measured so far.
    #[must_use]
    pub fn measured(&self) -> Vec<Measured> {
        self.events
            .iter()
            .filter_map(|e| match &e.event {
                ReverseEvent::Measured { measured } => Some((**measured).clone()),
                _ => None,
            })
            .collect()
    }

    /// The Toolsmith calls made so far, in order.
    #[must_use]
    pub fn tools(&self) -> Vec<&ToolsmithResult> {
        self.events
            .iter()
            .filter_map(|e| match &e.event {
                ReverseEvent::Tool { result } => Some(&**result),
                _ => None,
            })
            .collect()
    }

    /// Whether the run ended (done or failed).
    #[must_use]
    pub fn finished(&self) -> bool {
        self.events.iter().any(|e| matches!(e.event, ReverseEvent::Done { .. } | ReverseEvent::Failed { .. }))
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use cue_contracts::reverse::ReverseMode;

    #[test]
    fn a_resumed_journal_continues_its_sequence_and_drops_a_torn_tail() {
        let dir = tempfile::tempdir().unwrap();
        {
            let mut j = Journal::open(dir.path(), "r1").unwrap();
            j.emit(ReverseEvent::Started { mode: ReverseMode::Finished, inputs: 2, budget: 10 }).unwrap();
            j.emit(ReverseEvent::Stage { stage: ReverseStage::Measure, state: ReverseStageState::Done }).unwrap();
        }
        // a crash mid-write leaves half a line
        let p = dir.path().join("journal.jsonl");
        let mut f = OpenOptions::new().append(true).open(&p).unwrap();
        f.write_all(b"{\"run\":\"r1\",\"seq\":3,\"t_").unwrap();
        drop(f);

        let mut j = Journal::open(dir.path(), "r1").unwrap();
        assert!(j.started() && j.stage_closed(ReverseStage::Measure) && !j.stage_closed(ReverseStage::Forge));
        let e = j.emit(ReverseEvent::Note { text: "back".into() }).unwrap();
        assert_eq!(e.seq, 3);
        assert_eq!(j.since(1).len(), 2);
        let lines = std::fs::read_to_string(&p).unwrap();
        assert_eq!(lines.lines().count(), 3, "{lines}");
        assert!(lines.lines().all(|l| serde_json::from_str::<ReverseEnvelope>(l).is_ok()));
        assert!(Journal::open(dir.path(), "other").is_err(), "a journal is one run's");
    }
}
