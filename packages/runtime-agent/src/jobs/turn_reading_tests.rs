//! What each kind of turn reads before its first step, and what it no longer reads twice or at
//! all. A browser turn read about 68,000 characters before its first page (local tests, Oct 31 to
//! Nov 4), lines for commands it does not have among them, and lines that pulled different ways
//! ("read-only" and three statements of who builds, beside a request to make a page): the same
//! comparison message read eighteen, one, seven and one pages. A building turn read a memory file
//! that told it to load the memory its prompt already held, and ran that command first (ten
//! threads, 4,000 to 41,000 characters back).

use super::tests::{test_job_processor, test_lease_job};
use super::*;
use tempfile::tempdir;

const REQUEST: &str = "Compare the three latest laptops of one maker: processor, battery, weight and price, with two independent reviews each, as a comparison page.";

fn prompt(tmp: &Path, job: &LeaseJob) -> String {
    let processor = test_job_processor(tmp);
    let project_id = job.project_id.unwrap_or_else(Uuid::new_v4);
    processor
        .build_prompt_with_text(&project_id, job, tmp, REQUEST, true, None, &[], None, None)
        .expect("prompt should build")
        .0
}

fn job(metadata: JsonValue) -> LeaseJob {
    let mut job = test_lease_job(Some("feature"), json!({ "metadata": metadata }));
    job.project_id = Some(Uuid::new_v4());
    job
}

/// A routed build whose change the routing step left to inspection: a turn in the write lane with
/// the space's memory snapshot, as a hand-back is.
fn write_lane_job() -> LeaseJob {
    job_with_agent_routing_preflight(
        &job(json!({ "writeIntent": true })),
        &AgentRoutingPreflight {
            route: AgentRoutingPreflightRoute::Direct,
            reason: "A page from what the chat found.".to_string(),
            selected_skills: Vec::new(),
            confidence: 90,
            requires_context_lookup: false,
            requires_command_execution: false,
            workspace_file_change_requirement: WorkspaceFileChangeRequirement::Conditional,
            deeper_research: false,
            observation_commands: Vec::new(),
        },
    )
}

/// The space's `AGENTS.md` says how to run commands and how to reply. A browser turn has no
/// shell: it reads the replies guide of a copy Instafy ships, as it does on a restored thread, and
/// a building turn reads the file whole. A copy the space edited (a team's own rules added to it)
/// or one with no replies guide (a team's own) is carried whole: "Never open example.com in the
/// browser." is a rule for every turn.
#[test]
fn a_browser_turn_reads_only_the_replies_guide_of_agents_md() {
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let agents = fs::read_to_string(tmp.path().join(learn::AGENTS_DOC_FILENAME)).unwrap();
    let replies = &agents[agents.find("## Replies").expect("replies")..];
    for transport in ["shared", "desktop-personal"] {
        let prompt = prompt(tmp.path(), &job(json!({ "browserTransport": transport })));
        let block = format!(
            "\n## AGENTS.md (AGENTS.md)\n```markdown\n{}\n```\n",
            replies.trim_end()
        );
        assert!(prompt.contains(&block), "{transport}\n{prompt}");
        for shell in [
            "## Responsiveness",
            "Treat “read-only”",
            "write_stdin",
            "## Reading the web",
        ] {
            assert!(!prompt.contains(shell), "{transport}: {shell}");
        }
    }
    let building = prompt(tmp.path(), &job(json!({})));
    assert!(building.contains(&format!("```markdown\n{}\n```\n", agents.trim_end())));

    let own = "# Team notes\n\nAlways cite the city's own open data first.\n";
    fs::write(tmp.path().join(learn::AGENTS_DOC_FILENAME), own).unwrap();
    let browser = prompt(tmp.path(), &job(json!({ "browserTransport": "shared" })));
    assert!(browser.contains("Always cite the city's own open data first."));

    // An earlier copy Instafy shipped (a checkout the scaffold leaves as it is) is read the same
    // way as the current one; an edited one comes whole.
    let earlier = include_str!("legacy/agents-doc-v12.md");
    fs::write(tmp.path().join(learn::AGENTS_DOC_FILENAME), earlier).unwrap();
    let browser = prompt(tmp.path(), &job(json!({ "browserTransport": "shared" })));
    assert!(browser.contains("## Replies"));
    assert!(!browser.contains("## Responsiveness"), "{browser}");
    let edited = format!("{agents}\n## Site rules\n\n- Never open example.com in the browser.\n");
    fs::write(tmp.path().join(learn::AGENTS_DOC_FILENAME), &edited).unwrap();
    for transport in ["shared", "desktop-personal"] {
        let browser = prompt(tmp.path(), &job(json!({ "browserTransport": transport })));
        assert!(
            browser.contains(&format!("```markdown\n{}\n```\n", edited.trim_end())),
            "{transport}"
        );
    }
}

/// No turn's memory tells it to load memory again: no file Instafy ships into a space (`AGENTS.md`,
/// `INSTAFY.md`, the learning policy and every other skill) says to run `python AGENTS.py` first
/// (it prints the snapshot the prompt already holds) or holds a "start-of-task ritual". `/learn`
/// still runs it, as its own prompt says.
#[test]
fn no_memory_file_tells_a_turn_to_load_its_memory_again() {
    const GONE: [&str; 4] = [
        "python AGENTS.py",
        "Fast context load",
        "Start-of-task ritual",
        "first discover what skills/tools are available",
    ];
    fn bundled_markdown(dir: &Path, out: &mut Vec<(PathBuf, String)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                bundled_markdown(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "md") {
                let text = fs::read_to_string(&path).unwrap();
                out.push((path, text));
            }
        }
    }
    let mut files = Vec::new();
    bundled_markdown(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/instafy"),
        &mut files,
    );
    assert!(files.len() > 20, "{}", files.len());
    for (path, text) in &files {
        for gone in GONE {
            assert!(!text.contains(gone), "{}: {gone}", path.display());
        }
    }
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let building = prompt(tmp.path(), &job(json!({})));
    assert!(!building.contains("Fast context load"));
    assert!(building.contains("For `/learn`, run `python AGENTS.py` if present"));
    for gone in ["Start-of-task ritual", "prefer `python AGENTS.py`"] {
        assert!(!building.contains(gone), "{gone}");
    }
}

/// A turn in the write lane emits no team plan, as its contract says: its memory snapshot leaves
/// out the collaboration skill (team plans, worker scopes, advisory locks), whose delegation
/// choice it reads once, in its own section. A hand-back carried the skill cut at 12,000 bytes
/// and its delegation choice twice, beside "Do not emit `multi_agent_plan`". A turn that may plan
/// a team keeps the skill.
#[test]
fn a_write_lane_turn_reads_the_delegation_choice_once_and_no_team_planning() {
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let write = prompt(tmp.path(), &write_lane_job());
    assert!(write.contains("\nProject memory snapshot (from workspace; already loaded):\n"));
    assert!(write.contains("Do not emit `multi_agent_plan`"), "{write}");
    assert!(!write.contains("## Context: instafy-agent-collaboration ("));
    assert!(!write.contains("## Advisory locks"));
    assert_eq!(write.matches("## Delegation choice").count(), 1, "{write}");
    assert!(write.contains(
        "Current delegation policy from `.agents/skills/instafy-agent-collaboration/SKILL.md`"
    ));

    let structured = prompt(tmp.path(), &job(json!({})));
    assert!(structured.contains("## Context: instafy-agent-collaboration ("));
    // Neither carries the routing step's own section of it.
    for prompt in [&write, &structured] {
        assert!(!prompt.contains("## Routing preflight"));
        assert!(!prompt.contains("### Pending worker replies"));
    }
}

/// A restored thread may still carry the previous policy in its history. The current
/// choice must reach it in full, even though it skips the wider memory snapshot.
#[test]
fn ordinary_and_restored_turns_get_the_updated_research_choice_once() {
    let tmp = tempdir().unwrap();
    let file = tmp.path().join(COLLABORATION_SKILL_PATH);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "## Delegation choice\nEarlier policy\n").unwrap();
    learn::ensure_project_memory_scaffold(tmp.path());
    let skill = fs::read_to_string(file).unwrap();
    let choice = extract_markdown_h2_section(&skill, "Delegation choice").unwrap();
    assert!(choice.chars().count() <= COLLABORATION_SKILL_DELEGATION_MAX_CHARS);
    for rule in [
        "Answer directly when evidence suffices",
        "gap or exception",
        "Save room to recheck",
        "Match IDs and versions across sources",
        "Stop when supported",
        "no results can't prove absence",
        "Work solo if asked",
        "available native helpers",
        "share the original evidence without your verdict",
        "Resolve conflicts at the source",
        "Preserve permissions and write scope",
    ] {
        assert!(choice.contains(rule), "{rule}");
    }

    let processor = test_job_processor(tmp.path());
    let mut chat = job(json!({}));
    chat.payload["conversation_history"] =
        json!([{"role":"user", "content":"I have the 2024 model."}]);
    let state = json!({"defaultThreadId":"existing-parent", "historyReplayRequired":false});
    for restored in [false, true] {
        let (prompt, _, metrics) = processor
            .build_prompt_with_text(
                &chat.project_id.unwrap(),
                &chat,
                tmp.path(),
                "Does the warranty cover this version?",
                true,
                restored.then_some(&state),
                &[],
                None,
                None,
            )
            .unwrap();
        assert_eq!(metrics["statefulThreadRestored"], restored);
        assert_eq!(prompt.matches(&choice).count(), 1);
        assert!(!prompt.contains("Earlier policy"));
        assert!(metrics["promptSections"].get("teamCapacity").is_none());
    }
}

/// A selection alone cannot replace the policy. Even another file quoting the full
/// section does not count if the collaboration skill itself ran out of room.
#[test]
fn a_partial_collaboration_skill_still_gets_the_current_delegation_policy() {
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let file = tmp.path().join(COLLABORATION_SKILL_PATH);
    let skill = fs::read_to_string(&file).unwrap();
    let choice = extract_markdown_h2_section(&skill, "Delegation choice").unwrap();
    let start = skill.find(&choice).unwrap();
    let padding = "x".repeat(PROJECT_MEMORY_MAX_FILE_BYTES - start - 64);
    let padded = skill.replacen(&choice, &format!("{padding}\n\n{choice}"), 1);
    fs::write(file, padded).unwrap();
    fs::write(tmp.path().join(learn::AGENTS_DOC_FILENAME), &choice).unwrap();
    let ordinary = prompt(tmp.path(), &job(json!({})));
    let (_, dedicated) = ordinary
        .split_once("Current delegation policy from")
        .unwrap();
    assert!(dedicated.contains(&choice));
}

/// Direct and restored turns may receive only Delegation choice. A planner receives
/// neither that excerpt nor the command examples, even when finishing a partial turn.
#[test]
fn runtime_placement_guidance_reaches_executing_turns_and_planners_separately() {
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let skill = fs::read_to_string(tmp.path().join(COLLABORATION_SKILL_PATH)).unwrap();
    let choice = extract_markdown_h2_section(&skill, "Delegation choice").unwrap();
    let ordinary = prompt(tmp.path(), &job(json!({})));
    assert_eq!(ordinary.matches(&choice).count(), 1);
    assert!(ordinary.contains("## Execution model"));
    let reminder = format_collaboration_delegation_snapshot(tmp.path(), Some(&choice)).unwrap();
    let standalone = format_collaboration_delegation_snapshot(tmp.path(), None).unwrap();
    assert!(ordinary.contains(&reminder));
    assert!(reminder.len() < standalone.len());
    assert_eq!(
        format_collaboration_delegation_snapshot(tmp.path(), Some("old choice")).unwrap(),
        standalone
    );
    let write = prompt(tmp.path(), &write_lane_job());
    assert!(
        write.contains(&choice),
        "the full delegation choice must fit"
    );
    for instruction in [
        "Run independent tools together",
        "setup and synthesis",
        "share the original evidence",
        "relevant context or expertise",
        "Keep handoffs in this chat by default",
        "without adding requirements",
        "Use workspace-relative paths for shared files",
        "Never send absolute paths to another runtime",
        "instafy agents capacity --json",
        "currentPlacement",
        "instafy agents list --json",
        "in the same tool call",
        "instafy chat \"@agent Run tests\" --runtime separate --no-wait --json",
        "--runtime current --no-wait",
        "end your turn",
        "--min-cpu-cores",
        "--min-memory-mib",
        "Do not relax requirements",
    ] {
        assert!(choice.contains(instruction), "{instruction}");
    }

    let planner = job(json!({"agentCollaboration":{"mode":"team_plan","requested":true}}));
    for plan in [
        prompt(tmp.path(), &planner),
        codex_stateful_team_planning_finalization_prompt(REQUEST),
        codex_missing_final_team_planning_recovery_prompt(REQUEST, tmp.path(), false),
    ] {
        assert!(plan.contains("`spread` may reuse a runtime"));
        assert!(plan.contains("omit the plan"));
        assert!(plan.contains("Do not dispatch work yourself"));
        assert!(!plan.contains("instafy chat \"@agent Run tests\""));
    }
}

/// The index of learned blocks says how to open them; a space with none loads no index, and no
/// skill it loads says to open one. A space with a block loads the index.
#[test]
fn an_empty_learned_index_is_not_loaded() {
    let tmp = tempdir().expect("temp dir");
    learn::ensure_project_memory_scaffold(tmp.path());
    let request = "Check the inventory dashboard for low stock.";
    let snapshot = format_project_memory_snapshot(tmp.path(), request).expect("snapshot");
    assert!(!snapshot.text.contains("## Context: instafy-learned ("));
    assert!(!snapshot.text.contains("- instafy-learned\n"));
    // Nor does any skill it carries tell the turn to open the index: the skill router, which
    // fits beside it now, said "Open `instafy-learned` first". Blocks that match a request load
    // by themselves ("Learned blocks (auto-loaded)").
    assert!(
        snapshot.text.contains("## Context: instafy-skill-router ("),
        "{}",
        snapshot.text
    );
    assert!(
        !snapshot.text.contains("Open `instafy-learned`"),
        "{}",
        snapshot.text
    );

    let block = tmp
        .path()
        .join(learn::LEARNED_BLOCKS_DIR_RELATIVE_PATH)
        .join("inventory-dashboard");
    fs::create_dir_all(&block).unwrap();
    fs::write(
        block.join("SKILL.md"),
        "---\nname: inventory-dashboard\ndescription: Where the inventory dashboard lists low stock.\nrouting_keywords: inventory, dashboard, low stock\n---\n\nLow stock is under Reports > Stock.\n",
    )
    .unwrap();
    let snapshot = format_project_memory_snapshot(tmp.path(), request).expect("snapshot");
    assert!(snapshot.text.contains("## Context: instafy-learned ("));
}

/// A building turn on a new thread reads each browser turn of its chat only by its findings,
/// never by its reply's words. The page a local test (Nov 6) built from its Porto chat put the
/// metro turn's "nearest metro station option" and "a short walk uphill" on the page people
/// share, though no page that turn read said either; the hours turn's tourist-board site had
/// given no answer in time, and the build reads that word for it, not "blocked".
#[test]
fn a_new_building_thread_reads_its_chats_browser_turns_only_by_their_findings() {
    let tmp = tempdir().expect("temp dir");
    let note = |run: &str, lines: &[JsonValue]| {
        json!({
            "role": "assistant",
            "content": lines.iter().map(JsonValue::to_string).collect::<Vec<_>>().join("\n"),
            "runId": run,
            "lane": "browser",
            "metadata": {"details": {"browserFindings": {"pages": lines.len(), "pagesRead": 1}}},
        })
    };
    let hours =
        "Open www.visitporto.travel in your browser and find the Livraria Lello opening hours.";
    let metro = "Now find how to get there by metro from São Bento.";
    let request = "Put the hours and the metro route on a small page I can share.";
    let mut job = job(json!({}));
    job.payload["conversation_history"] = json!([
        {"role": "user", "content": hours, "runId": "run-1"},
        {"role": "user", "content": hours, "runId": "run-1", "lane": "browser"},
        {"role": "assistant", "content": "Livraria Lello is open daily from 9:00 a.m. to 7:30 p.m., according to its official site. I couldn't reach Visit Porto's site, so I checked the bookstore's own page instead.", "runId": "run-1", "lane": "browser"},
        note("run-1", &[
            json!({"url": "https://www.visitporto.travel/", "stopped": "timed-out"}),
            json!({"url": "https://www.livrarialello.pt/en/", "title": "Livraria Lello", "facts": ["Open daily, 9:00 AM to 7:30 PM."]}),
        ]),
        {"role": "user", "content": metro, "runId": "run-2"},
        {"role": "user", "content": metro, "runId": "run-2", "lane": "browser"},
        {"role": "assistant", "content": "The metro operator's journey planner let me choose São Bento as the start and Aliados as the destination, the nearest metro station option to Livraria Lello. I couldn't run the planner from my reading tab, so I can't confirm the exact route or timing. From Aliados, Livraria Lello is a short walk uphill to Rua das Carmelitas, 144.", "runId": "run-2", "lane": "browser"},
        note("run-2", &[
            json!({"url": "https://en.metrodoporto.pt/", "title": "Metro do Porto", "facts": ["The journey planner lists São Bento and Aliados as stations."]}),
        ]),
    ]);
    let processor = test_job_processor(tmp.path());
    let (prompt, ..) = processor
        .build_prompt_with_text(
            &job.project_id.expect("project"),
            &job,
            tmp.path(),
            request,
            true,
            None,
            &[],
            None,
            None,
        )
        .expect("prompt should build");
    for words in [
        "nearest metro station option",
        "a short walk uphill",
        "my reading tab",
        "according to its official site",
    ] {
        assert!(!prompt.contains(words), "{words}");
    }
    for finding in [
        "Open daily, 9:00 AM to 7:30 PM.",
        "The journey planner lists São Bento and Aliados as stations.",
        r#""stopped":"timed-out""#,
    ] {
        assert!(prompt.contains(finding), "{finding}");
    }
    assert!(!prompt.contains(r#""stopped":"blocked""#));
}
