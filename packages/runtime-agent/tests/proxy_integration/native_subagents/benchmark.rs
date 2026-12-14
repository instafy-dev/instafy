//! One job, two independent shell tasks, scripted decisions. Sample in a fresh
//! isolated process so Codex's process-wide state cannot carry across modes.
use super::*;
use axum::response::Response;
use serde::{Deserialize, Serialize};

pub(super) const TEST_NAME: &str = "native_subagents::benchmark::compare_solo_and_native_helper";
const SAMPLE: &str = "INSTAFY_BENCH_SAMPLE";
const RESULT: &str = "INSTAFY_BENCH_RESULT";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Serial,
    Batch,
    Shell,
    Helper,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Sample {
    mode: Mode,
    work_ms: u64,
    round: usize,
}

#[test]
#[ignore = "opt-in local timing experiment; see runtime-agent README"]
fn compare_solo_and_native_helper() -> Result<()> {
    if std::env::var(CHILD).as_deref() == Ok("1") {
        return run(Case::Benchmark(serde_json::from_str(&std::env::var(
            SAMPLE,
        )?)?));
    }
    let rounds = std::env::var("INSTAFY_BENCH_ROUNDS")
        .unwrap_or_else(|_| "5".into())
        .parse::<usize>()?;
    anyhow::ensure!((1..=100).contains(&rounds), "expected 1..=100 rounds");
    let mut modes = [Mode::Serial, Mode::Batch, Mode::Shell, Mode::Helper];
    let mut delays = [0, 400];
    for round in 0..=rounds {
        for work_ms in delays {
            for mode in modes {
                let sample = Sample {
                    mode,
                    work_ms,
                    round,
                };
                let input = serde_json::to_string(&sample)?;
                let result = tempfile::NamedTempFile::new()?;
                run_isolated_fixture_with(CHILD, TEST_NAME, "native benchmark", |cmd| {
                    cmd.arg("--ignored")
                        .env(SAMPLE, &input)
                        .env(RESULT, result.path());
                })
                .with_context(|| format!("benchmark sample {input}"))?;
                let row: Value = serde_json::from_reader(result.as_file())?;
                if round > 0 {
                    println!("\n{row}");
                }
            }
        }
        // Discard one warm-up per cell and vary order to reduce drift.
        modes.rotate_left(1);
        delays.reverse();
    }
    Ok(())
}

impl Sample {
    pub(super) fn uses_helper(self) -> bool {
        self.mode == Mode::Helper
    }

    fn command(self, n: usize) -> String {
        let delay = if self.work_ms == 0 {
            String::new()
        } else {
            format!(
                "sleep {:.3}; ",
                Duration::from_millis(self.work_ms).as_secs_f64()
            )
        };
        format!(
            "printf started > start-{n}; {delay}printf poem-{n} > poem-{n}.txt; printf OBSERVED_{n}"
        )
    }

    fn exec(self, n: usize) -> Value {
        self.shell(&format!("cmd_{n}"), self.command(n))
    }

    fn shell(self, id: &str, cmd: String) -> Value {
        shell_call(
            Case::Benchmark(self),
            "exec_command",
            id,
            json!({"cmd":cmd, "yield_time_ms":10000, "max_output_tokens":128}),
        )
    }

    pub(super) fn work(
        self,
        state: &Provider,
        body: &Value,
        lane: usize,
        index: usize,
    ) -> Response {
        if lane != usize::from(self.uses_helper()) {
            return reject(state, "unexpected benchmark child");
        }
        if index == 0 {
            let calls = match self.mode {
                Mode::Serial | Mode::Helper => vec![self.exec(0)],
                Mode::Batch => vec![self.exec(0), self.exec(1)],
                Mode::Shell => vec![self.shell(
                    "both",
                    format!(
                        "( {} ) & p=$!; ( {} ); wait \"$p\"",
                        self.command(0),
                        self.command(1)
                    ),
                )],
            };
            return response(state, calls);
        }
        let seen = |n: usize| {
            let id = if self.mode == Mode::Shell {
                "both".to_owned()
            } else {
                format!("cmd_{n}")
            };
            output(body, &id).is_some_and(|s| s.contains(&format!("OBSERVED_{n}")))
        };
        if !seen(0) {
            return reject(state, "missing task zero output");
        }
        if self.uses_helper() {
            state.child_finals[0].store(true, Ordering::SeqCst);
            return response(state, vec![final_item("completed task zero")]);
        }
        if self.mode == Mode::Serial && index == 1 {
            return response(state, vec![self.exec(1)]);
        }
        if !seen(1) {
            return reject(state, "missing task one output");
        }
        response(state, vec![final_item("completed both tasks")])
    }

    pub(super) fn coordinate(
        self,
        state: &Provider,
        body: &Value,
        index: usize,
        surface: Surface,
        spawn: Value,
    ) -> Response {
        if output(body, "spawn_0").is_none() {
            return response(state, vec![spawn, self.exec(1)]);
        }
        if !output(body, "cmd_1").is_some_and(|s| s.contains("OBSERVED_1")) {
            return reject(state, "missing parent task output");
        }
        if output(body, &format!("wait_{}", index - 1))
            .is_some_and(|s| s.contains("completed task zero"))
        {
            return response(state, vec![final_item("completed both tasks")]);
        }
        wait_for_children(state, body, index, surface, 1)
    }

    pub(super) fn report(self, state: &Provider, elapsed: Duration) -> Result<()> {
        let interval = |n: usize| -> Result<_> {
            let start = state.workspace.join(format!("start-{n}"));
            let end = state.workspace.join(format!("poem-{n}.txt"));
            anyhow::ensure!(
                fs::read_to_string(&end)? == format!("poem-{n}"),
                "wrong task {n} result"
            );
            Ok((
                fs::metadata(start)?.modified()?,
                fs::metadata(end)?.modified()?,
            ))
        };
        let (start_a, end_a) = interval(0)?;
        let (start_b, end_b) = interval(1)?;
        let overlap = end_a
            .min(end_b)
            .duration_since(start_a.max(start_b))
            .unwrap_or_default();
        let calls = state.calls.lock().unwrap();
        anyhow::ensure!(
            !calls[0].is_empty() && calls[2].is_empty(),
            "unexpected benchmark threads"
        );
        anyhow::ensure!(
            calls[1].is_empty() != self.uses_helper()
                && state.child_finals[0].load(Ordering::SeqCst) == self.uses_helper(),
            "unexpected benchmark helper activity"
        );
        let row = json!({
            "mode": self.mode, "work_ms": self.work_ms, "round": self.round,
            "wall_ms": elapsed.as_secs_f64() * 1000.,
            "file_overlap_ms": overlap.as_secs_f64() * 1000.,
            "parent_calls": calls[0].len(), "helper_calls": calls[1].len(),
        });
        fs::write(
            std::env::var_os(RESULT).context("missing sample result path")?,
            row.to_string(),
        )?;
        Ok(())
    }
}
