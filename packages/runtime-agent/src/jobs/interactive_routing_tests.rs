//! Pages people tap through: the router sends them to the interactive-artifacts hub, which picks
//! the builder from the installed skills (a skill pack's own skill when one fits), and the hub, the
//! router and an installed pack's skill all load whole within the project memory budget.

use super::tests::{test_job_processor, test_lease_job};
use super::*;
use tempfile::tempdir;

const HUB: &str = "instafy-interactive-artifacts";
const RESEARCH_TEAM: &str = "instafy-research-team";
const LOCATION: &str = "instafy-location-sharing";

fn routed(contexts: &[ContextNode], prompt: &str) -> Vec<String> {
    select_recursive_context_nodes(contexts, prompt)
        .into_iter()
        .filter(|node| node.score > 0)
        .map(|node| node.id)
        .collect()
}

/// A skill pack's per-space SKILL.md as large as a space gets one (just under the 12,000-byte
/// limit), routed for maps.
fn install_pack_skill(workspace: &Path) -> String {
    let mut skill = String::from(
        "---\nname: demo-maps\ndescription: Build interactive map sites with this pack's commands.\n\
         context_parent: instafy-skill-router\nrouting_keywords: map, maps, walk, route\n---\n\n\
         > Installed by Instafy with the runtime.\n\n# Demo maps\n\n",
    );
    while skill.len() < 11_800 {
        skill.push_str("- A rule of the map pack that the builder needs to read in full.\n");
    }
    skill.push_str("END-OF-PACK-SKILL\n");
    let path = workspace.join(".agents/skills/demo-maps/SKILL.md");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, &skill).unwrap();
    skill
}

#[test]
fn pages_to_tap_through_route_to_the_hub() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let contexts = build_top_level_context_nodes(tmp.path());
    for prompt in [
        "make an interactive comparison table of these three laptops",
        "build me a dashboard to track my habits",
        "a quiz about the solar system my kids can tap through",
        "give me a top 10 ranking of budget headphones as a page",
        "a packing checklist for the weekend",
        // Shopping asks.
        "compare these 3 robot vacuums and show me where to buy them cheapest",
        "which espresso machine should I buy for under 500 euros",
        "compare the iPhone 16 and Pixel 9 for me",
    ] {
        assert!(
            routed(&contexts, prompt).iter().any(|id| id == HUB),
            "{prompt}: {:?}",
            routed(&contexts, prompt)
        );
    }
    let trip = routed(
        &contexts,
        "plan a two weeks road trip itinerary with 6 stops",
    );
    assert!(trip.iter().any(|id| id == RESEARCH_TEAM), "{trip:?}");
    for prompt in ["rename userId to accountId", "fix the failing unit test"] {
        assert!(
            !routed(&contexts, prompt).iter().any(|id| id == HUB),
            "{prompt}: {:?}",
            routed(&contexts, prompt)
        );
    }
}

/// A page asked for in plain words ("a small page I can share", "as a page", "on a page") is a page to build. The turn
/// that builds it runs without the workspace memory snapshot, so it learns which skills apply from the hints alone:
/// they named the browser skill (whose `page` is a page in the browser) and no page builder, and the turn built the
/// page inside a map site, served without Studio's theme. The hub is hinted now, and picks a starter. A page in the
/// browser, or a request with no page in it, is not the hub's.
#[test]
fn a_page_asked_for_in_plain_words_points_the_building_turn_at_the_hub() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let hinted = |prompt: &str| {
        format_skill_hints(tmp.path(), prompt, DIRECT_WRITE_SKILL_HINTS_LEAD)
            .map(|hints| hints.skills)
            .unwrap_or_default()
    };
    for prompt in [
        "Put the hours and the metro route on a small page I can share.",
        "Show the opening hours and how to get there as a page.",
        "put the packing list for the weekend on a page",
        "a simple page with the menu and the opening times",
        "turn these notes into a page",
        "a one page summary of the three offers",
        "make a shareable page with the meeting times",
        "build a group order page for our team",
    ] {
        let hints = hinted(prompt);
        assert!(hints.iter().any(|id| id == HUB), "{prompt}: {hints:?}");
    }
    let contexts = build_top_level_context_nodes(tmp.path());
    for prompt in [
        "Open the pricing page on stripe.com in your browser",
        "Open github.com in your browser and sign me in",
        "rename userId to accountId",
    ] {
        assert!(
            !routed(&contexts, prompt).iter().any(|id| id == HUB),
            "{prompt}: {:?}",
            routed(&contexts, prompt)
        );
    }
}

#[test]
fn shared_forms_offer_the_binder_but_ordinary_form_edits_do_not() {
    let tmp = tempdir().unwrap();
    learn::ensure_project_memory_scaffold(tmp.path());
    for lead in [DIRECT_WRITE_SKILL_HINTS_LEAD, RESTORED_SKILL_HINTS_LEAD] {
        let hints = |prompt| {
            format_skill_hints(tmp.path(), prompt, lead)
                .map(|h| h.skills)
                .unwrap_or_default()
        };
        let create = hints("Make a shared form to vote on dinner");
        for id in [HUB, "instafy-bound-sites"] {
            assert!(create.iter().any(|skill| skill == id), "{id}: {create:?}");
        }
        let edit = hints("Fix validation on the login form");
        assert!(
            !edit
                .iter()
                .any(|id| id == HUB || id == "instafy-bound-sites"),
            "{edit:?}"
        );
    }
}

#[test]
fn location_sharing_is_for_the_users_own_position_only() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let contexts = build_top_level_context_nodes(tmp.path());
    for prompt in [
        "find good coffee near me",
        "what is open around me right now",
    ] {
        assert!(
            routed(&contexts, prompt).iter().any(|id| id == LOCATION),
            "{prompt}: {:?}",
            routed(&contexts, prompt)
        );
    }
    for prompt in [
        "the closest bakery to the old harbour",
        "hotels within walking distance of the central station",
    ] {
        assert!(
            !routed(&contexts, prompt).iter().any(|id| id == LOCATION),
            "{prompt}: {:?}",
            routed(&contexts, prompt)
        );
    }
}

/// The turn that builds a map gets the hub and the pack's skill whole, ahead of the always-included
/// contexts, within the 50,000-byte snapshot. (The router is always included but loads after the
/// skills a prompt matched, so a turn like this one goes without it: the index line and the two
/// matched skills carry what the turn needs.)
#[test]
fn hub_and_an_installed_pack_skill_load_whole_within_the_budget() {
    let tmp = tempdir().expect("tmp");
    let root = tmp.path();
    learn::ensure_project_memory_scaffold(root);
    let pack = install_pack_skill(root);
    let contexts = build_top_level_context_nodes(root);
    let prompt = "make an interactive map of the best viewpoints for a sunset walk";
    let picked = routed(&contexts, prompt);
    assert!(picked.iter().any(|id| id == "demo-maps"), "{picked:?}");
    assert!(picked.iter().any(|id| id == HUB), "{picked:?}");

    let snapshot = format_project_memory_snapshot(root, prompt).expect("snapshot");

    assert!(snapshot.text.len() <= PROJECT_MEMORY_MAX_TOTAL_BYTES + 4_096);
    let hub = fs::read_to_string(root.join(learn::INTERACTIVE_ARTIFACTS_RELATIVE_PATH)).unwrap();
    for (name, text) in [("hub", hub), ("pack", pack)] {
        assert!(
            text.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
            "{name}: {} bytes",
            text.len()
        );
        assert!(
            snapshot.text.contains(text.trim_end()),
            "{name} is loaded whole"
        );
    }
    assert!(
        snapshot
            .text
            .contains("- instafy-interactive-artifacts: Use when the answer should be a page"),
        "the hub is in the index"
    );
}

/// A page written by hand follows light and dark as the starters' `theme.css` does (a visit page written by hand set
/// `color-scheme: light` and stayed light in a dark Studio, and so did its card's picture): the device's mode, and
/// Studio's theme, which the bind client puts on `<html data-theme>` and which wins over the device's (a framed
/// page's `prefers-color-scheme` can follow the device instead of Studio).
#[test]
fn a_page_written_by_hand_follows_light_and_dark() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let rule = r#"a page you write sets its dark colours, with `color-scheme: dark`, under
        `:root:not([data-theme="light"])` inside `@media (prefers-color-scheme: dark)` and under
        `:root[data-theme="dark"]` (Studio's theme, which `instafy bind serve` puts on `<html>`). Never
        `color-scheme: light` alone;"#;
    assert!(flat(hub).contains(&flat(rule)), "{hub}");
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
}

/// `instafy preview open` takes the folder it runs in for the card's site: where opening the card
/// starts it again, and the folder whose changes take a new picture for the card. Told to run it
/// "from the site's folder", a comparison's turn ran it from the space's folder with the site's
/// path in the serve command (`instafy bind serve sites/<slug>`), so the card's site was the whole
/// space and another chat's build took a new picture of it. The card step's command goes into the
/// site's folder itself and serves `.`, as the map skill's does; a page `instafy bind check` checks
/// gets that command from the check, which runs it when it passes (named in the hub as well, the
/// card was asked for twice). A page with no builder skill names no serve command there: the
/// command serves its folder by itself
/// (`no_skill_spells_out_a_serve_command_for_a_page_with_no_builder_skill`).
#[test]
fn a_pages_card_starts_inside_the_sites_own_folder() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let step = r#"1. A page `instafy bind check` checks gets its card from that check (above), whose answer
        gives its port. Any other site: one command, run inside the site's folder, starts it so it
        outlives your turn and posts its card: `(cd sites/<slug> && instafy preview open --title
        '<short title>' --start --json)`. A builder skill's site adds that skill's `--serve-cmd
        "<serve command>"`, with `{port}` where it takes its port."#;
    assert!(flat(hub).contains(&flat(step)), "{hub}");
    assert!(!hub.contains("a bound or plain site's is"), "{hub}");
    assert!(!hub.contains("from the site's folder"), "{hub}");
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
}

/// A blank page's turn chained `instafy bind check … && instafy preview open …`, as the hub said
/// ("Check before the card"). The check could not read the page's words in its app.js and failed,
/// so the card's command never ran and the page had no card. A failing check never holds the card
/// back, in the hub and in the research team's last step: it names the card's command. A check
/// that passes posts the card itself, so a bound page's turn no longer posts it first: two turns
/// that did, then opened it again under another title, were refused and told the person the page
/// "wasn't opened separately". Only a site with no binder (a map a builder skill hosts) posts its
/// card first.
#[test]
fn a_pages_card_comes_from_its_check_and_never_waits_for_one_that_fails() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let team = include_str!("../../assets/instafy/.agents/skills/instafy-research-team/SKILL.md");
    assert!(
        flat(hub).contains(
            "Check with `instafy bind check <dir> --expect \"<item>,<item>\"` (it also lists blank values, values without their page or date, a source line with no link, and a filter applied without `site.byFilter`) and fix what it lists; a check that passes posts the card."
        ),
        "{hub}"
    );
    assert!(
        flat(hub).contains(
            "A site with no binder, such as a map a builder skill hosts: post the card first (step 3), then run that skill's own check."
        ),
        "{hub}"
    );
    assert!(!hub.contains("Post the card first"), "{hub}");
    assert!(
        flat(team).contains(
            "Serve, open the preview card and check it (hub step 3). Then reconcile with `Expect:`"
        ),
        "{team}"
    );
    assert!(
        flat(hub)
            .contains("A failing check never holds the card back: it names the card's command."),
        "{hub}"
    );
    for skill in [hub, team] {
        assert!(
            flat(skill).contains("A failing check never holds the card back"),
            "{skill}"
        );
        assert!(!skill.contains("before the card"), "{skill}");
        assert!(
            skill.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
            "{} bytes",
            skill.len()
        );
    }
}

/// A page to share went out saying a journey planner nobody ran was "checked 20 Nov 2026" (a local
/// test, Nov 20). Its check had named that line twice and ended with the card's command each
/// time, as the hub said a failing check does: the turn reworded the caption, then ran the check
/// and the card's command joined by ";". A later turn changed the page and ran no check, and
/// left "…; I didn't find a confirmed route." on it. A failing check still never holds the card
/// back (the test above): the hub now names the two findings that do, says a typed "checked" is
/// deleted, never reworded (a day that is the page's own goes in a cell of its own, as the check
/// says), what a tool nobody ran is captioned, that a page never says "I", and that an edit is
/// followed by the check.
#[test]
fn a_typed_checked_holds_the_card_and_a_tool_nobody_ran_says_not_run() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub = flat(include_str!(
        "../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md"
    ));
    for needle in [
        "A failing check never holds the card back: it names the card's command. Only two findings hold it until they are fixed: files loaded from outside the page's folder, and a typed \"checked <date>\" or \"seen <date>\": delete those words, never reword them (a day that is the page's own content goes in a cell of its own). Until then the card's own command posts no card either.",
        "A tool or step nobody ran (a planner whose form was never sent) gets a caption that links it by its name and says \"not run\", with no day.",
        "A page says what it shows, never \"I\".",
        "4. After any edit, check again. No new card is needed: once your change is saved, every open view of the page loads it again by itself.",
    ] {
        assert!(hub.contains(needle), "{needle}");
    }
    assert!(hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES);
}

/// A comparison looked right on a laptop and cramped on a phone, and the hub said only
/// "Phone-first". It says what that means for a page Octo writes itself (the starters already do
/// it): never wider than the screen, one column when narrow.
#[test]
fn a_page_is_never_wider_than_a_phone_and_one_column_when_narrow() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let line = "Phone-first (never wider than the screen, one column when narrow)";
    assert!(flat(hub).contains(line), "{hub}");
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
}

/// A hand-back's own words are always the controller's one line, which names no page. Research
/// that ends in a page goes to the browser first, so the hand-back is often its chat's first
/// building turn: its skills were picked from that line, the browser skill and no page builder,
/// and it wrote the page by hand, posted no card and replied with the page's path. Its skills come
/// from the request it carries on: on a new thread its snapshot loads the hub, and on a restored
/// one its hints name it. Without the person's words, what the browser turn was asked; any other
/// turn, and a record the controller did not check, from its own words.
#[test]
fn a_hand_back_picks_its_skills_from_the_request_it_carries_on() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let processor = test_job_processor(tmp.path());
    let project_id = Uuid::new_v4();
    let hand_back = "Continue building with what the browser turn found.";
    let person = "Compare the three latest laptops of one maker: CPU, battery, weight and price, with two independent reviews each, as a comparison page.";
    let restored = json!({"defaultThreadId": "existing-thread", "historyReplayRequired": false});
    let prompt = |record: JsonValue, thread: Option<&JsonValue>| {
        let mut job = test_lease_job(
            Some("feature"),
            json!({ "prompt_text": hand_back, "metadata": { "browserHandBack": record } }),
        );
        job.project_id = Some(project_id);
        processor
            .build_prompt_with_text(
                &project_id,
                &job,
                tmp.path(),
                hand_back,
                true,
                thread,
                &[],
                None,
                None,
            )
            .expect("prompt should build")
    };
    let selected_tree = |prompt: &str| {
        prompt
            .split_once("## Persistent context tree (selected)\n")
            .and_then(|(_, rest)| rest.split("\n## ").next())
            .expect("the selected tree")
            .to_string()
    };
    let hub_heading = format!("## Context: {HUB} (");
    let record = |request: JsonValue, person_request: JsonValue| {
        json!({
            "verified": true,
            "reply": "Read 3 pages.",
            "findings": [],
            "request": request,
            "personRequest": person_request,
        })
    };

    // A message the routing step sent straight to the browser: the person's own words.
    let routed = record(json!(person), json!(person));
    let (first, ..) = prompt(routed.clone(), None);
    assert!(selected_tree(&first).contains(HUB), "{first}");
    assert!(first.contains(&hub_heading), "{first}");
    let (later, _, metrics) = prompt(routed, Some(&restored));
    assert!(later.contains("Skills that match this request"), "{later}");
    assert!(
        metrics["restoredSkillHints"]
            .as_array()
            .is_some_and(|hinted| hinted.iter().any(|id| id == HUB)),
        "{metrics}"
    );

    // A card's own task, when no person's words came with it.
    let card = record(
        json!("Read each laptop's own page, then put them side by side in a comparison table."),
        JsonValue::Null,
    );
    let (first, ..) = prompt(card, None);
    assert!(selected_tree(&first).contains(HUB), "{first}");

    // A record the controller did not check: the turn's own words, which name no page.
    let mut unchecked = record(json!(person), json!(person));
    unchecked["verified"] = json!(false);
    let (first, ..) = prompt(unchecked, None);
    assert!(!selected_tree(&first).contains(HUB), "{first}");
    assert!(!first.contains(&hub_heading), "{first}");
}

/// The prompt a turn with this job metadata gets for `request`, on a new thread or, with
/// `provider_state`, a restored one.
fn prompt_for(
    workspace: &Path,
    metadata: JsonValue,
    provider_state: Option<&JsonValue>,
    request: &str,
) -> String {
    let processor = test_job_processor(workspace);
    let project_id = Uuid::new_v4();
    let mut job = test_lease_job(Some("feature"), json!({ "metadata": metadata }));
    job.project_id = Some(project_id);
    let (prompt, ..) = processor
        .build_prompt_with_text(
            &project_id,
            &job,
            workspace,
            request,
            true,
            provider_state,
            &[],
            None,
            None,
        )
        .expect("prompt should build");
    prompt
}

/// The prompt a direct workspace-change turn gets for `request`, which loads no workspace memory.
fn direct_write_prompt(workspace: &Path, request: &str) -> String {
    let prompt = prompt_for(
        workspace,
        json!({ "runtimeExpectations": { "workspaceFileChanges": true } }),
        None,
        request,
    );
    assert!(
        prompt.contains("Direct workspace-change response contract"),
        "{prompt}"
    );
    prompt
}

/// In a new chat, "Make a simple comparison page of … from what you already know, without browsing."
/// found another chat's researched comparison in `sites/`, read it, deleted its data and wrote its
/// own there, and that chat's page and card showed the new one. The turn, which loads no workspace
/// memory, was hinted only the browser skill: "comparison" was no keyword of the hub (it folds apart
/// from "compare"). The hub is hinted now. Whose page a request changes is said once, in every
/// direct workspace-change turn's instructions, and the hub no longer repeats it: of another
/// chat's page it says only that a message asking for a page still gets this chat's own
/// (`a_page_asked_for_where_another_chat_has_one_is_made_and_the_rule_line_keeps_the_fact`).
#[test]
fn a_comparison_asked_in_a_new_chat_is_the_hubs_and_leaves_another_chats_site_as_it_is() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let request = "Make a simple comparison page of the Framework Laptop 13 and 16 from what you already know, without browsing.";
    let hinted = || {
        format_skill_hints(tmp.path(), request, DIRECT_WRITE_SKILL_HINTS_LEAD)
            .map(|hints| hints.skills)
            .unwrap_or_default()
    };
    assert!(hinted().iter().any(|id| id == HUB), "{:?}", hinted());
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    assert!(
        flat(hub).contains("The page holds the detail; chat holds a short reply. One site per request. A message that asks for a page gets this chat's own page,"),
        "{hub}"
    );
    for theirs in ["read-only", "in that chat", "A follow-up"] {
        assert!(!hub.contains(theirs), "{theirs}: {hub}");
    }
    let prompt = direct_write_prompt(tmp.path(), request);
    assert!(
        prompt.contains(".agents/skills/instafy-interactive-artifacts/SKILL.md"),
        "{prompt}"
    );
    let invariants = prompt
        .split_once("Direct workspace-change invariants:\n")
        .map(|(_, rest)| rest)
        .expect("the invariants");
    assert!(invariants.contains(PAGE_OF_ITS_OWN_CHAT_RULE), "{prompt}");
    // also for a request no skill matches
    assert!(
        direct_write_prompt(
            tmp.path(),
            "Create notes/hello.txt with exactly: hello world"
        )
        .contains(PAGE_OF_ITS_OWN_CHAT_RULE)
    );
}

/// Two new chats that each asked for a page got none (a local test, Nov 20): "… as a comparison
/// page." was answered "The comparison page already exists, but it's read-only in this workspace,
/// so I left it unchanged", and a page of hotels "it's a page made in another chat, so I left it
/// unchanged". Each build held the rule and the space's pages, with a page on its subject "made in
/// another chat, read-only here", and read that as an answer to the message. What a message
/// asking for a page does is the page skill's, which a page's build carries: it gets this chat's
/// own page, and "made in another chat" answers only a request to change that page. The rule line
/// is as it was: the fact, with the two things a build that reads no skill still needs (a new
/// folder, and its own copy of any file it uses), and the list keeps its words, which the routing
/// step reads too.
#[test]
fn a_page_asked_for_where_another_chat_has_one_is_made_and_the_rule_line_keeps_the_fact() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    assert!(
        flat(hub).contains("A message that asks for a page gets this chat's own page, in its own folder, also when another chat has made one on the subject: build it. \"Made in another chat\" (the space's pages) answers only a request to change that page."),
        "{hub}"
    );
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
    assert_eq!(
        PAGE_OF_ITS_OWN_CHAT_RULE,
        "- A request for a new page starts a new folder, even on the same subject. Copy into it any file you use from another page. A page made for the person in another chat (a map, a comparison, a page to share) is read-only here: the person changes it in that chat.\n"
    );

    // The message of one of those chats, in a space where another chat has a page on its subject:
    // its turn is hinted the page skill, and reads the rule, then that page as another chat's.
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let (project, theirs, ours) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    fs::create_dir_all(tmp.path().join("sites/camera-comparison")).unwrap();
    let request = "Compare the three latest cameras of one maker: video resolution, battery life, weight, price, with two independent reviews each, as a comparison page.";
    let hinted = format_skill_hints(tmp.path(), request, DIRECT_WRITE_SKILL_HINTS_LEAD)
        .map(|hints| hints.skills)
        .unwrap_or_default();
    assert!(hinted.iter().any(|id| id == HUB), "{hinted:?}");
    let prompt = prompt_in_chat(
        tmp.path(),
        &[recorded_page(
            "sites/camera-comparison",
            "Cameras compared",
            Some(theirs),
        )],
        project,
        ours,
        json!({ "runtimeExpectations": { "workspaceFileChanges": true } }),
        None,
        request,
    );
    let rule_and_page = [
        PAGE_OF_ITS_OWN_CHAT_RULE,
        "- The space's pages:\n",
        "  - \"Cameras compared\", in `sites/camera-comparison/`: made in another chat, read-only here.\n",
    ]
    .concat();
    assert!(prompt.contains(&rule_and_page), "{prompt}");
}

/// The prompt a turn of `conversation` with this job metadata gets for `request` in the space
/// `project`, whose record of its pages holds `pages`: `.instafy/pages/pages.json` in its
/// workspace, as `instafy preview open` writes it. Nothing is read from the machine's home folder,
/// which a stopped space's next machine starts without.
fn prompt_in_chat(
    workspace: &Path,
    pages: &[JsonValue],
    project: Uuid,
    conversation: Uuid,
    metadata: JsonValue,
    provider_state: Option<&JsonValue>,
    request: &str,
) -> String {
    let record = workspace.join(space_pages::PAGES_RECORD);
    fs::create_dir_all(record.parent().unwrap()).unwrap();
    fs::write(&record, json!({ "version": 1, "pages": pages }).to_string()).unwrap();
    let processor = test_job_processor(workspace);
    let mut job = test_lease_job(Some("feature"), json!({ "metadata": metadata }));
    job.project_id = Some(project);
    job.conversation_id = Some(conversation);
    let (prompt, ..) = processor
        .build_prompt_with_text(
            &project,
            &job,
            workspace,
            request,
            true,
            provider_state,
            &[],
            None,
            None,
        )
        .expect("prompt should build");
    prompt
}

/// A page the space's record holds, in `folder`, made in `chat` (none: from before the record),
/// served by `server` (its program and first argument).
fn served_page(folder: &str, title: &str, chat: Option<Uuid>, server: &[&str]) -> JsonValue {
    let mut page = json!({
        "folder": folder,
        "title": title,
        "server": server,
        "openedAt": "2026-11-08T00:00:00.000Z",
    });
    if let Some(chat) = chat {
        page["conversationId"] = json!(chat.to_string());
    }
    page
}

/// A page made for the person: served by Instafy's page server, as a starter's or a bound site's.
fn recorded_page(folder: &str, title: &str, chat: Option<Uuid>) -> JsonValue {
    served_page(folder, title, chat, &["instafy", "bind"])
}

const MURALS_GUIDE: &str = ".agents/skills/demo-murals/SKILL.md";

fn install_murals_guide(workspace: &Path) {
    let guide = workspace.join(MURALS_GUIDE);
    fs::create_dir_all(guide.parent().unwrap()).unwrap();
    fs::write(
        guide,
        "---\nname: demo-murals\ndescription: Design murals.\ncontext_kind: workflow\n\
         context_parent: instafy-skill-router\nrouting_keywords: murals, frescoes\n---\n\n# Murals\n",
    )
    .unwrap();
}

/// A follow-up need not name the skill. Its guide belongs beside each page it serves, even
/// when two pages in this chat share the same server and another chat has a third.
#[test]
fn imported_skill_pages_keep_their_guide_and_chat_across_turns() {
    let tmp = tempdir().unwrap();
    learn::ensure_project_memory_scaffold(tmp.path());
    install_murals_guide(tmp.path());
    let script = ".agents/skills/demo-murals/serve-murals.mjs";
    fs::write(tmp.path().join(script), "export {};\n").unwrap();
    let (project, ours, theirs) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let pages = [
        ("sites/pier", "The pier", ours),
        ("sites/harbor", "The harbor", ours),
        ("sites/wharf", "The wharf", theirs),
    ];
    let recorded = pages.map(|(folder, title, owner)| {
        fs::create_dir_all(tmp.path().join(folder)).unwrap();
        served_page(
            folder,
            title,
            Some(owner),
            &["node", &format!("../../{script}")],
        )
    });
    let prompt_for_turn = |metadata, state: Option<&JsonValue>| {
        let prompt = prompt_in_chat(
            tmp.path(),
            &recorded,
            project,
            ours,
            metadata,
            state,
            "Make it brighter.",
        );
        assert!(!prompt.contains("serve-murals.mjs"), "{prompt}");
        prompt
    };
    let direct = json!({ "runtimeExpectations": { "workspaceFileChanges": true } });
    let restored = json!({ "threadId": "thread-1", "historyReplayRequired": false });
    for (metadata, state) in [
        (json!({}), None),
        (json!({}), Some(&restored)),
        (direct.clone(), None),
        (direct, Some(&restored)),
    ] {
        let prompt = prompt_for_turn(metadata, state);
        for (folder, title, owner) in pages {
            let ownership = if owner == ours {
                "made in this chat"
            } else {
                "made in another chat, read-only here"
            };
            assert!(
                prompt.lines().any(|line| line.contains(title)
                    && line.contains(folder)
                    && line.contains(ownership)
                    && line.contains(MURALS_GUIDE)),
                "{folder}: {prompt}"
            );
        }
    }
    for metadata in [
        json!({ "writeScope": "read_only" }),
        json!({ "browserTransport": "shared" }),
    ] {
        let prompt = prompt_for_turn(metadata, None);
        assert!(!prompt.contains("The space's pages"), "{prompt}");
        for (folder, ..) in pages {
            assert!(!prompt.contains(folder), "{prompt}");
        }
    }
}

#[test]
fn a_conflicting_disabled_guide_blocks_even_a_strong_skill_hint() {
    let tmp = tempdir().unwrap();
    learn::ensure_project_memory_scaffold(tmp.path());
    install_murals_guide(tmp.path());
    let prompt =
        || direct_write_prompt(tmp.path(), "Use demo-murals to design murals and frescoes.");
    assert!(prompt().contains(MURALS_GUIDE));
    fs::write(
        tmp.path()
            .join(MURALS_GUIDE)
            .with_file_name("SKILL.disabled.md"),
        "# Disabled\n",
    )
    .unwrap();
    assert!(!prompt().contains(MURALS_GUIDE));
}

/// Whose page a turn changes is a fact now, not a judgement. In a new chat, "Make a simple
/// comparison page of the Framework Laptop 13 and 16 from what you already know, without
/// browsing." had the rule in its instructions and still wrote over another chat's comparison:
/// nothing told it which chat made `sites/framework-laptops`. Every turn that may write files reads
/// the rule (a new page is a new folder, with a copy of any file it uses from another page;
/// another chat's page is read-only here, and the person changes it in that chat), then the
/// space's pages, each made in this chat or in another, by the chat the space's record keeps with
/// the page, not by the chat's history: a long chat whose page has left the history it sends still
/// reads that page as its own. A page from before the record says that no one knows which chat
/// made it, in its own chat too. An automation's run reads neither: it has no chat to ask in.
#[test]
fn a_writing_turn_is_told_which_chat_made_each_of_the_spaces_pages() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let project = Uuid::new_v4();
    let (theirs, ours) = (Uuid::new_v4(), Uuid::new_v4());
    for folder in [
        "sites/framework-13-16",
        "sites/framework-laptops",
        "seville-3-days",
    ] {
        fs::create_dir_all(tmp.path().join(folder)).unwrap();
    }
    let recorded = [
        recorded_page(
            "sites/framework-13-16",
            "Framework Laptop 13 vs 16",
            Some(ours),
        ),
        recorded_page(
            "sites/framework-laptops",
            "Framework Laptop 12, 13 and 16",
            Some(theirs),
        ),
        recorded_page("seville-3-days", "Seville in 3 days", None),
    ];
    let pages = |chat: Uuid, metadata: JsonValue, provider_state: Option<&JsonValue>| {
        prompt_in_chat(
            tmp.path(),
            &recorded,
            project,
            chat,
            metadata,
            provider_state,
            "Make a simple comparison page of the Framework Laptop 13 and 16 from what you already know, without browsing.",
        )
    };
    let direct = json!({ "runtimeExpectations": { "workspaceFileChanges": true } });
    let prompt = pages(ours, direct.clone(), None);
    let rule_and_pages = [
        PAGE_OF_ITS_OWN_CHAT_RULE,
        "- The space's pages:\n",
        "  - \"Framework Laptop 13 vs 16\", in `sites/framework-13-16/`: made in this chat.\n",
        "  - \"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in another chat, read-only here.\n",
        "  - \"Seville in 3 days\", in `seville-3-days/`: which chat made it isn't known.\n",
    ]
    .concat();
    let invariants = prompt
        .split_once("Direct workspace-change invariants:\n")
        .map(|(_, rest)| rest)
        .expect("the invariants");
    assert!(invariants.contains(&rule_and_pages), "{prompt}");
    assert!(
        PAGE_OF_ITS_OWN_CHAT_RULE.contains("A request for a new page starts a new folder, even on the same subject. Copy into it any file you use from another page. A page made for the person in another chat (a map, a comparison, a page to share) is read-only here: the person changes it in that chat."),
        "{PAGE_OF_ITS_OWN_CHAT_RULE}"
    );
    // The other chat, with no history at all: its page is its own.
    let theirs_prompt = pages(theirs, direct, None);
    assert!(
        theirs_prompt.contains("  - \"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in this chat.\n")
            && theirs_prompt.contains("  - \"Framework Laptop 13 vs 16\", in `sites/framework-13-16/`: made in another chat, read-only here.\n"),
        "{theirs_prompt}"
    );
    // Every lane that may write files: a chat with a goal, a turn the routing step expected no
    // change for, the same on a restored thread.
    let goal = json!({ "objective": "Keep the comparison page current", "status": "active" });
    let none = json!({ "agentRoutingPreflight": { "workspaceFileChangeRequirement": "none" } });
    let restored = json!({ "threadId": "thread-1", "historyReplayRequired": false });
    for (lane, metadata, provider_state) in [
        (
            "a change in a chat with a goal",
            json!({ "runtimeExpectations": { "workspaceFileChanges": true }, "goal": goal }),
            None,
        ),
        (
            "a turn the routing step expected no change for",
            none.clone(),
            None,
        ),
        ("the same on a restored thread", none, Some(&restored)),
    ] {
        let prompt = pages(ours, metadata, provider_state);
        assert!(prompt.contains(&rule_and_pages), "{lane}: {prompt}");
    }
    // A turn that may not write, a browser turn, and an automation's run read neither: an
    // automation has no chat to ask in, and changes what its standing request names.
    for (lane, metadata, provider_state) in [
        (
            "an automation's run",
            json!({
                "runtimeExpectations": { "workspaceFileChanges": true },
                "automation": { "id": "morning-prices", "name": "Morning prices" },
            }),
            None,
        ),
        (
            "a read-only turn",
            json!({ "writeScope": "read_only" }),
            None,
        ),
        (
            "a read-only turn on a restored thread",
            json!({ "writeScope": "read_only" }),
            Some(&restored),
        ),
        (
            "a browser turn",
            json!({ "browserTransport": "shared" }),
            None,
        ),
    ] {
        let prompt = pages(ours, metadata, provider_state);
        assert!(!prompt.contains("The space's pages"), "{lane}: {prompt}");
        assert!(
            !prompt.contains(PAGE_OF_ITS_OWN_CHAT_RULE),
            "{lane}: {prompt}"
        );
    }
}

/// "Assumed: the official hours are useful without a specific visit date." closed a page's reply that
/// assumed nothing: the hub asked every reply for one `Assumed:` line. It is only for a default the
/// person didn't give (dates, a currency, which models) now. And "the review search had no provider"
/// reached a comparison's cell: a note on a page never names Octo's tools. What a value nobody
/// found says (where Octo looked itself, or the browser's own words for one it didn't find) is
/// `instafy-comparing`'s.
#[test]
fn a_reply_assumes_only_what_the_person_left_open_and_a_page_names_no_tool() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub = flat(include_str!(
        "../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md"
    ));
    for needle in [
        "An `Assumed:` line only for a default you chose that the person didn't give (dates, a currency, which models), and none when there is none.",
        "A note on the page never names the tools, searches or services you used.",
    ] {
        assert!(hub.contains(needle), "{needle}");
    }
    assert!(
        hub.contains("one nobody found reads `Unknown` and why, as `instafy-comparing` says"),
        "{hub}"
    );
    assert!(!hub.contains("ONE `Assumed:` line"), "{hub}");
}

/// Whose page a turn changes reached only the turns that answer in plain text, then every turn
/// that may write files. It speaks of a page made for the person, and the list holds only those: a
/// site Instafy's page server serves. The person's own app is no such page, served from the
/// workspace itself or from a folder of it (an import goes to `repos/<owner>-<repo>`), and its card
/// opened in another chat: a change to it from a new chat ("Make the buttons rounder.") still
/// changes that app, and the turn is never told the app is another chat's page. A space with no
/// page has no list.
#[test]
fn every_turn_that_may_write_reads_whose_page_it_changes_and_never_whose_app() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    for folder in ["repos/acme-shop", "web"] {
        fs::create_dir_all(tmp.path().join(folder)).unwrap();
    }
    let project = Uuid::new_v4();
    let elsewhere = Some(Uuid::new_v4());
    let apps = [
        served_page("repos/acme-shop", "Acme shop", elsewhere, &["npm", "run"]),
        served_page("web", "My web app", elsewhere, &["python3", "-m"]),
        recorded_page(".", "My app", elsewhere),
    ];
    let direct = json!({ "runtimeExpectations": { "workspaceFileChanges": true } });
    let rounder = prompt_in_chat(
        tmp.path(),
        &apps,
        project,
        Uuid::new_v4(),
        direct,
        None,
        "Make the buttons rounder.",
    );
    assert!(rounder.contains(PAGE_OF_ITS_OWN_CHAT_RULE), "{rounder}");
    assert!(
        PAGE_OF_ITS_OWN_CHAT_RULE.contains(
            "A page made for the person in another chat (a map, a comparison, a page to share)"
        ),
        "{PAGE_OF_ITS_OWN_CHAT_RULE}"
    );
    assert!(!rounder.contains("The space's pages"), "{rounder}");
    assert!(!rounder.contains("made in another chat"), "{rounder}");
    for title in ["Acme shop", "My web app", "My app"] {
        assert!(!rounder.contains(title), "{title}: {rounder}");
    }
    // no page recorded at all
    let plain = direct_write_prompt(tmp.path(), "Make the buttons rounder.");
    assert!(plain.contains(PAGE_OF_ITS_OWN_CHAT_RULE), "{plain}");
    assert!(!plain.contains("The space's pages"), "{plain}");
}

/// The page to share in a chat that had found the hours ("Put the hours and the metro route on a
/// small page I can share.") was written by hand and served by a static file server, with no links,
/// no reload and no starter: after the hub, its turn read the previews skill, whose "With no
/// toolchain, prefer one `index.html` … served by a static file server" won. The previews skill now
/// sends a page made for the person to the hub, and names no static file server for any site
/// (`no_skill_spells_out_a_serve_command_for_a_page_with_no_builder_skill`).
/// That its prompt names the hub, and no static file server, held before too ("small page" is a
/// keyword of the hub): it is kept as a guard.
#[test]
fn a_page_to_share_is_built_the_hubs_way_not_served_by_hand() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let prompt = direct_write_prompt(
        tmp.path(),
        "Put the hours and the metro route on a small page I can share.",
    );
    assert!(
        prompt.contains(".agents/skills/instafy-interactive-artifacts/SKILL.md"),
        "{prompt}"
    );
    assert!(!prompt.contains("http.server"), "{prompt}");
    let previews = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/assets/instafy/.agents/skills/instafy-frontend-previews/SKILL.md"
    ));
    let building = flat(
        previews
            .split_once("## Building a site to show\n")
            .and_then(|(_, rest)| rest.split("\n## ").next())
            .expect("Building a site to show"),
    );
    let page = "- A page made for the person (a map, a comparison, a page to share) is built per `instafy-interactive-artifacts`. Any other site with no toolchain: one `index.html`";
    assert!(building.contains(page), "{building}");
    assert!(
        !building.contains("With no toolchain, prefer one `index.html`"),
        "{building}"
    );
    assert!(!building.contains("static file server"), "{building}");
    assert!(
        previews.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        previews.len()
    );
}

/// A page with no builder skill ("Put the hours and the metro route on a small page I can share.")
/// was written by hand and started with `--serve-cmd 'python3 -m http.server {port} --bind
/// 127.0.0.1'`, the only serve command the skills spelled out for such a page. Three later saved
/// changes reached no open view of it (a saved change reloads a page through Instafy's page
/// server, which that server isn't), no check of the page ran, and later requests listed the
/// space's other pages and not this one (the pages a turn is told are those Instafy's page server
/// or an installed skill's command serves). `instafy preview open --start` with no `--serve-cmd`
/// now starts Instafy's page server in such a folder itself (the CLI's `pageServeCommand`), so no
/// skill a turn reads spells out a serve command for it: the previews skill's two python examples
/// are gone, and the hub's card command for a page with no builder skill takes no `--serve-cmd`.
#[test]
fn no_skill_spells_out_a_serve_command_for_a_page_with_no_builder_skill() {
    fn markdown_under(dir: &Path, found: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).expect("read_dir").flatten() {
            let path = entry.path();
            if path.is_dir() {
                markdown_under(&path, found);
            } else if path.extension().is_some_and(|ext| ext == "md") {
                found.push(path);
            }
        }
    }
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    // Everything a turn is given to read: AGENTS.md, the skills and their references.
    let mut read_by_turns = Vec::new();
    markdown_under(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/instafy"),
        &mut read_by_turns,
    );
    assert!(read_by_turns.len() > 10, "{read_by_turns:?}");
    for path in &read_by_turns {
        let text = fs::read_to_string(path).expect("skill text");
        for gone in ["http.server", "python3 -m"] {
            assert!(!text.contains(gone), "{gone} in {}", path.display());
        }
    }

    let previews = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/assets/instafy/.agents/skills/instafy-frontend-previews/SKILL.md"
    ));
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    assert!(
        previews.contains("Write `{port}` where the command takes its port: it picks a free port"),
        "{previews}"
    );
    assert!(
        previews.contains(
            "in `sites/<name>/`, shown from there with `--start` and no `--serve-cmd`.\n"
        ),
        "{previews}"
    );
    assert!(
        flat(hub).contains(
            "`(cd sites/<slug> && instafy preview open --title '<short title>' --start --json)`. A builder skill's site adds that skill's `--serve-cmd \"<serve command>\"`, with `{port}` where it takes its port."
        ),
        "{hub}"
    );
    assert!(
        !hub.contains("The serve command is the builder skill's."),
        "{hub}"
    );
    for (text, name) in [(previews, "previews"), (hub, "hub")] {
        assert!(
            text.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
            "{name}: {} bytes",
            text.len()
        );
    }
}

/// A comparison asked for "from what you already know, without browsing" claimed "checked 1 Mar 2025
/// on frame.work" on every row: the hub said "never from memory" and had no form for a person who
/// asks for exactly that. Such a page says so (`"from": "memory"`), and its values cite no page. On
/// pages of options, an item whose own page nobody opened read "Not found yet", and a tip from no
/// page sat in the style of the hours' source line: such an item says it wasn't checked, and a tip
/// is plain text.
#[test]
fn a_page_from_what_octo_knows_says_so_and_its_rows_say_what_was_not_checked() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub = flat(include_str!(
        "../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md"
    ));
    for needle in [
        "Options asked for from what you already know, with nothing looked up: the compare starter with `\"from\": \"memory\"`, each value only its `\"v\"`, from your own knowledge, never from the space's other pages.",
        "the starter reads each value \"<value>, not checked\" and says \"From what Octo knows; nothing checked.\" under the title.",
        "never from memory unless asked (above)",
        "An item whose own page wasn't opened is \"not checked (its own page wasn't opened)\" in the reply, and each of its unknown values has `\"note\": \"its own page wasn't opened\"`.",
        "A tip no page gave is plain text, never styled like a source line.",
    ] {
        assert!(hub.contains(needle), "{needle}");
    }
}

/// A page to share captioned a route nobody read "<planner> · checked <day>", typed into its own script (a local test,
/// Nov 19). A caption comes from the starter's `site.trust` or `site.cite`, which says "checked" only for a fact that
/// says how it was read (`viewer`), and shows any other fact's page alone.
#[test]
fn a_pages_captions_come_from_the_starter_never_typed() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub = flat(include_str!(
        "../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md"
    ));
    assert!(hub.contains(
        "`Estimate`, `Unknown`, each drawn by the starter's `site.trust` or `site.cite` from the fact's `\"viewer\"` (how it was read), never typed."
    ));
    assert!(hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES);
}

/// A reply opened "The hotel comparison page covers location, reviewer feedback and prices for
/// 15–17 January" over a page with neither prices nor reviews, and a comparison's three warranty
/// cells each read "<maker>'s warranty support page builds its text with JavaScript, so the
/// warranty details could not be read." (local tests, Nov 20). A reply's first line says what the
/// page has; a value whose page couldn't be read is not checked, in plain words, and the reply
/// names such values once and offers Instafy's browser. A reply still opened "The comparison page
/// covers location, reviewer comments and date-specific prices for all three hotels" over one of
/// those nine values, and a value only a web search gave read "Weeks; exact duration not stated in
/// the page read" (local tests, Nov 23): the first line says what the page has, on a comparison
/// as `instafy bind check`'s last line counts it (only a comparison's check prints that count),
/// and what nobody read is "not checked".
#[test]
fn a_reply_leads_with_what_the_page_has_and_an_unread_value_is_not_checked() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let reply = flat(hub.split("## 4. Reply").nth(1).expect("reply section"));
    for needle in [
        "2-5 lines in the user's terms: the verdict, what the page lets them do and what is unverified. The first line says what the page has, on a comparison as `instafy bind check`'s last line counts it (\"The page shows 1 of 9 values: …\"), never something it lacks (prices, reviews, a route it doesn't show).",
        "Values whose page couldn't be read are named once, as not checked, with an offer to look in Instafy's browser.",
    ] {
        assert!(reply.contains(needle), "{needle}");
    }
    let build = flat(hub.split("## 4. Reply").next().expect("before the reply"));
    for needle in [
        "A value whose page you couldn't read is not checked: only its `\"url\"` (where to check) and `\"note\": \"its page couldn't be read\"`, never a sentence about how that page is built.",
        "A value says only what its page or search result says: what nobody read is \"not checked\", never \"not stated in the page read\".",
    ] {
        assert!(build.contains(needle), "{needle}");
    }
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
}

/// A comparison told what it didn't find three times: under its title, in each cell and under
/// "Still to confirm", where the build's own `unchecked` said it again (a local test, Nov 10). The
/// compare starter names each row's missing values once, first in its footer, and the bound-sites
/// cheat sheet says so: nothing names them under the title any more, and `unchecked` never says
/// again that they are missing, while an entry may still say what the reader can do about one.
#[test]
fn a_comparisons_missing_values_are_named_once_in_its_footer() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let sheet = include_str!(
        "../../assets/instafy/.agents/skills/instafy-bound-sites/references/cheatsheet.md"
    );
    let rule = "A comparison's footer first names what each row is still missing, from its cells, with each value's `note`: its `unchecked` never says again that they are missing.";
    assert!(flat(sheet).contains(rule), "{sheet}");
    assert!(
        !flat(sheet).contains("and what each row is still missing"),
        "{sheet}"
    );
}

/// A comparison's headline was free text the hub asked for ("The lede gives the verdict"). Asked
/// for it three times, a build wrote what a page lists and named the missing reviews right above
/// the line that names them; the build before it claimed reviews the page didn't have. The compare
/// starter now writes that line itself, from its own sorts and cells, so neither the hub nor the
/// bound-sites cheat sheet asks a comparison for a headline, or for its biggest unknown.
#[test]
fn a_comparisons_headline_comes_from_its_cells_and_no_skill_asks_for_one() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let sheet = include_str!(
        "../../assets/instafy/.agents/skills/instafy-bound-sites/references/cheatsheet.md"
    );
    for gone in [
        "The lede: the verdict",
        "The lede gives the verdict",
        "in the lede",
    ] {
        assert!(!flat(hub).contains(gone), "{gone}");
    }
    assert!(!flat(sheet).contains("biggest unknown"), "{sheet}");
    assert!(flat(sheet).contains(
        "Lede: the verdict. A comparison has none of its own: under its title the compare starter names the row each `sort` entry puts first, when every row shows that value."
    ));
}

/// The line under a comparison's title names the option each `sort` entry puts first, and two
/// builds wrote no `sort`, so their pages said nothing there: the hub counted every sort as one
/// "nobody asked for". A comparison still gets an entry, with `dir`, for each amount the person
/// compares by, never for a number in a name: a chip's name reads as a number too ("Chip Ultra 7
/// 155H" is 7155), so an entry by it would name the "highest CPU" for no reason. `instafy bind
/// check` asks in the same words. Under 5 options no row moves, and a phone shows the first
/// entry's value on each row, so the hub never says the entry "only writes the line". The rule
/// for every other sort stays.
#[test]
fn a_comparison_gets_a_sort_for_each_amount_the_person_compares_by() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hub =
        include_str!("../../assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md");
    let rule = "A comparison still gets a `sort` entry, with `dir`, for each amount the person compares by (a price, a weight, a size), the main one first, never for a number in a name (a chip, a model, a version): under 5 options no row moves, the page names the option each puts first under its title (\"Lowest price: Option B\"), and a phone shows the first one's value on each row.";
    assert!(flat(hub).contains(rule), "{hub}");
    assert!(!flat(hub).contains("only writes the line"), "{hub}");
    assert!(flat(hub).contains(
        "no search, filter or sort nobody asked for, and no sort by a value no row has."
    ));
    assert!(
        hub.len() <= PROJECT_MEMORY_MAX_FILE_BYTES,
        "{} bytes",
        hub.len()
    );
}

/// A build took another chat's comparison as its sample and wrote a page that loads that page's
/// script and styles from its folder (`../<that page>/site.js`), with no starter of its own: served
/// from its own folder, the page can't load them, so its card was held back and nobody could open
/// it (a local test, Nov 17). That build never opened the page skill: its message ("… as a
/// page.") loaded the research and comparing skills in its place. What it did read is the rule
/// every turn that may write files reads, which says it now: a new page's folder gets a copy of any
/// file it uses from another page.
#[test]
fn a_new_page_copies_any_file_it_uses_from_another_page() {
    let tmp = tempdir().expect("tmp");
    learn::ensure_project_memory_scaffold(tmp.path());
    let (project, theirs, ours) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    fs::create_dir_all(tmp.path().join("sites/watch-comparison")).unwrap();
    let prompt = prompt_in_chat(
        tmp.path(),
        &[recorded_page(
            "sites/watch-comparison",
            "Running watches: latest three",
            Some(theirs),
        )],
        project,
        ours,
        json!({ "runtimeExpectations": { "workspaceFileChanges": true } }),
        None,
        "Compare three hotels in one city for two nights: location, what reviewers say, and the price, as a page.",
    );
    let invariants = prompt
        .split_once("Direct workspace-change invariants:\n")
        .map(|(_, rest)| rest)
        .expect("the invariants");
    assert!(
        invariants.contains("- A request for a new page starts a new folder, even on the same subject. Copy into it any file you use from another page."),
        "{prompt}"
    );
}
