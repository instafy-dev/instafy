use std::collections::{BTreeMap, HashSet};
#[cfg(test)]
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::controller::LeaseJob;
use crate::git_env::IsolatedGit;

use super::{JobExecution, runtime_pack_files::sha256_hex, workspace_memory_io};
use origin_http_server::workspace_fs::WorkspaceDir;

pub const INSTAFY_FILENAME: &str = "INSTAFY.md";
pub const AGENTS_DOC_FILENAME: &str = "AGENTS.md";
pub const CLAUDE_DOC_FILENAME: &str = "CLAUDE.md";
pub const AGENTS_SCRIPT_FILENAME: &str = "AGENTS.py";
pub const SKILLS_ROOT_RELATIVE_PATH: &str = ".agents/skills";
pub const LEARNING_POLICY_RELATIVE_PATH: &str = ".agents/skills/instafy-learning-policy/SKILL.md";
pub const GIT_CANONICAL_RELATIVE_PATH: &str = ".agents/skills/instafy-git-canonical-sync/SKILL.md";
pub const GIT_CANONICAL_CONFLICTS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-git-canonical-conflicts/SKILL.md";
pub const RUNTIME_FLAVORS_RELATIVE_PATH: &str = ".agents/skills/instafy-runtime-flavors/SKILL.md";
pub const SECRETS_RELATIVE_PATH: &str = ".agents/skills/instafy-secrets/SKILL.md";
pub const FRONTEND_PREVIEWS_HOST_MESSAGES_RELATIVE_PATH: &str =
    ".agents/skills/instafy-frontend-previews/references/studio-host-messages.md";
pub const FRONTEND_PREVIEWS_TUNNELS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-frontend-previews/references/tunnels.md";
pub const FRONTEND_PREVIEWS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-frontend-previews/SKILL.md";
pub const INTEGRATION_ONBOARDING_RELATIVE_PATH: &str =
    ".agents/skills/instafy-integration-onboarding/SKILL.md";
pub const BYOC_AI_CREDENTIALS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-byoc-ai-credentials/SKILL.md";
pub const COLLABORATION_RELATIVE_PATH: &str = ".agents/skills/instafy-collaboration/SKILL.md";
pub const AGENT_COLLABORATION_RELATIVE_PATH: &str =
    ".agents/skills/instafy-agent-collaboration/SKILL.md";
pub const GROUP_PARTICIPATION_RELATIVE_PATH: &str =
    ".agents/skills/instafy-group-participation/SKILL.md";
pub const CONVERSATION_HISTORY_RELATIVE_PATH: &str =
    ".agents/skills/instafy-conversation-history/SKILL.md";
pub const DIAGNOSTICS_RELATIVE_PATH: &str = ".agents/skills/instafy-diagnostics/SKILL.md";
pub const SPACE_REVIEW_RELATIVE_PATH: &str = ".agents/skills/instafy-space-review/SKILL.md";
pub const DIAGNOSTICS_OPENAI_RELATIVE_PATH: &str =
    ".agents/skills/instafy-diagnostics/agents/openai.yaml";
pub const LOCATION_SHARING_RELATIVE_PATH: &str = ".agents/skills/instafy-location-sharing/SKILL.md";
pub const AUTOMATIONS_RELATIVE_PATH: &str = ".agents/skills/instafy-automations/SKILL.md";
pub const PERSISTENT_CONTEXTS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-persistent-contexts/SKILL.md";
pub const SKILL_ROUTER_RELATIVE_PATH: &str = ".agents/skills/instafy-skill-router/SKILL.md";
pub const SKILL_IMPORT_COMPAT_RELATIVE_PATH: &str =
    ".agents/skills/instafy-skill-import-compat/SKILL.md";
pub const BROWSER_AUTOMATION_RELATIVE_PATH: &str =
    ".agents/skills/instafy-browser-automation/SKILL.md";
pub const BROWSER_AUTOMATION_REFERENCE_RELATIVE_PATH: &str =
    ".agents/skills/instafy-browser-automation/references/learning-and-local-browsers.md";
pub const SKILL_READING_RELATIVE_PATH: &str = ".agents/skills/instafy-skill-reading/SKILL.md";
pub const LEARNED_INDEX_RELATIVE_PATH: &str = ".agents/skills/instafy-learned/SKILL.md";
pub const LEARNED_BLOCKS_DIR_RELATIVE_PATH: &str = ".agents/skills/instafy-learned/blocks";
pub const LEARNED_USAGE_RELATIVE_PATH: &str = ".agents/skills/instafy-learned/USAGE.json";
pub const BOUND_SITES_RELATIVE_PATH: &str = ".agents/skills/instafy-bound-sites/SKILL.md";
pub const BOUND_SITES_CHEATSHEET_RELATIVE_PATH: &str =
    ".agents/skills/instafy-bound-sites/references/cheatsheet.md";
pub const WEB_RESEARCH_RELATIVE_PATH: &str = ".agents/skills/instafy-web-research/SKILL.md";
pub const COMPARING_RELATIVE_PATH: &str = ".agents/skills/instafy-comparing/SKILL.md";
pub const GETTING_AROUND_RELATIVE_PATH: &str = ".agents/skills/instafy-getting-around/SKILL.md";
pub const WEB_RESEARCH_LINK_ONLY_RELATIVE_PATH: &str =
    ".agents/skills/instafy-web-research/references/link-only-sites.json";
pub const INTERACTIVE_ARTIFACTS_RELATIVE_PATH: &str =
    ".agents/skills/instafy-interactive-artifacts/SKILL.md";
pub const RESEARCH_TEAM_RELATIVE_PATH: &str = ".agents/skills/instafy-research-team/SKILL.md";
pub const RESEARCH_TEAM_RESEARCHER_RELATIVE_PATH: &str =
    ".agents/skills/instafy-research-team/references/researcher.md";

const DEFAULT_LOOKBACK: usize = 25;
const MAX_LOOKBACK: usize = 200;

// Hard limits enforced by the runtime (not only by model instructions) to keep
// workspace memory from ballooning and degrading subsequent runs.
const MAX_INSTAFY_MD_BYTES: usize = 10_000;
const MAX_LEARNED_INDEX_BYTES: usize = 6_000;
const MAX_LEARNED_INDEX_BLOCKS: usize = 20;
const MAX_LEARNED_USAGE_ENTRIES: usize = 500;
const USAGE_DEDUP_WINDOW_SECS: u64 = 6 * 60 * 60;

// Very simple "cold storage" thresholds; meant to be generic and safe. Higher-level logic
// (merge/dedupe, demote narrow blocks, etc.) stays model-driven. This is just downward pressure.
const COLD_BLOCK_UNUSED_TTL_SECS: u64 = 14 * 24 * 60 * 60;
const COLD_BLOCK_LOW_USE_TTL_SECS: u64 = 45 * 24 * 60 * 60;

// Each `LEGACY_*_SHA256` list holds the SHA-256, in lowercase hex, of the exact bytes of every
// earlier copy of one bundled file, oldest first: a scaffold replaces a workspace file only while
// it is one of them, unedited (`upgrade_bundled_skill`). A change to a bundled file adds the digest
// of the file as `main` has it, the next `vN`, under a line on what the change did. From the
// repository root this prints that entry (`<path>` under `packages/runtime-agent/assets/instafy/`):
//
//   printf '    "%s", // vN\n' "$(git cat-file blob origin/main:packages/runtime-agent/assets/instafy/<path> | shasum -a 256 | cut -c1-64)"
//
// An old file longer than `LONGEST_EARLIER_COPY_BYTES` raises that bound to its length: an upgrade
// reads at most `EARLIER_COPY_READ_CAP` bytes, and the build fails if the cap falls below it.
//
// The earlier copies of `AGENTS.md`, `CLAUDE.md` and `INSTAFY.md` are also kept whole, one file for
// each digest, as `legacy/agents-doc-vN.md`, `legacy/claude-doc-vN.md` and
// `legacy/instafy-doc-vN.md`, since the local-engine preflight test checks every one
// (`claude_code::preflight`; `kept_earlier_copies_hash_to_their_listed_digests` checks the
// pairs). A change to `AGENTS.md`'s "Reading the web" section also adds the copy from before it
// to `EARLIER_AGENTS_DOCS_WITH_THEIR_OWN_READING_THE_WEB`
// (`every_earlier_reading_the_web_section_is_known`).
const INSTAFY_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/INSTAFY.md"
));
/// The SHA-256 of each earlier bundled copy of `INSTAFY.md`, which a scaffold may replace. A
/// space's own memory (its snapshot, constants, workflows or preferences filled in) is an edited
/// copy, and is kept.
const LEGACY_INSTAFY_SHA256: &[&str] = &[
    // The first bundled copy.
    "e0179f7f097f606a79d6395fc54685b6b97e487fcd069cff5fbd18f8c9992073", // v1
    // From before it stopped telling every turn to load the memory its prompt already holds (a
    // "Start-of-task ritual" that preferred `python AGENTS.py`, and "first discover what
    // skills/tools are available"). It was written only into a space that had none, so a space
    // whose files this runtime keeps (a Desktop folder) kept it in every turn's snapshot.
    "75d388085c43f624ae7f7878071d902aae735556d870ab43d1cd38384ef5f492", // v2
];
/// Whether `text` is a copy of `INSTAFY.md` Instafy ships, the current one or an earlier one: its
/// snapshot, constants and workflows still hold placeholders, so it says nothing of the space. A
/// copy a space filled in or edited is not.
pub(super) fn is_bundled_instafy_doc(text: &str) -> bool {
    text == INSTAFY_TEMPLATE || is_earlier_copy(text.as_bytes(), LEGACY_INSTAFY_SHA256)
}
/// The `AGENTS.md` Instafy ships now.
pub(super) const AGENTS_DOC_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/AGENTS.md"
));
/// The SHA-256 of each earlier bundled copy of `AGENTS.md`, which a scaffold may replace. A team's
/// own `AGENTS.md`, or an edited copy, is kept.
const LEGACY_AGENTS_DOC_SHA256: &[&str] = &[
    // From before it said how replies speak (no ports, process ids, paths, tool names or error codes).
    "48cdab987022c56c47b229ec45cdee17eb5a0013bb63f34842b88cf92b43b7bf", // v1
    // From before it said to tell what was done, not what the tools saw ("The browser was blank, so…").
    "96f8a78caa8c0e19fc8911bda853ba1dbb0ed1ebcdb6f8f77e4ee94d7d6cf801", // v2
    // From before it named inside words a reply leaves out ("the shared browser", "placeholder rows").
    "b86255edbf11a1cfec5cc915a8e7f298a34d5c42623ed254d9a6b69403608f06", // v3
    // From before a fact no page stated said "not checked", a reply named only steps its turn
    // started, and "I can't search the whole web here" replaced "search key" and the like.
    "4102bb4676db3c44f259b1086bdcc7da9ee756eaebec4f19f7786f4e70e88415", // v4
    // From before a command still running (a `session_id` and no `exit_code`) was waited for
    // before the reply.
    "5198f071dfdae612c21ab8e5da8faca57882f0e6e71ec78219df130263b7d255", // v5
    // From before a reply said what was made, not what a page check found or passed.
    "a484416359d6b053a996cf72290309ca8c51063a378e71e39635d54ac84c9b33", // v6
    // From before `exec` printed a command's whole result (`text(r)`), not `r.output` alone.
    "86e9ca24aef061c98a8d0019d75ebb5e6dc6c4c4c6f16dcd2062eb3ca3c281cb", // v7
    // From before one rule (never describe the turn itself) replaced the examples of what tools saw
    // and inside words, and a reply said which page it didn't reach.
    "86d2ddff9d79a71e9b5b6b887a9afe369f8fe74c0adaccfbb24f2ab6ffae7b0f", // v8
    // From before a bare "keep going" carried on what the chat left open, never a change the
    // person stopped or undid, and said which.
    "e8cd3518f8293ca4074028b72928fda98030115b9b02b4636d0c982e852d122e", // v10
    // From before a reply said a site or page lacks something (a station, a route) only when a
    // page it read said so.
    "940cb0a2e7d62a3a4f2055d339bacd1c372c6dcd158fdae70b44ee7464fbdef4", // v11
    // From before it stopped telling every turn to load the memory its prompt already holds
    // (`python AGENTS.py`, a "fast context load" and a `/learn` section).
    "47d543d9f23a77c762e4fa7a6ecc74a4d483a98ddbc8512d2a4e3ddac76a1459", // v12
    // From before a reply that didn't find something said where it looked or which page it didn't
    // reach, in place of a rule that only forbade saying a site or page lacks it.
    "d16dc7adf429ef000eb76eff50410fbebddfb18f15023ff1e676c6ef006ccb6f", // v13
    // From before a reply named none of its turn's tabs, checks ("validation passed") or limits ("I
    // can't use a browser here"), and said what is missing and what the person can ask for instead.
    "5cfa9f07530adbc93e70f8aef51c31cc163027d842e7bb4abdc5cdbebe1d5a53", // v14
    // From before a tip no page gave said "not checked" too, on the page as in the reply.
    "88b9e6567e9260bc5417126ddcd25bc252145425a177c248846f693dbd8ced81", // v15
    // From before a reply never asked the person to accept cookies or tracking.
    "57bb6972f54503c7f8a288a2303342a28ca2ea545bfd367162c416f283feca53", // v16
    // From before a turn read a public page only with `instafy web read` or a reading command a
    // skill names, never with curl, wget, python, node or another script.
    "5b7a70848ef7ff1dc9890c079dd01ffb1a7788d6ea5283db88266ce564001373", // v17
    // From before a reply that changed nothing said what it checked and why, under a rule of its
    // own.
    "a42cce1cf03c923c98bc91ca801958839d2395bfb8fccfb2185463829060abca", // v18
    // From before a reply never said a site or page lacks what it didn't find there, even of a page
    // it read.
    "8ca1b04a70639d33acb6eec3d1533a8abeb806421979df00a07bb5003f24ca86", // v19
    // From before what a reply didn't find, and a choice its request left open, had a rule each
    // in "Replies", and the rule for reading a public page was a section of its own ("Reading the
    // web") rather than a line of "Responsiveness".
    "9140c9a14e15cb6e83aa4428dda18cfd3bd9c39b85501718b362807c04b24bec", // v20
    // From before a public page was read with the AI's own web search too.
    "705f641d259b51f86b30a76edcd0c5ae69d074b22342cf3641a269a8671a230c", // v21
    // From before a web search's text was no page read: a public page was read with the AI's own
    // web search too, and a fact no page gave said only "not checked", never which web search found
    // it.
    "826cd906d7e028dcdb56708ab602478e3bda9c125e9bd71111a6eb92967bd47d", // v22
    // From before a reply that didn't find something said only what it didn't find and where it
    // looked, never which page it didn't reach.
    "61f97fc30581ca2d513d12dba2b742ed0928406304bf12bd99705f1d39832ae3", // v23
];
/// Whether `text` is a copy of `AGENTS.md` Instafy ships, the current one or an earlier one. A
/// copy a space edited, or a team's own, is not: its rules are the space's.
pub(super) fn is_bundled_agents_doc(text: &str) -> bool {
    text == AGENTS_DOC_TEMPLATE || is_earlier_copy(text.as_bytes(), LEGACY_AGENTS_DOC_SHA256)
}

/// The earlier copies of `AGENTS.md` whose "Reading the web" section is not the current one's
/// ([`earlier_reading_the_web_sections`]). A change to that section adds the copy from before it
/// here too, and takes out a copy whose section the current one says again: v21's, since its rule
/// came back.
const EARLIER_AGENTS_DOCS_WITH_THEIR_OWN_READING_THE_WEB: &[&str] =
    &[include_str!("legacy/agents-doc-v22.md")];

/// The `## Reading the web` section ([`super::READING_THE_WEB_SECTION`]) of each earlier copy of
/// `AGENTS.md` Instafy shipped whose section is not the current one's: how a copy a space edited
/// may still say an earlier version of that section's rules word for word.
pub(super) fn earlier_reading_the_web_sections() -> impl Iterator<Item = String> {
    EARLIER_AGENTS_DOCS_WITH_THEIR_OWN_READING_THE_WEB
        .iter()
        .filter_map(|text| super::markdown_section(text, super::READING_THE_WEB_SECTION))
}
const CLAUDE_DOC_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/CLAUDE.md"
));
/// The SHA-256 of each earlier bundled copy of `CLAUDE.md`, which a scaffold may replace. A team's
/// own `CLAUDE.md`, or an edited copy, is kept. The one-line `@AGENTS.md` file bundled before these
/// is left out: a repository can keep exactly that as its own `CLAUDE.md`, and the upgrade matches
/// bytes only, so it cannot tell Instafy's old seed from a team's file.
const LEGACY_CLAUDE_DOC_SHA256: &[&str] = &[
    // From before its notes on `instafy preview open` and `instafy web search` covered a Claude
    // Code session Instafy starts from its chat: they said this session was not an Instafy job.
    "14dac3f5b67b7fd7c192bbd7bf20429964bb3637f21b9135b85591de7857cff8", // v1
];
const AGENTS_SCRIPT_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/AGENTS.py"
));
/// The SHA-256 of each earlier bundled copy of the learning policy, which a scaffold may replace.
const LEGACY_LEARNING_POLICY_SHA256: &[&str] = &[
    // From before it dropped its "Start-of-task ritual" (load the snapshot again, "Prefer
    // `python AGENTS.py`"), which a turn whose words route the policy read beside the snapshot
    // its prompt already holds. `/learn`'s own prompt still runs the script.
    "9afe10c05a1bb2e805c93ce100ab12d55a756c064873e59f3d944d297c9792e6", // v1
];
const LEARNING_POLICY_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-learning-policy/SKILL.md"
));
const GIT_CANONICAL_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-git-canonical-sync/SKILL.md"
));
const GIT_CANONICAL_CONFLICTS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-git-canonical-conflicts/SKILL.md"
));
const RUNTIME_FLAVORS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-runtime-flavors/SKILL.md"
));
/// The SHA-256 of each earlier bundled copy of the secrets skill, which a scaffold may replace.
const LEGACY_SECRETS_SHA256: &[&str] = &[
    // From before it said that no secret can be saved under a name the proxy uses.
    "ee68f601c60fad91e256959208848603abdc804519665d0460413d0428b66a3b", // v1
    // From before it asked for names that start with their product: it allowed a plain `TOKEN`.
    "80541ef81783a99d5b0b537cd31886804386abcb46a23aed4405a69c71bcaa33", // v2
];
const SECRETS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-secrets/SKILL.md"
));
const FRONTEND_PREVIEWS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-frontend-previews/SKILL.md"
));
// The bundled browser guidance used to ask before opening a browser. Since Oct 19
// Octo opens it on its own (v1). v2 is the copy from before `instafy preview
// check`, v3 the one from before `instafy preview open` showed a running site
// in Studio ahead of any public tunnel, v4 the one that allowed the preview
// host only after someone reported a blocked page, v5 the one from before
// sites in a preview asked Studio for the person's location, v6 the one
// from before it told sites how to be presented and followed, v7 the one
// from before the card could start a sleeping site again, v8 the one that
// named a fixed tunnel domain for Vite's allowed hosts, and v9 the one from
// before `instafy preview open --start` kept a site running after the turn (and
// before the location, Present and tunnel material moved to references/),
// v10 the one that said rerunning `instafy preview open` refreshes the card,
// v11 the one from before the card showed a picture and a summary of the site,
// v12 the one that had the reply report exit codes and a stopped site's process,
// v13 the one from before `instafy preview open --start` picked the site's port, which
// sent the person to the card and stopped a site with `kill`, v14 the one that had
// a reply say a check loaded nothing ("nothing was checked; say so"), not that nobody
// has looked at the page yet, and v15 the one that did not say a card's line comes from
// what its page shows. A
// workspace still holding an unedited earlier bundled copy of this skill,
// browser automation or skill import compat is upgraded; an edited one is kept.
const LEGACY_FRONTEND_PREVIEWS_SHA256: &[&str] = &[
    "e88535cb56f9bc04deae0dd0806be7c28975f2d26bafb8eb64d99a8de4b4f877", // v1
    "1256057a8289039f9335407e11aea126885e089ed47fd174a5e5b8582f59191f", // v2
    "164892f262d65c8d71fbff62408c0d0f93e24bb4126ca5b2283afc24255f9c55", // v3
    "f0598180ea5ccf9015b0538bc8dfaec847a8f38a5d8020db0dadf8f57856f7c3", // v4
    "c9a7d2f4b0f17a98af2651cc5480a9d47ddc614ca399b68516c77b7c091e9332", // v5
    "1884ea785cb316fa1a358b1b2e4652a5a98809051bce5d46a684e8f36d618789", // v6
    "7060a7d6cae978846d582796c47d2518ae757f0c3199890cf9d2be03d33c0d64", // v7
    "43dac04c652b69d9d386c2ce1b861862d088f924a8bbdbd06cbbf0cbe862458a", // v8
    "aaab5b62602c1d15fc090cdde3895f9cddccefa8d82c99f922235f182450d23a", // v9
    "746e10b5610cd46c65a14a4c81c65500ff9596991c27ab1114824ed23f32f646", // v10
    "603d2e40ea58c4a75d4117aff26544f4f68fc23f58e8c8bc5b74efb93ea1864a", // v11
    "3d92387b96821ee90f1c3c4dea5001e1c10d3ab260d7bd0d5bd900422b4a3d44", // v12
    "7453c96753b39a785cc60e1cf851a898a7c3f126eccbb91b27ca402ad03753bc", // v13
    "015fe67358cfb840fedc8eab454e8cd93ec55f20b2ffc30bb3b8ba62f9855d3d", // v14
    "87ef6f07aedda2b1856c2263b3aed5bfb71803abfaa3d12011e1dace778cae4f", // v15
    // From before a page made for the person (a map, a comparison, a page to share) was built per the
    // interactive artifacts skill, and a static file server served only other sites.
    "9529cfb84370dd54d2779cefc37de93fea5336b0e37b70db4b98d7b7a3fab55d", // v16
    // From before `instafy preview open --start` served a page's folder with no toolchain by itself:
    // it spelled out `python3 -m http.server` as the serve command, twice.
    "5aa8451a4fe47648ea4cf229c5028fe94964791119dde016706dc9518eeae4d5", // v17
    "f9c235a5c25bd8d73ffaef3803125e189ef878e0ca2415ce4c4d488432cff98e", // Before opt-in browser help for credentials.
];
/// What a previewed site asks Studio for (the person's location, Present and
/// Follow), read only when a site needs it.
const FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-frontend-previews/references/studio-host-messages.md"
));
/// Public tunnels for a preview, read only after the person agreed to a public link.
const FRONTEND_PREVIEWS_TUNNELS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-frontend-previews/references/tunnels.md"
));
const INTEGRATION_ONBOARDING_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-integration-onboarding/SKILL.md"
));
// The setup flow routes this skill into every kickoff, so a workspace still holding a
// bundled version that predates the browser offer, or the routing keywords for repo
// imports and auth failures (v4), is upgraded; an edited one is kept.
const LEGACY_INTEGRATION_ONBOARDING_SHA256: &[&str] = &[
    "2c3a8b61e2c08b628d8758bdd0764ae89d07dfe3f732d22614052197bcb3382d", // v1
    "6152f1bd2cf8d37cffd287e470439398964e24949cb96566062556d0ba93dd3c", // v2
    "15530c6f4d1f8af1b900df9c72618ba3198ab312b658640bd9f4ff139de0c511", // v3
    "0e4fcd538304f18eea1a729cbb5c5ab437bf7d6ddeef4b78190be0ecf180bb61", // v4
    // From before the button that continues after a sign-in was "Let Octo continue".
    "bb266b7871d4effbe92e7deddd5ef34c801635bb9143c8325a3862c7ae74c88c", // v5
    // From before replies stopped carrying suggestion chips.
    "6152a8b553c990148d3dac4c7b14869fb9e8d582efa35105a865d091d2f08fff", // v6
    // From before a browser card's task named the address it opens.
    "b7bebd038b8745dda7e5972feea722b58a9bf4f37f2ee91ea0f925dd2ee5ed6f", // v7
    // Before incoming events had a separate owner setup flow.
    "65f4888cf08e0f0a1dafa225e8c47567ecbd103fcac784bbe591c1980cf67033", // v8
    "cad787aee9085ad1d38585a52250df6a87df61d66ca56226b0b20ef4e30937cb", // Before opt-in browser help for credentials.
    "4367aeb4f5c665997539569b0318186e1a7bfef348c1d100ca229126e244c0fb", // Before verifying saved access with the installed skill.
    "a15ce3fcb0b24f4aaeb1fddc6ad6891acd32f80997a2a128f5bea151ffa680e9", // Before private key entry in Desktop.
    "879af8c86b9805cc1a88827330c0154eb58da5311aeeac9dabed91c21123b8d2", // Before direct key saving in Desktop.
];
const BYOC_AI_CREDENTIALS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-byoc-ai-credentials/SKILL.md"
));
const COLLABORATION_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-collaboration/SKILL.md"
));
const AGENT_COLLABORATION_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-agent-collaboration/SKILL.md"
));
const GROUP_PARTICIPATION_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-group-participation/SKILL.md"
));
/// This controller-owned workflow must remain available when the main prompt
/// deliberately omits ordinary workspace memory.
pub(super) fn group_participation_policy() -> &'static str {
    GROUP_PARTICIPATION_TEMPLATE
}

const CONVERSATION_HISTORY_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-conversation-history/SKILL.md"
));
const LEGACY_CONVERSATION_HISTORY_SHA256: &[&str] = &[
    "c5344f5fce45544bcd3bc9f4d7bc2152bf1a6a158c59595cab1a045edb40bacc",
    "c61b750b7158c3d1e3d4d677f3887cc508cc85a72b64ec89021383c35a604f2d",
    "eea4ec95f68b7df75d9e2a3e88d7ac0aa7654e1f9e20922ab1e16d0850d29a1c",
    "c33c4b86fc1e78795974e049cd454f57b0bdfe00e9c88cbc9196a7d4efbbb6c2",
];
const DIAGNOSTICS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-diagnostics/SKILL.md"
));
pub(super) const SPACE_REVIEW_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-space-review/SKILL.md"
));
// The digests of frozen previous built-in content: an exact migration baseline, never projected as
// a skill. Preserve user edits rather than treating a familiar name or partial match as managed
// content.
const LEGACY_SPACE_REVIEW_SHA256: &[&str] = &[
    "e980c51dcfc4de5042ca4d148e2eed80ebd26906ab29979cf9df0389fe9409d6", // v1
    "c3ffbff7d4ce7f67f43664f2c6cae359540ae5d80554163398dec0dacb00c4d5", // v2
    "415bba2222ae161bea6bca1fd7347220205a8f703e082b5bf018d243de6ac297", // v3
    "429d120eb04d8496a4a4f8895250feb31e2cde4176582eb0583b17614c1288ee", // v4
    // Before scheduled reviews could consider connected chats.
    "8062916ad3e050d080f44f1655af91129f13a5e827e811f7a6c0539fb13ee933", // v5
    "209aae69152d09646978101519ffa19bd4a9a469f4629b8bb8043fa0f6a13660", // v6
    "c917ddf46e87e354992763d1fa936c3ddcc6b57a046ae16b544d47ff8483a37e", // v7
    "9af41297524ee3507ae7152d44600eb8266c69338ebc65c0773729ec653f086d", // v8
    "0709d6aa606e18160b58c8d9bf32da847e3499b96e924711c3f016219e646f01", // v9
    "25bf591048f586f37ac3f1fd2f3eeeca5d151d9ca510c6ca414173b0f31f0128", // v10
];
const DIAGNOSTICS_OPENAI_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-diagnostics/agents/openai.yaml"
));
const LOCATION_SHARING_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-location-sharing/SKILL.md"
));
const AUTOMATIONS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-automations/SKILL.md"
));
const LEGACY_AUTOMATIONS_SHA256: &[&str] = &[
    "641567ce895132d95f6692eac9ae17e0981d9c9f308a5cfe06497b2148ba59f9", // v1
    "fb512bdc31d281fba67c1ed78031b706de67013b0afb0a07477458aba460b54b", // v2
    "25d0f32caaf2bcbe5ae64f0398745f52eac955507468322e7ba603955629b881", // v3
    // From before it named the fastest repeat, a source for each result and the daily prompts.
    "e1cddf3f688c1945fcc8325d0dcb1d8426e53fccc848cf97878eec3326efa64d", // v4
    // From before it asked with buttons about a repeat faster than every hour.
    "02e465c1e6838f2755edb128a79a9364a8098e715316099ff71df8c24bbfd5d1", // v5
    // Before the guide distinguished a schedule from permission to review connected chats.
    "88fd8efcaf05865f4ede08adb615fa5a35b58f81f9ba09f493cebe785c014e64", // v6
    // Before incoming events had a separate owner setup flow.
    "2668da7ef3b4c688bd5780f7f9af1a178aad59b9746daf43d0823eea963ab262", // v7
    "0a8b9af847f7fbb2b301f97910ce4420024176fd0d2bf2ab08e30ff880926fe0", // v8
    "3ddea65a56bf6204f64fca538d9058f8918ea413ebacc7d36142525a1c01a88f", // v9
    "802a943686629f89350d8d67c17038bbbac4e3f885b44fc9f880fd390587f24b", // v10
    "1f8d73614d74aab8f9f42b5c989a7ed562ecebbd398c35cc2b33b2c9717bd99d", // v11
];
const PERSISTENT_CONTEXTS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-persistent-contexts/SKILL.md"
));
/// How Octo builds bound sites (`instafy bind`): live pages whose script buttons stream records
/// back to every viewer, and whose Ask Octo buttons Studio sends as the clicker's own message.
const BOUND_SITES_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-bound-sites/SKILL.md"
));
const BOUND_SITES_CHEATSHEET_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-bound-sites/references/cheatsheet.md"
));
/// The SHA-256 of each earlier bundled copy of the bound-sites skill and of its cheat sheet, which
/// a scaffold may replace. A copy someone edited is kept.
const LEGACY_BOUND_SITES_SHA256: &[&str] = &[
    "a763bde102c405b9682f920a3221369bbdb468246078d721d2393dbd82f196a8", // v1
    // From before each value cited its page and day, and a filter listed unknown values apart.
    "c7597d35040c3e64c7a2094c45b61187164cba7e33403a0fb98485394c650600", // v2
    // From before one `instafy preview open --start` picked the port, served the site and showed it.
    "d01addd6a4d4b252e8c8eee850f18b1c9081a3f898d2285ed81b3f92b45f938a", // v3
    // From before the card's command went into the site's folder (it said "from the site's folder").
    "b1b553540498a1988cdd1698bb92656057dd8ae4694cef5cffc5e1627fe18456", // v4
    // From before every saved change reloaded the open views of the sites it changed, so a turn
    // ran no `instafy bind command <dir> reload '{}'` of its own.
    "4078509aac054fe9d996c577ec6572bc8fa9b825d7cbb4bbb5b2df81a13c5b97", // v5
    // Before action discovery and generated or custom forms.
    "efce305856089dd1692cb3c79c0ead0f3a6000dbf473cc501eaa8e1ff61a8c91", // v6
];
const LEGACY_BOUND_SITES_CHEATSHEET_SHA256: &[&str] = &[
    // From before each value cited its page and day, and a value never was a dash.
    "fa5257fec72c0cd7ca773650bdd4e2d99ee2e04c10b1e40a6ca20d8a81c9494d", // v1
    // From before one `instafy preview open --start` picked the port, served the site and showed it.
    "ef63cbc25f2d0e14f37c7dfc6d7c36fba47087eecf014baa3ee895e504ba8226", // v2
    // From before a value not found on a page read said where it was looked for ("price not found
    // on maker.com's page", "Not found · checked …"), not that the page lacks it.
    "28627b17f79248af8a06f81330d7e86265d3f456239f2742d95c357a12052b4f", // v3
    // From before every saved change reloaded the open views of the sites it changed, so a turn
    // ran no `instafy bind command <dir> reload '{}'` of its own.
    "3cf3198c46ab196a2727ad3bdd25f40330e4355f5adc3420e56c0fe488e7fb82", // v4
    // From before a comparison's line under its title came from its own sorts and cells (it asked
    // for a lede with "the biggest unknown").
    "44aa39123adc79dbab9c253b1d04491cfdeada35e957043304497907e2883540", // v5
    // From before a comparison named what each row is still missing once, in its footer, not
    // under its title.
    "7399e554e18fce2c87c6c012b262b459a12f3596ab5fa374952868b5245fb11d", // v6
    // From before a fact only a web search gave kept `"viewer": "provider search"`, so its page
    // drew it "from a web search", never as checked, and no limit or sort counted it.
    "6ee191db7370c31d57111cf5f2b6496765f1344c97b9e877dad380363dfc35fa", // v7
    // From before a value said how it was read (`viewer`), so a page called "checked" only a value
    // read on its page and showed any other one's page alone.
    "a77f0bc3e09ca632f6b23284f448722110f839a73db4788922f3d801c90cf93e", // v8
    // Before using one schema for typed actions, generated forms and HTML.
    "f1afd4eb5165f05e8296a37554d9951d4c4116b671109007c4c80da4ec780e14", // v9
];
/// The hub for pages people tap through: it picks the builder from the installed skills (a skill
/// pack's own skill, bound sites, or a starter site) and shows the result as a preview card.
const INTERACTIVE_ARTIFACTS_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-interactive-artifacts/SKILL.md"
));
/// How a lead splits research of many items into parallel lanes with a handoff file each, then
/// builds one page from the files; and the rules a lane follows.
const RESEARCH_TEAM_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-research-team/SKILL.md"
));
const RESEARCH_TEAM_RESEARCHER_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-research-team/references/researcher.md"
));
/// The SHA-256 of each earlier bundled copy of these skills, which a scaffold may replace. A copy
/// someone edited is kept.
const LEGACY_INTERACTIVE_ARTIFACTS_SHA256: &[&str] = &[
    // From before a page of options cited each value and listed unknown values apart from a filter.
    "79e8b29fc2bf6f8532daf1b193638c5ac134f8a923f3cc29d23752eace2faf4d", // v1
    // From before a candidate nothing could be read for stayed a row, so a page of options was never empty.
    "d06bab7545b8c8b3304979c0ad148970d60c9a1da8da5b7544f7400281edf8a8", // v2
    // From before one `instafy preview open --start` picked the port, served the site and showed it.
    "76c8611ec09f83b406ccbe4763946fc2df33df9c45bfb88832940f0f0d0e9d57", // v3
    // From before a page written by hand followed light and dark mode.
    "98573dbe99853a5ce95d4cc7749aaba7c88ab4ac1ea2618ab0a0fe1acf806765", // v4
    // From before a value cited only a page that gives it, a lede said only what a page read
    // says, and no sort was by a value no row has.
    "d8465c360ee7fec70ba44fde87acb2e8bb5b9ef91fdace7e18fdf354f764e947", // v5
    // From before a request for a small page, or for something as a page or on a page, matched this skill.
    "1c1a766b2af97c82f81c9bcadba04f3ed933f73a74db98d391b55078c6221310", // v6
    // From before the card's command went into the site's folder (it said "from the site's folder").
    "d55993395c3f07f9a2fab298ec6a4759b0614a1d3f9ab0d8734a17eed0260a8b", // v7
    // From before the card came before the check, so a failing check never held it back (it said "Check before
    // the card").
    "4bbca0c8063e7cac4d3726e3e274b7708df695f480bb71f46628202a1d953f75", // v8
    // From before a page said what phone-first means: never wider than the screen, one column when narrow.
    "3fedf02a9b255df4a08f9f64ef0af37772aca905a6bfd4d325d06bb1c196f8ad", // v9
    // From before a reply about a page to share said who can open it and how to get a link, not as
    // an assumption, and replies to send nobody sees went.
    "142aa8770e478ef474e5d13328fbdb3c67032d95317aa23c919053b40266ea37", // v10
    // From before a value nobody found said where it was looked for ("price not found on
    // maker.com's page"), not that the page lacks it.
    "043f1637b3a280e450c9a6a58b9be0eb74d726eec2801d3e99e2fc2010d0ce9f", // v11
    // From before "comparison" routed here, a follow-up changed only the site its own chat made, a
    // page asked for from what Octo knows said so ("from": "memory"), and an item whose own page
    // wasn't opened, the lede's missing items and a tip from no page each said what they are.
    "ca585be1c8a0a3dd9e3b4e1246b50942a2b6a54a18700fd67818a7ebd6b8fd62", // v12
    // From before whose page a turn changes was said only in every writing turn's instructions,
    // with the space's pages and the chat that made each, a reply's `Assumed:` line was only for a
    // default the person didn't give, and a note on a page said where Octo looked, never its tools.
    "8d54d0d731688651f853ec4ea67ebcbb7abc61994d74008847d67a8aad7a10ab", // v13
    // From before every saved change reloaded the open views of the sites it changed, so a turn
    // ran no `instafy bind command <dir> reload '{}'` of its own.
    "dd0ce7dbc5ec3be029ef3fcd82c60582f1a46a527c55b929eb8eea756e17fbf4", // v14
    // From before a check that passes posted a bound page's card (it said "Post the card first"
    // for every page), and before the page, not the lede, named what's missing.
    "63a4115c45ff9c129387a4a02fb340c91ca76a8aa656eed84c9021de283ebcde", // v15
    // From before a comparison's line under its title came from its own sorts and cells (it said
    // "The lede: the verdict, saying only what a page you read says").
    "44aa31e6f089e2f06ce8906f9895bbde4339a7d3324cddcb202e3c73520a2f96", // v16
    // From before the card command of a page with no builder skill took no `--serve-cmd` (it said
    // "The serve command is the builder skill's.").
    "078c79ea4bc777e8ad725bbbb14d516fba7cc60df2bd21a34cdd73d8ad36762d", // v17
    // From before a value nobody found was said as `instafy-comparing` says (it said where Octo
    // looked, also of a value only Octo's browser looked for), and prices and reviews per item
    // were the research skill's "Comparing items".
    "d4b1670d5227367f66e66ba851435063e9e61be330eb8450319eb682b4710114", // v18
    // From before a comparison got a `sort` entry for each amount the person compares by, so the
    // line under its title names the option each puts first (its sort counted as one nobody asked
    // for).
    "7366b1698a311026f5cbd71dd0b31e1874a14b4ef085a0777d83738c869c61e6", // v20
    // From before `AGENTS.md`'s "Replies" said, for every turn, what to do with a choice the
    // request leaves open (it said "Never stop to ask before building").
    "d1343227c3c3db58e8d742098ffff1ef58d92ced1df21953cbf7bcaa2e1bdee2", // v21
    // From before a page's captions came only from the starter's `site.trust` or `site.cite`,
    // never typed, and a fact kept how it was read (`viewer`).
    "820a5231a8084be210d1719ece8a61dfce1e22459ab46227fb227c1c1f19f491", // v22
    // From before a message asking for a page made this chat's own, also when another chat has
    // one on the subject (the hub said nothing of it), a reply's first line said only what the
    // page has, and a value whose page couldn't be read said so in plain words.
    "bd05f625780168ea3207457768eb115e10af54cd705d23676b4b4c582dbb0dd2", // v23
    // From before a typed "checked <date>" held a page's card, as files from outside its folder
    // do, a tool nobody ran was captioned "not run" with no day, a page never said "I", and an
    // edit was followed by the check.
    "b067fc91eaf469f41628d5e6d8be9cda0e0012a423da782bae58226c8ff6110d", // v24
    // From before a reply's first line said what the page has as `instafy bind check`'s last
    // line counts it, and a value nobody read was "not checked", never "not stated in the page
    // read".
    "0c479d1a685a86b4258950d66dd3452134bb2bcd2e8dbd18336ae10b972eabc3", // v25
    // From before routing excluded programming uses of "map".
    "2ba107f52264e3e70470580b89662a190813e0d500d3a5f956df55613e7b9dc9", // v26
    // Version with map exclusions and without action forms.
    "39ceb9bc11cf0f641511609a2661d4031b4ecb6b2c2241ba3c57446606b7af40", // v27
];
const LEGACY_RESEARCH_TEAM_SHA256: &[&str] = &[
    "0855d10b442722d484f3c9fec42ba0f149fcf5102e55a6868170b0e0ab8d8fd2", // v1
    "2a92a3f468db351c5a8bb11a2c118bceb704240dd94bbd6d95130e9b8f7d6d23", // v2
    // From before the card came before the reconcile with `Expect:` ("Reconcile with `Expect:` before the card").
    "25130fa341ed4155754cce116ea227f3e9fc5f88ffe7d9f55c4bef578fe8ff46", // v3
    // From before a reply offered to add an item the page leaves out, not "among the 2-3
    // suggested replies", which the hub no longer asks for and Studio never shows.
    "3f02a00c089557a6a8d8fafdc19edbfd68e43ba64ba0064795396cffa4a948ba", // v4
];
const LEGACY_RESEARCH_TEAM_RESEARCHER_SHA256: &[&str] = &[
    // From before a lane read with the research skill and compared a product by its "Comparing items".
    "5d3c8566d41eab6c385b655c08571e81b6c7388a9cfbf278944397834adce929", // v1
    "0aae1ebc778a8cdbe0bc5c5d69246c515f5a1a84ab3e604df22cb5b4b8982bb1", // v2
    // From before a page robots.txt refuses left the site's other pages open, as its `tell` says.
    "0a2e42a92a7c1930649def05609d453690f6848b5a8052693d0294038412fc7e", // v3
    // Before removing Instafy-owned domain restrictions.
    "87ee59eaea826efe4cdc69c9ac701a5a71007dc3fd89380d084cc0f9fcfe033a", // v4
    // From before a product followed `instafy-comparing`, not the research skill's "Comparing
    // items".
    "1984eef149a5e0c937a6a58bcf90eb47723561851f31a63e79e9992a4d38ab93", // v5
];
const SKILL_ROUTER_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-skill-router/SKILL.md"
));
const SKILL_IMPORT_COMPAT_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-skill-import-compat/SKILL.md"
));
const BROWSER_AUTOMATION_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-browser-automation/SKILL.md"
));
const LEGACY_BROWSER_AUTOMATION_SHA256: &[&str] = &[
    "e60144bbfca772377fb6eda900eea65fc96e1aae8a93e168bf6a61f694cfe7c9", // v1
    "f275adb176e94199711cdd20033b9487824c6d1e373d76e075dedcca43a9650c", // v2
    "b6a1040b0b7d75fab30148cf1becb77c4caba441c7b26bb007d297a1b6d5d3ea", // v3
    // From before it said what Instafy's browser can reach.
    "a4cf7d51be8919abbf3017e0e331785d74d4a99f50366ce977bb4ad4af74ba1d", // v4
    // From before one card could carry several reads and return labelled findings.
    "2ed81c98edaeeb99df53659de7a64efb58297c69183fab8f1828b56c209aad4a", // v5
    // From before it pointed pages without JavaScript to `instafy web read`.
    "9af2bd8442246b6bc0a6c538bca20f3d6c0a25fce22b91e53c2cd4687a328261", // v6
    // From before the Personal Browser opened agent tabs.
    "23e115265618fb174be442950f72a6accf36b688be3f866ed8573933b3476a7c", // v7
    // From before the Shared Browser read a card's pages in Octo's own tabs.
    "063395dfb34b34d5feeac0c1a61a106399a260de7cb0630e2375654d16d9f60f", // v8
    // From before it said to take another route after a declined site.
    "05363eff56f8aabdfd4dc735d324c4522aefa625505d10cf7363f3be05563fc1", // v9
    // From before it said to give a failed step's plain reason, never a raw error code, and that
    // a Shared page another chat left is not this task's work.
    "ba185dd6cd387bf64127a5919ba802d00befa6752d2f890190d61082edd8754c", // v10
    // From before "Finding a page": a missing page's site search, another source after two
    // failures, own pages, "not checked", the names a comparison lists and a cookie banner's refusal.
    "48a0c11593659a2d34f02cfc0db02f6c5cc200b302e37b4c165978f1e8a8c5a2", // v11
    // From before a stopped page ended only that page, not the task, and another source a search
    // found was read.
    "6b98dadf2babd465c093c9d140021d86bd92f35a8b6b0d797bf78c64956affdf", // v12
    // From before a card's reads went one by one on the chat's own page, and the button that
    // continues after a sign-in was "Let AI continue".
    "b8ec06afc6c4a95f744d6b3a8b11ca66665dda5d7532abd4bdb96d3fbc069655", // v13
    // From before a sign-in the person asked for was opened and paused on, and the reply said
    // where the browser goes.
    "8949d1483c6f9baf2f4e4b86d6957315369388345f508e0aa7cb623358bedb51", // v14
    // From before a page that reads as busy got one more snapshot, then the place's own site.
    "412b7f796a679c8d9408b4db4db61e010ba30a4847ec99d1dac5e911e36279a8", // v15
    // From before a cookie banner with no reject button was left up and read under, and a
    // learning example clicked "I agree".
    "d9387b5dcf3af0bff0e6d470e0ac0edf0c345deb14f88b08c7b4b709c7a0ed26", // v16
    // From before a page that fails (busy, blank or an error page) sent the turn to the place's
    // own site in the same turn, in place of one more snapshot and two failed pages a site.
    "9cd23b2a0f428340077228e103b55a4be0f7be2e6363b550fd578be797edb630", // v17
    // From before a list (a select) was set with `choose`, never by clicking it.
    "2a7ac2e04b2b2ffc6273f878f9144190bd6a08f77685a2381000d148b152c857", // v18
    // From before a message that names the browser, or acts on a site, went straight to it.
    "a9cb1edab4674791a6f25cd31b5a3236afbf4102ee41ed93fa1e945a1d18a3d8", // v19
    // From before a message that carries on the chat's browser work went to the browser even when
    // public pages answer it.
    "633904d9e9497ee32a335e4dc9a25bb7641984ec36043f1dad4d6c4f2acac7bd", // v20
    // From before a route came from the operator's journey planner, its stations chosen.
    "d8a00bb382c86da5907862ef1a7dcd0c0b323aa3c7eacae9ec714b03e8d25c43", // v21
    // From before a comparison listed the models a page's menu names too, then opened each
    // one's own page.
    "5c57cc4430c18ad93fdd061cf435868d395e761210af9dcf9d606e5ea42e4979", // v22
    // From before a request to make a page, a map or a table with no site to use first stayed
    // out of the browser, research that ends in a page went to it from the first message, and
    // browser work that did not find its answer still carried on there.
    "78eb88428980573703fcfbbc2038c4e3b7dc28b5792165a5cc1ef07c1f83fd43", // v23
    // From before how to write a learned block, the owner-local tool, the Personal Browser's
    // own notes and what a browser script keeps in mind moved to
    // `references/learning-and-local-browsers.md`, so a browser turn carries the whole skill.
    "a67772385ad0888c63d93b63e1eb31f170c81a9fc764e75e58dfea7c72fbb5b2", // v24
    // From before a failed tool call was never repeated the same way (it was retried once, and a
    // failed first step was reported or repaired once), a list was set by the field `choose`
    // takes, a route was planned for the day and time the person travels, a page's links were
    // printed with its text, and a message that carries on the chat's browser work went to the
    // browser also when it needs what a page here says, if all it needs is what that work found.
    "fffe811dc8d8ea347088d7db8614e4c4c1e21099ec2b9a28502259505c43d7e1", // v25
    // From before a page never added a read only to the card's list, anything not read on a page
    // this turn (how far, how to get there, what is best) said "not checked" or stayed out, and a
    // bare "keep going" carried on what the chat left open, never a change the person stopped or
    // undid.
    "ee23cbb1691a8189a8dbbf8b24e0bd1d00c9555ca660123f0dbd283334f0e9d5", // v26
    // From before a route from a journey planner set its day and hour and pressed its button, a
    // form's own button left its prompt to the person, a page whose reading lists a cookie
    // banner's reject button pressed it before its next step, a bare "keep going" never carried
    // on a change the person stopped or undid on any route, carried-on work went to a build when
    // the chat asked for a page not made yet, and a page made from what the chat already found
    // stayed `direct`.
    "a150fcc2eeb5e0846bf6fa36da3ee280ee9229663762f26be8a844facc4077e2", // v27
    // From before a request to make something "on a map" was `direct` in a sentence of its own,
    // with the reason (a map's skill finds and cites its places itself), and a bare "keep going"
    // carried on what the chat's replies or page mark not confirmed, such as a route.
    "a0149b814e9d3d6b104c3164b7aae952cd58ba6e61286d448dab01dd066ab59c", // v28
    // From before a browser turn read one set of rules: its run instructions say how its browser
    // works, which steps are the person's and what asks first, and the skill keeps what they do
    // not say; lines for scripts and one-call checks ("stop there"), session kinds no turn can
    // make, a second findings format, a third copy of how a list is set and a building turn's
    // card (`no_shell_omits`) left what a browser turn reads.
    "af53e4382df8a96e2c45fbda5a1b336b2d793f4f87e2d66f9decc77d1c12af1f", // v29
    // From before a bare "keep going" never carrying on a change the person stopped or undid was
    // part of the `browser` route's line, not a rule of its own ahead of the routes.
    "4994ac37a71f7ab3a09c2baa8bb25d5b4a0a0ea0617523d007861cb965ae5f2d", // v30
    // From before a browser turn that carries on the person's own message left out what a
    // card's listed reads ask (`routed_omits`), and what page text may start and which pages end
    // a read moved from that section into "Core rules", which every browser turn reads.
    "f1aa09491c2cd2f91a978db36952d364d5274748e9842a4ef6bf729d698f285d", // v31
    // From before Instafy's browser declined a page's cookie banner itself, so a turn no longer
    // pressed a banner's reject button, or left one with none up, by a line of its own.
    "5ec022e5a4e1420c132dbc0e52a56bd6b40b0628bf0c668644b90416dcee8274", // v32
    // From before research that ends in a page went to the browser first unless it was a map or
    // a page made only from what the chat already found, a bare "keep going" with a page here
    // that marks something open was `browser_then_build`'s, a reply that was not the browser's
    // kept a message with the building turn only once the chat had a browser turn, a card for
    // what only this space holds said a change here is built after it, a card was asked for only
    // in a reply-only turn, and the routing step's `summary` went with the person's words in a
    // chat with no browser turn yet.
    "48733c1a635bcdabf41d0a86fb4a716fe4d86eeb2b8175862a2a85a5cf91200e", // v33
    // From before the routing step's `summary` named, by name and not by address, the items,
    // place or site the chat names and what to find, a bare "keep going" said nothing of a
    // change the person stopped or undid, a page stayed `direct` only when made from what the
    // chat found and confirmed, and a page with no address given was the official site of what
    // the task names.
    "53d7dafb71a7627d245bb92d0d40c3e676bd86ad0f39a9683120cbbc792a0ad3", // v34
    // Before native retrieval and removing Instafy-owned website restrictions.
    "ee9454d32596c9f4821230c652b428f92fe6fa35b82b8346b4aab41122cd208b", // v35
    // From before a change that needs what a web page says was `browser_then_build`, and one made
    // only from what this chat found and confirmed stayed `direct` as such a page does, with the
    // building turn's own reads and cards left to an answer in words, a map was a change of files,
    // and the routing step's `summary` went with the person's words in every chat, not only in
    // one with no browser turn yet.
    "7600de86a508f0fb2e9b0ff6b43c44cfe2916a0d524980ea4dc59c98e94000b6", // v36
    // From before a route from an operator's journey planner went to the stop the place's own
    // page names, read first, and said which stop it used.
    "d55840806966df0f16a33dc6b794a89dea45678b438b15442cf2b99534531f95", // v37
    // From before a map, a change in the person's own words to a page or map here and a page or
    // change made only from what this chat found and confirmed stayed `direct` in a line of their
    // own, not at the end of `browser_then_build`'s, and the routing step read that a routed
    // browser turn sees the person's words, not only their message.
    "fae6b5c91ab90b2037da55dfef569bd2906264f04342af7cd7681106bf9d8b65", // v38
    // From before a page was found at the official site of what the task names first and a
    // search engine only when the person named one or no official site was known, and a route's
    // finding named its end stop and whose pick it was, what it left out and when its legs ran.
    "e5eb327f0316fd913e79d94b6bc185ec6be7f8e7ea754722b08d69531fa35353", // v39
    // From before a cookie notice stopped being one of the person's steps to pause on: consent
    // left the line that lists them.
    "489ccdb69b800def1aeb5de7877b7f2a8b172ffa3ef857258f5c1a824cd0e07f", // v40
    // From before a route's line said what to choose in a planner with no page to read first,
    // and a core rule said that a form isn't sent until its button is pressed.
    "2e3a45c9892b7467044b4bce41f23e027d9cc94a3b23755b2088b7a1310d7823", // v41
    // From before routes and comparing moved into `instafy-getting-around` and
    // `instafy-comparing`, "Finding a page" gave one list of where to go when a page ends and
    // said how to write a finding's fact, a search engine was opened only when the person named
    // one, and the skill was for a page that needs the browser, not every page that would help.
    "1db5745ada853ed9ee18d5471053247c9c15bb65b9ff3b608c9e12a98a972c27", // v42
    // From before a page, or a change to one, asked for with values this chat's replies said
    // weren't found or confirmed was `browser_then_build`, checking the person's own account was
    // work on a website, and the routing section left out what the routing step's own
    // instructions already say (that the step can route to the browser, that a message with
    // attachments is never offered it, and that a card hands back to a build).
    "806b51ad3941d4f38a1113ccbdba2b3929db37a9f305625848744742843e2786", // v43
    // From before the skill was for using websites (forms, planners, bookings and availability,
    // sign-ins and accounts) and looking things up was the research skill's, a step only the
    // person may do (a payment or the button that books or buys, a cookie choice, a CAPTCHA, a
    // part of a page Octo can't reach) was said and highlighted for them, research that ends in a
    // page stayed `direct` when Octo can search the web and no site needs using first, and the
    // card's section and the browsers' names were shorter.
    "a33825a82341a5ecf662614546a29b02e26f996f725826f2a39a0eff0d858568", // v44
    // From before the routing section's first rule kept research with Octo unless a site must be
    // used first (an order's own status or items among them): research answered in a reply, a
    // rule or policy beside an order number or email among it, and, when Octo can search the web,
    // availability for dates at places nobody named; research that ends in a page when it
    // searches first too. A change to another chat's page stayed `direct` with no change, and the
    // routing step's `summary` named a page a reply here linked by its address.
    "ee989f9ea7da84be0cd9c8b7b1beb2f4b064a36dcb6dfcf5bbb0bcc5dc47b24b", // v45
    // From before a step only the person may do was highlighted only where `request_human_input`
    // can highlight it, and one it can't (one the snapshot doesn't list, such as one in a frame, a
    // button in the Personal Browser, and one after a CAPTCHA or bot check or on a link-only site)
    // was said by what to do, where it sits only as a page read shows it, and the page's link,
    // never as not accessible.
    "e3f50c3e063c07481fb5a4b139287ef510fbb19eb0b3f8b894937b4ea1445e15", // v46
    // From before research that ends in a page went to the browser first only where it doesn't
    // search first, the routing step's `summary` named a page a reply here linked by its address
    // whatever the person calls it, and a browser turn said "nothing found" or "covered" only
    // when a step said so.
    "1b498f26b8149ea803f2743b103da995051a4c772be2d7ab103bbac2bb5c8c46", // v47
    // From before a map's research stayed `direct` with the map, research that ends in a page
    // went to the browser first unless it searches first in Octo's own turn (the browser can't
    // search), the rule that keeps research with Octo stopped saying how its building turn reads,
    // and the person's own steps named the final button that pays or books and a sign-in their
    // request needs.
    "b3a2cf3065fc8baa1150eaa850a2db58017f5e8e62da86fe32d82fd3fc59c92c", // v48
    // From before the routing section put in braces the words that hold only until research
    // that ends in a page searches first (where it does, the routing step reads the section
    // without them), a page that reads as only its menu ended that page, and a browser turn's
    // reply gave each fact its page's link and the day it was read, and a status its time.
    "81901158dd35ed874b51ceb50194ef7f6e7e0818e3a69fcea62ff6dd479b8641", // v49
    // From before a reply said only what a step did, availability kept with Octo or sent to the
    // browser was at a place taking bookings (a town is none), and a browser finding's fact was
    // written briefly.
    "2a72c18d9ce8526aa13491e8fc6f3c3043eecd0b50355ada7541908a0d12b55d", // v50
    "bcd627f5ed2fa27f693b3b46b00761febdf5a21e6f8f0b063327398bb47f9dd3", // Before opt-in browser help for credentials.
    // Before distinguishing ongoing checks from interactive browsing.
    "5e400385fc74efeff19de70566d0cf66aa388b52b4f22b7beac9217bfad8386c",
    "33eb2c3a126ab9ac157cbe64d7c86bbc5e1d461f313992345051832295abe0a8", // Before device-only browser guidance.
];
/// What a turn with a shell reads of the browser skill only when it needs it: how to write a
/// learned block for a site and the cues a run reports for one, the owner-local `observe` tool,
/// the Personal Browser's own notes, and what a script that drives a browser keeps in mind.
const BROWSER_AUTOMATION_REFERENCE_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-browser-automation/references/learning-and-local-browsers.md"
));
const LEGACY_SKILL_IMPORT_COMPAT_SHA256: &[&str] = &[
    "a2606c5575668dbb21ed62a3cb4d3621a034a78d34f28edc966ea3982f9865e2", // v1
    "c9853bb34986a3c9b43fd11b45beab4c26f63b602f6e9aade87e3d0bfe9e31fa", // v2
    "25308d80d43ebaaf64b81615cd39177599c748243db8eadf98d360725c0a601f", // v3
    "0a6caa8877c3cefd687fb663db1f8ae69af59bc6b09d16f75c04f7b38ccf7b16", // v4
    // From before setup skipped the install of a skill whose command gets its own packages. That
    // change left this entry out, and a folder with this copy would have kept it.
    "a90ea8776a6dd5352bae26daddbeeb978251bf93877f4977be95336fdcd160d6", // v5
    // From before the guide taught a plugin's small file and settings table, and named itself for a
    // request to make one.
    "4151d1c937ab1df1eafdb673e35bbd468d48672dfd9f4d14838d4795fa25811c", // v6
    // From before the guide left room for both onboarding and the router.
    "76ced7786ae306caa4d71401c1a8504c0afcd67fd0b8399f33faa2580e1161f5", // v7
];
/// Which sources Octo reads for a fact, how many, how it cross-checks and cites them, and the sites
/// it only links to (skill-owned data, so the list is judgement a reader enforces, not code).
const WEB_RESEARCH_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-web-research/SKILL.md"
));
/// The SHA-256 of each earlier bundled copy of the web-research skill, which a scaffold may
/// replace. A copy someone edited is kept.
const LEGACY_WEB_RESEARCH_SHA256: &[&str] = &[
    // From before `instafy web read` was one of its readers.
    "000dafbd8f9f4fb23eed19e333ddcfec37bbbaabe979b51319858ca5a99d255d", // v1
    // From before link-only sites had kinds (no-agents, no-reuse) and a guided mode.
    "f5a7c3b058ab9d351fd71366bdd523594d3fd6a0d23b9e69f767d900432ea807", // v2
    // From before `instafy web search` was its way to search.
    "beaea7c6076a05f4af459f13502278ee6449cbc322725d9f41bb4d4398eaae77", // v3
    // From before reference search (Wikipedia, Wikivoyage, Wikidata) was one of its open sources.
    "e4f348d8cfce0f96e5021fced15db6b5ca5cbb07820b499884c33b3eba3d0c09", // v4
    // From before it said how to compare items: a price per item or why not, and the reviews asked for.
    "11bdbecbf013f4e8a285b7df842eb15b89572eca2897517bbe8b923a8b2738b0", // v5
    // From before a missing search key or a site that did not load never ended the task (pages read without a
    // search, "www." added or removed once, the page built with what was read).
    "dd6486ab57f2dca2481068c125c8f41ab5396d9f16d627a022cd89447c4a7a23", // v6
    // From before an item without a price was listed as "price unknown" (it read as never listed), two failures on
    // the official site sent the turn to an independent source, and a page of options had a row per candidate.
    "7038b3d4054a4093fc36a5294b6c7e0def1a6ddd622ebe1a720074c2d3ac855f", // v7
    // Before the controller shared configurable page allowances across helpers.
    "6131a52ee88683ff516ab80319d0ab3d3b76251c27e99d18c8ca5cd5dfb9143b", // v8
    // From before it pointed to the browser skill's "Finding a page" instead of keeping its own copy
    // of "not checked", the independent source after two failures and the rows a comparison lists.
    "39bacc4f0c4fd582892ada5780d1a3f6b6472e087e8d21b0788dadc0db8ad028", // v9
    // From before reviews came from a reviewer's home page and its links, never a guessed address.
    "1f4d88ce27e79e331e3f757afbde0103d787609b1b4c62fb3c232eea80639f7c", // v10
    // From before a stop was listed by the page that stopped, not its site, and the turn went on
    // as its `tell` says instead of to "a different source".
    "2a940da25186ed223e73a415f2fc9288d7eecaf102ccbef1a9fcae00914ac656", // v11
    // From before a count of the reviews found cited only those reviews.
    "61ce5c916cd969d14921282a91a0fd69984b302c6ff066e18d0b2fa322ad383e", // v12
    // From before it said that a browser turn's readers are its browser tools and the `instafy`
    // commands are for building turns.
    "3819f4c6babfe450699192e5ea4365d81f6456d1ab41b8fc8d871006af551f2e", // v13
    // From before a browser turn left out the readers, searches and page-building rules only a
    // building turn can use (`no_shell_omits`), and reading stopped "when material facts are
    // supported".
    "f79530826321c2a4fd40ab1ea08f1bdf9787da25abd0b9a0aee3f87ba9ba432b", // v14
    // From before what `instafy web read` marks, reports and returns, and a review search, moved
    // into the sections a browser turn leaves out (it read of a reader and a search it does not
    // have), and a price not read said where it was not found ("no price on <page>").
    "43789e1847701abf081e457d9abe3e232bac3940fad9fe5af021bce4745c5fed", // v15
    // From before a `request_browser` card was a reader only in a reply-only turn: a turn that
    // must change files has none.
    "6f1cb801c575b07a5e33c66941e18fb41c9b3bb69dce45e68b539e4889cad615", // v16
    // Before native retrieval on verified onboarded ChatGPT connections.
    "124d1d03f829cfd3c3644bf27d2eadc42710de4f9391bea371629aee49bdba62", // v17
    // From before comparing items moved into `instafy-comparing`.
    "536ac581e5242d364b7d7623571963a3504ea64c002cea729c2cfcd2f961a2ae", // v18
    // From before it was the one skill for looking things up, the AI's own web search came
    // first, and only for what is fresh or a page no source names when each search costs the
    // person credits, and a site closed to Octo was guided in words with its link.
    "9bd5a0da14d8c85257d27bfc2c2108028fb2ed7b5d60880eb049a99988ab8788", // v19
    // From before a search's own text was labelled as a web search's, never "checked" (it counted
    // as a page read), a page kept a search's fact only once its page was read or refused, and a
    // price no item page gave was searched for as "Finding sources" says, the AI's own web search
    // first.
    "3bd5d5159d5e678bfefa30f30dab0a0b5860d5e22e5217a53cb19d787fd6b266", // v20
    // From before a search's fact was said as one where the search is ("a web search on <date>
    // found: …", or its page read first), the key card went only to a person who asks to set up
    // search, a news question with no search read the subject's own news page, and a policy
    // question beside an order number, unnamed hotels and a price each had their own source.
    "4aeb4ed59b69b9d887c0ab7db7d91e90140a0ea2b3036bd3d893b1c498f99731", // v21
    // From before a browser card named each page by its address (a page read, a search result or
    // the official site of what the person named), not by what it is.
    "96e46987722cb9bdd4c0dff2803bdcd32a2a04a0380b5888fd717e3104bc26b5", // v22
    // From before a search's fact named the site of the result it came from, a site posing as an
    // official one was no source and no link, a link was the publisher's page, "cheapest" needed one
    // price below all others, news or a score with no search came from the subject's own page, and
    // the key card came from `instafy web search-key` for a person who asks to set up search.
    "2b9977b774663276901a2b05ad802a748a3172ec8b17fd590ba201d801fcf943", // v23
    // From before "checked <date>" was a reply's words and a page's helpers' to draw (never
    // typed), news or a score read its subject's own page before any search, a status or news
    // page was read without `--find` and a cut read again, and a page the reader couldn't read
    // ended in a few plain words, its link and one card, never how the reader was stopped.
    "72511d5584747120c02884281993ba896c3ffd3f335356e225a5d143788f04c7", // v24
    // From before news or a score read its subject's own page first and searched only for what
    // that page doesn't show, not only before saying it doesn't show it.
    "f46a0a94d9372f25358976fd656a9835ada840f0a46062cd891c04611163f682", // v25
    // From before a search's fact named its own result's site and date ("<its site>, <its own
    // date or "no date given">, via a web search: …"), not the search's day, each news item
    // linked its own article from the page's links, and a value a page lacks read "Not found"
    // with its page read, else a note saying why it wasn't checked.
    "04b3b785705d8c944e80f6bf8d8cf4169c0e3dd040484a1c94eb7350284913e3", // v26
];
/// How Octo compares items, for every reader and browser: which items, each one's own page, its
/// values and the reviews asked for, and what a value nobody found says. A topic of the browser,
/// research and page skills, under them in the skills tree.
const COMPARING_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-comparing/SKILL.md"
));
/// The SHA-256 of each earlier bundled copy of the comparing skill, which a scaffold may replace. A
/// copy someone edited is kept.
const LEGACY_COMPARING_SHA256: &[&str] = &[
    // From before a comparison searched first with the AI's own web search, reviews included,
    // and used the browser only for what search can't reach.
    "2215129e58e85d635731d72fa527346f37e921f43b083ae0f519143f7cd62a6a", // v1
    // From before "the latest" were the maker's newest in its own lineup, a value read on the
    // item's own page stayed beside another page's figure, and a price came from the product
    // page, or for dates from the place's own booking form.
    "ce1087c66c678cb4fcf2c07693b7aaa02f0ec79f6a3d17ce5dcf8f999ce82143", // v2
    // From before a review no page links to was looked for on up to two reviewers' own sites,
    // with no search, and counted as not found only once a reviewer's page was read, one no
    // reviewer's page could be read for was "not checked", and "I didn't find" was only for a
    // value looked for.
    "68e895d6befa87ac4f44e96f3822478037d3b4a11d39eb364e63f89ce4167906", // v3
    // From before a reviewer's home page with no review of the model was no look (its own search
    // box or reviews section was), two reviewers were tried in the same pass before a review was
    // missing, one a notice covered was "not checked", a spec toggle was opened before a spec was
    // missing, a page's part of a value filled its cell, and a sibling's page was no item's source.
    "5fa35c1d6eecce3ce207cfecdb2a9c611c39b790fba8cdb48ffe402ef79907cc", // v4
    // From before a value Octo's browser didn't find was a note saying why, or "Not found" with
    // a page only when a finding says it was looked for there, instead of "I didn't find", a
    // value in a part of a page nobody saw was "not checked", the review links an item's own page
    // gives were taken first, and a named item's own page never came from a booking or review
    // site nobody named.
    "2becbcbc5d228d86b03d3a0076be1dd66e633a97a90d8dffee490320effbe1f1", // v5
];
/// How Octo finds and gives a route between places, for every reader and browser. A topic of the
/// browser, research and page skills, under them in the skills tree.
const GETTING_AROUND_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-getting-around/SKILL.md"
));
/// The SHA-256 of each earlier bundled copy of the getting-around skill, which a scaffold may
/// replace. A copy someone edited is kept.
const LEGACY_GETTING_AROUND_SHA256: &[&str] = &[
    // From before a route was looked for only when the message asks for one, each stop was
    // chosen by clicking it in its field's own suggestions, the planner's button was pressed once,
    // and "no route" came only from the planner's own results.
    "c796aec8725dd590b9f3955bc90f7c44d5831ad75d14eff487433dc8db50bed9", // v1
    // From before a planner field the browser refuses as a secret was the person's to fill,
    // highlighted for them, and a planner nobody sent was "not run", with the last step taken
    // said and "again" only for a step of the same turn.
    "867ef76cbe062683760a4cc911c22648cccd47085f4c5f221a0adb67a94c1179", // v2
    // From before a planner whose fields never show, or one of whose fields is the person's,
    // gave way to the place's own getting-there lines in its words, a planner that showed no
    // fields in the chat was linked with the values to type instead of opened again, and a
    // click's answer that a field still holds what was typed meant a suggestion to click.
    "6a9f1c67e61de65a86dde32096e797d4931099c207c7719df1a25d7bf3a94173", // v3
    // From before a planner whose list opened with no suggestion was opened once from the
    // operator's own planner page or linked instead of typed into again, a step that didn't work
    // was said as the turn's own, the lines given when no stop could be chosen were each page's
    // own words (a city or tourism page's never the place's), with every line, stop and closure
    // it names, and a page asked for after a route turn carried that turn's lines.
    "cb6a748770dc88b2ebc1a25dd1d6e9fcd43a258abcacf75894e9c2dc7b8d5e5e", // v4
    // From before a cookie notice the browser couldn't decline over a planner was the person's
    // to decline, highlighted for them after the place's own getting-there lines, and a planner
    // a notice covered wasn't typed into again in the chat until they had.
    "4dd675492cbac099e2a8f770d799ec8c77f9fbdbf8ab157824a82f79d4c115ac", // v5
    // From before a cookie notice still over a planner after a fresh snapshot was named for the
    // person in words, after the place's own getting-there lines, instead of highlighted, and a
    // planner a notice covered was typed into again once no such notice covered it.
    "78dc1fdcb90b221bf3587e33c58cf13219269d615a30742c82516d99ce0b4e46", // v6
];
const WEB_RESEARCH_LINK_ONLY_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-web-research/references/link-only-sites.json"
));
/// The SHA-256 of each earlier generated site policy, which a scaffold may replace. Edited workspace
/// policies are kept. These three are kept whole too, as `legacy/web-research-link-only-vN.json`:
/// the controller's, the CLI's and the Shared Browser's tests read them.
const LEGACY_WEB_RESEARCH_LINK_ONLY_SHA256: &[&str] = &[
    // From before it listed the translators, caches and archives that serve copies of other sites.
    "3933791dc167fac9df1e8dbea4c4d5731e701efaeeb1d28c8606291e48fc7479", // v1
    // From before each site had a kind, the terms it rests on, and guided-mode links.
    "df6b966a5172f3ea30cbf400b37e5b3a245f12d22a79060c73b9d74513b5bb80", // v2
    // Retire the last curated domain list without changing workspace-owned policies.
    "ab7bb9dc142b8422b9dedc3fa309e70cbc77d34b1a6db0d9b910b5dd49164b14", // v3
];
const SKILL_READING_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-skill-reading/SKILL.md"
));
/// The SHA-256 of each earlier bundled copy of the skill-reading rules, which a scaffold may
/// replace.
const LEGACY_SKILL_READING_SHA256: &[&str] = &[
    // From before a turn read the skills it picks, and what they say to read, without caps:
    // "stop early", "at most 2 links", "more than ~8k characters … stop reading". Map turns that
    // carried them read the map skill's trip reference cut at 1,400 or 4,000 tokens, or never,
    // and built no plan (local tests, Nov 1 and Nov 4); one without them read it whole.
    "d701a2dd4f1c24b2ca5f9e597b079d89ec6a135b1004f9d19e1e385ce3013489", // v1
    // From before a turn read each skill it picks on its own and whole: turns read two or more
    // skills in one command under an output cap below their size, and the reads came back cut in
    // their middle, without the rules past the cut (local tests, Nov 23).
    "7cf60853350e52eee03ec478a9f0111220c9ab125019036a2326ba472999e8ca", // v2
    // From before the runtime gave a command that prints a skill a cap no lower than the most one
    // output carries (`whole_reads`): the rule asked the turn for no cap below the skill's size,
    // and turns still set caps of 800 to 3,000 tokens on such commands.
    "ed801f90d5b95d49725674b614c23530483202c7aca5c3b14d82a2040f169a38", // v3
];
const LEARNED_INDEX_TEMPLATE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/assets/instafy/.agents/skills/instafy-learned/SKILL.md"
));

#[derive(Debug, Clone)]
pub struct LearnOptimizerResult {
    pub changed_paths: Vec<String>,
    pub instafy_bytes_before: usize,
    pub instafy_bytes_after: usize,
    pub instafy_skip_reason: Option<&'static str>,
    pub learned_index_bytes_before: usize,
    pub learned_index_bytes_after: usize,
    pub blocks_total: usize,
    pub blocks_indexed: usize,
    pub usage_entries_before: usize,
    pub usage_entries_after: usize,
    pub usage_blocks_marked_used: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LearnedUsageFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    updated_at_ms: u64,
    #[serde(default)]
    blocks: BTreeMap<String, LearnedUsageEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LearnedUsageEntry {
    #[serde(default)]
    uses: u32,
    #[serde(default)]
    first_seen_ms: u64,
    #[serde(default)]
    last_used_ms: Option<u64>,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum LearnMode {
    Collect,
    Apply,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct LearnRequest {
    pub mode: LearnMode,
    pub lookback: usize,
}

/// Who keeps a workspace folder's bundled Instafy files (the project memory
/// scaffold) current.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum ScaffoldScope {
    /// A folder whose bundled files this runtime keeps: a Desktop folder, a
    /// runtime without a canonical remote, a test directory. The scaffold
    /// writes and upgrades them, and commits them only in a new or seed
    /// repository.
    Local,
    /// A hosted checkout of a git-canonical space. The controller's
    /// bootstrap commits the managed defaults to `main`, so once the
    /// checkout holds history beyond the seed commit the scaffold writes
    /// nothing there: its own copies would stay in the folder as unsaved
    /// work that every turn-end save keeps for recovery, and they would
    /// replace a person's edits to those files. A new or seed repository
    /// is scaffolded and committed as in [`ScaffoldScope::Local`].
    Canonical,
}

/// [`ensure_project_memory_scaffold_in`] for a folder this runtime keeps.
#[cfg(test)]
pub fn ensure_project_memory_scaffold(workspace_dir: &Path) {
    ensure_project_memory_scaffold_in(workspace_dir, ScaffoldScope::Local);
}

/// Writes and upgrades the bundled Instafy files in `workspace_dir`, unless
/// `scope` leaves them to the controller (see [`ScaffoldScope`]).
pub fn ensure_project_memory_scaffold_in(workspace_dir: &Path, scope: ScaffoldScope) {
    // The runtime's own skill pack files are never committed, so every space gets them on every
    // turn, a canonical checkout with history included (see `runtime_pack_files`).
    keep_runtime_pack_files_current(workspace_dir);
    if scope == ScaffoldScope::Canonical && holds_canonical_history(workspace_dir) {
        return;
    }
    let mut wrote_any = false;
    let instafy_path = workspace_dir.join(INSTAFY_FILENAME);
    let agents_doc_path = workspace_dir.join(AGENTS_DOC_FILENAME);
    let claude_doc_path = workspace_dir.join(CLAUDE_DOC_FILENAME);
    let agents_script_path = workspace_dir.join(AGENTS_SCRIPT_FILENAME);
    let policy_path = workspace_dir.join(LEARNING_POLICY_RELATIVE_PATH);
    let git_canonical_path = workspace_dir.join(GIT_CANONICAL_RELATIVE_PATH);
    let git_conflicts_path = workspace_dir.join(GIT_CANONICAL_CONFLICTS_RELATIVE_PATH);
    let runtime_flavors_path = workspace_dir.join(RUNTIME_FLAVORS_RELATIVE_PATH);
    let secrets_path = workspace_dir.join(SECRETS_RELATIVE_PATH);
    let frontend_previews_path = workspace_dir.join(FRONTEND_PREVIEWS_RELATIVE_PATH);
    let frontend_previews_host_messages_path =
        workspace_dir.join(FRONTEND_PREVIEWS_HOST_MESSAGES_RELATIVE_PATH);
    let frontend_previews_tunnels_path =
        workspace_dir.join(FRONTEND_PREVIEWS_TUNNELS_RELATIVE_PATH);
    let integration_onboarding_path = workspace_dir.join(INTEGRATION_ONBOARDING_RELATIVE_PATH);
    let byoc_ai_credentials_path = workspace_dir.join(BYOC_AI_CREDENTIALS_RELATIVE_PATH);
    let collaboration_path = workspace_dir.join(COLLABORATION_RELATIVE_PATH);
    let agent_collaboration_path = workspace_dir.join(AGENT_COLLABORATION_RELATIVE_PATH);
    let group_participation_path = workspace_dir.join(GROUP_PARTICIPATION_RELATIVE_PATH);
    let conversation_history_path = workspace_dir.join(CONVERSATION_HISTORY_RELATIVE_PATH);
    let diagnostics_path = workspace_dir.join(DIAGNOSTICS_RELATIVE_PATH);
    let space_review_path = workspace_dir.join(SPACE_REVIEW_RELATIVE_PATH);
    let diagnostics_openai_path = workspace_dir.join(DIAGNOSTICS_OPENAI_RELATIVE_PATH);
    let location_sharing_path = workspace_dir.join(LOCATION_SHARING_RELATIVE_PATH);
    let automations_path = workspace_dir.join(AUTOMATIONS_RELATIVE_PATH);
    let persistent_contexts_path = workspace_dir.join(PERSISTENT_CONTEXTS_RELATIVE_PATH);
    let skill_router_path = workspace_dir.join(SKILL_ROUTER_RELATIVE_PATH);
    let skill_import_compat_path = workspace_dir.join(SKILL_IMPORT_COMPAT_RELATIVE_PATH);
    let browser_automation_path = workspace_dir.join(BROWSER_AUTOMATION_RELATIVE_PATH);
    let browser_automation_reference_path =
        workspace_dir.join(BROWSER_AUTOMATION_REFERENCE_RELATIVE_PATH);
    let skill_reading_path = workspace_dir.join(SKILL_READING_RELATIVE_PATH);
    let learned_index_path = workspace_dir.join(LEARNED_INDEX_RELATIVE_PATH);
    let bound_sites_path = workspace_dir.join(BOUND_SITES_RELATIVE_PATH);
    let bound_sites_cheatsheet_path = workspace_dir.join(BOUND_SITES_CHEATSHEET_RELATIVE_PATH);
    let web_research_path = workspace_dir.join(WEB_RESEARCH_RELATIVE_PATH);
    let comparing_path = workspace_dir.join(COMPARING_RELATIVE_PATH);
    let getting_around_path = workspace_dir.join(GETTING_AROUND_RELATIVE_PATH);
    let web_research_link_only_path = workspace_dir.join(WEB_RESEARCH_LINK_ONLY_RELATIVE_PATH);
    let interactive_artifacts_path = workspace_dir.join(INTERACTIVE_ARTIFACTS_RELATIVE_PATH);
    let research_team_path = workspace_dir.join(RESEARCH_TEAM_RELATIVE_PATH);
    let research_team_researcher_path = workspace_dir.join(RESEARCH_TEAM_RESEARCHER_RELATIVE_PATH);

    let Ok(workspace) = WorkspaceDir::open(workspace_dir) else {
        return;
    };
    if workspace.create_dir_all(SKILLS_ROOT_RELATIVE_PATH).is_err() {
        return;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &instafy_path,
        LEGACY_INSTAFY_SHA256,
        INSTAFY_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &agents_doc_path,
        LEGACY_AGENTS_DOC_SHA256,
        AGENTS_DOC_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &claude_doc_path,
        LEGACY_CLAUDE_DOC_SHA256,
        CLAUDE_DOC_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(workspace_dir, &agents_script_path, AGENTS_SCRIPT_TEMPLATE) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &policy_path,
        LEGACY_LEARNING_POLICY_SHA256,
        LEARNING_POLICY_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(workspace_dir, &git_canonical_path, GIT_CANONICAL_TEMPLATE) {
        wrote_any = true;
    }

    if write_missing_memory_file(
        workspace_dir,
        &git_conflicts_path,
        GIT_CANONICAL_CONFLICTS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(
        workspace_dir,
        &runtime_flavors_path,
        RUNTIME_FLAVORS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &secrets_path,
        LEGACY_SECRETS_SHA256,
        SECRETS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &frontend_previews_path,
        LEGACY_FRONTEND_PREVIEWS_SHA256,
        FRONTEND_PREVIEWS_TEMPLATE,
    ) {
        wrote_any = true;
    }
    for (path, template) in [
        (
            &frontend_previews_host_messages_path,
            FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE,
        ),
        (
            &frontend_previews_tunnels_path,
            FRONTEND_PREVIEWS_TUNNELS_TEMPLATE,
        ),
    ] {
        if upgrade_bundled_skill(workspace_dir, path, &[], template) {
            wrote_any = true;
        }
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &integration_onboarding_path,
        LEGACY_INTEGRATION_ONBOARDING_SHA256,
        INTEGRATION_ONBOARDING_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(
        workspace_dir,
        &byoc_ai_credentials_path,
        BYOC_AI_CREDENTIALS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    // Keep built-in collaboration guidance current so new CLI capabilities (for example role
    // changes in addition to invites) are immediately available in existing pre-live workspaces.
    if write_file_if_changed(workspace_dir, &collaboration_path, COLLABORATION_TEMPLATE) {
        wrote_any = true;
    }

    if write_file_if_changed(
        workspace_dir,
        &agent_collaboration_path,
        AGENT_COLLABORATION_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_file_if_changed(
        workspace_dir,
        &group_participation_path,
        GROUP_PARTICIPATION_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &conversation_history_path,
        LEGACY_CONVERSATION_HISTORY_SHA256,
        CONVERSATION_HISTORY_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &space_review_path,
        LEGACY_SPACE_REVIEW_SHA256,
        SPACE_REVIEW_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(workspace_dir, &diagnostics_path, DIAGNOSTICS_TEMPLATE) {
        wrote_any = true;
    }

    if write_missing_memory_file(
        workspace_dir,
        &diagnostics_openai_path,
        DIAGNOSTICS_OPENAI_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_file_if_changed(
        workspace_dir,
        &location_sharing_path,
        LOCATION_SHARING_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &automations_path,
        LEGACY_AUTOMATIONS_SHA256,
        AUTOMATIONS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_file_if_changed(
        workspace_dir,
        &persistent_contexts_path,
        PERSISTENT_CONTEXTS_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_file_if_changed(workspace_dir, &skill_router_path, SKILL_ROUTER_TEMPLATE) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &skill_import_compat_path,
        LEGACY_SKILL_IMPORT_COMPAT_SHA256,
        SKILL_IMPORT_COMPAT_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &browser_automation_path,
        LEGACY_BROWSER_AUTOMATION_SHA256,
        BROWSER_AUTOMATION_TEMPLATE,
    ) {
        wrote_any = true;
    }
    if upgrade_bundled_skill(
        workspace_dir,
        &browser_automation_reference_path,
        &[],
        BROWSER_AUTOMATION_REFERENCE_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &bound_sites_path,
        LEGACY_BOUND_SITES_SHA256,
        BOUND_SITES_TEMPLATE,
    ) {
        wrote_any = true;
    }
    if upgrade_bundled_skill(
        workspace_dir,
        &bound_sites_cheatsheet_path,
        LEGACY_BOUND_SITES_CHEATSHEET_SHA256,
        BOUND_SITES_CHEATSHEET_TEMPLATE,
    ) {
        wrote_any = true;
    }
    for (path, legacy, current) in [
        (
            &interactive_artifacts_path,
            LEGACY_INTERACTIVE_ARTIFACTS_SHA256,
            INTERACTIVE_ARTIFACTS_TEMPLATE,
        ),
        (
            &research_team_path,
            LEGACY_RESEARCH_TEAM_SHA256,
            RESEARCH_TEAM_TEMPLATE,
        ),
        (
            &research_team_researcher_path,
            LEGACY_RESEARCH_TEAM_RESEARCHER_SHA256,
            RESEARCH_TEAM_RESEARCHER_TEMPLATE,
        ),
        (
            &web_research_path,
            LEGACY_WEB_RESEARCH_SHA256,
            WEB_RESEARCH_TEMPLATE,
        ),
        (
            &web_research_link_only_path,
            LEGACY_WEB_RESEARCH_LINK_ONLY_SHA256,
            WEB_RESEARCH_LINK_ONLY_TEMPLATE,
        ),
        (&comparing_path, LEGACY_COMPARING_SHA256, COMPARING_TEMPLATE),
        (
            &getting_around_path,
            LEGACY_GETTING_AROUND_SHA256,
            GETTING_AROUND_TEMPLATE,
        ),
    ] {
        if upgrade_bundled_skill(workspace_dir, path, legacy, current) {
            wrote_any = true;
        }
    }

    if upgrade_bundled_skill(
        workspace_dir,
        &skill_reading_path,
        LEGACY_SKILL_READING_SHA256,
        SKILL_READING_TEMPLATE,
    ) {
        wrote_any = true;
    }

    if write_missing_memory_file(workspace_dir, &learned_index_path, LEARNED_INDEX_TEMPLATE) {
        wrote_any = true;
    }

    if workspace
        .create_dir_all(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
        .is_ok()
    {
        // Directory creation isn't meaningful "write" for git, but helps avoid races for /learn.
    }

    // Commit the scaffold whenever it's present but not recorded yet (e.g. untracked on seed repos),
    // not only when this call wrote the files.
    maybe_commit_project_memory_scaffold(workspace_dir, wrote_any);
}

/// The length of the longest earlier copy any `LEGACY_*_SHA256` list holds: the browser skill's
/// v24. A digest of a longer file raises it to that file's length.
const LONGEST_EARLIER_COPY_BYTES: usize = 28_390;

/// How much of a workspace file an upgrade reads to tell whether it is an earlier bundled copy: no
/// less than [`LONGEST_EARLIER_COPY_BYTES`] or any bundled file now, which becomes an earlier copy
/// when it changes (`each_bundled_files_earlier_copies_are_different_versions`). A longer file is
/// an edited one.
const EARLIER_COPY_READ_CAP: usize = 64 * 1024;
const _: () = assert!(EARLIER_COPY_READ_CAP >= LONGEST_EARLIER_COPY_BYTES);

/// Whether `bytes` are exactly one of the earlier bundled copies whose SHA-256 (lowercase hex, as
/// `sha256_hex` gives it) `earlier` lists: the digest is of the bytes as they are, so a copy that
/// differs by a space or a line ending is not one.
/// Clears a space's folder that holds nothing but the bundled Instafy files, as this runtime's
/// scaffold writes them, and says whether it did.
///
/// A Desktop runtime that starts a space with no git remote seeds its folder with the bundled
/// files: the controller advertises a remote only with `GIT_REMOTE_PUBLIC_BASE_URL`. Once a
/// remote is advertised, the origin's first checkout refuses any folder with files in it
/// (`origin-http-server`, "workspace root is not empty"), so that runtime could never register
/// again (a local trial, Nov 20).
///
/// The bundled files are first brought up to date, as any turn in the folder would do. When
/// every file then matches a fresh scaffold byte for byte, removing them loses nothing: the
/// checkout brings the space's own copies, and the scaffold keeps them current.
///
/// A folder with anything else in it is left as it is, and the refusal stands: a file the person
/// or a turn wrote, an edited bundled file, or a symlink. A folder with a checkout
/// (`.instafy/.git`) is never touched.
pub fn clear_scaffold_only_folder(workspace_dir: &Path) -> std::io::Result<bool> {
    if workspace_dir.join(".instafy").join(".git").exists() {
        return Ok(false);
    }
    let own_entries = || -> std::io::Result<Vec<std::ffi::OsString>> {
        let mut names = Vec::new();
        for entry in std::fs::read_dir(workspace_dir)? {
            let name = entry?.file_name();
            // What the origin's emptiness check skips (`workspace_dir_empty`).
            if name != ".instafy" && name != ".git" && name != ".DS_Store" {
                names.push(name);
            }
        }
        Ok(names)
    };
    if own_entries()?.is_empty() {
        return Ok(false);
    }
    ensure_project_memory_scaffold_in(workspace_dir, ScaffoldScope::Local);
    let reference = tempfile::tempdir()?;
    ensure_project_memory_scaffold_in(reference.path(), ScaffoldScope::Local);
    let names = own_entries()?;
    for name in &names {
        if !same_as_scaffold(&workspace_dir.join(name), &reference.path().join(name))? {
            return Ok(false);
        }
    }
    for name in &names {
        let path = workspace_dir.join(name);
        if std::fs::symlink_metadata(&path)?.is_dir() {
            std::fs::remove_dir_all(&path)?;
        } else {
            std::fs::remove_file(&path)?;
        }
    }
    Ok(true)
}

/// Those of `paths` in `workspace_dir` that hold exactly what the scaffold writes there.
pub fn own_bundled_copies<'a>(
    workspace_dir: &Path,
    paths: impl Iterator<Item = &'a str>,
) -> Vec<String> {
    let Ok(reference) = tempfile::tempdir() else {
        return Vec::new();
    };
    ensure_project_memory_scaffold_in(reference.path(), ScaffoldScope::Local);
    paths
        .filter(|path| {
            same_as_scaffold(&workspace_dir.join(path), &reference.path().join(path))
                .unwrap_or(false)
        })
        .map(str::to_string)
        .collect()
}

/// Whether `path` is exactly what the scaffold wrote at `reference`: a file with the same bytes,
/// or a directory every entry of which is (Finder's `.DS_Store` aside). A symlink never is.
fn same_as_scaffold(path: &Path, reference: &Path) -> std::io::Result<bool> {
    let metadata = std::fs::symlink_metadata(path)?;
    let Ok(reference_metadata) = std::fs::symlink_metadata(reference) else {
        return Ok(false);
    };
    if metadata.file_type().is_symlink() || reference_metadata.file_type().is_symlink() {
        return Ok(false);
    }
    if metadata.is_dir() {
        if !reference_metadata.is_dir() {
            return Ok(false);
        }
        for entry in std::fs::read_dir(path)? {
            let name = entry?.file_name();
            if name == ".DS_Store" {
                continue;
            }
            if !same_as_scaffold(&path.join(&name), &reference.join(&name))? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    Ok(metadata.is_file()
        && reference_metadata.is_file()
        && std::fs::read(path)? == std::fs::read(reference)?)
}

fn is_earlier_copy(bytes: &[u8], earlier: &[&str]) -> bool {
    earlier.contains(&sha256_hex(bytes).as_str())
}

/// Writes the bundled `current` text at `path` when the file is absent or holds
/// exactly one of the earlier bundled copies whose SHA-256 `earlier` lists, and
/// reports whether it wrote. A workspace's own edit is kept, and so is a file
/// longer than [`EARLIER_COPY_READ_CAP`]; nothing is written through a symlink at
/// or below the workspace root.
fn upgrade_bundled_skill(
    workspace_dir: &Path,
    path: &Path,
    earlier: &[&str],
    current: &str,
) -> bool {
    let replaceable =
        match workspace_memory_io::read_prefix(workspace_dir, path, EARLIER_COPY_READ_CAP) {
            Ok((bytes, false)) => is_earlier_copy(&bytes, earlier),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            _ => false,
        };
    replaceable && write_file_if_changed(workspace_dir, path, current)
}

fn write_missing_memory_file(workspace_dir: &Path, path: &Path, content: &str) -> bool {
    match workspace_memory_io::open_file(workspace_dir, path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            write_file_if_changed(workspace_dir, path, content)
        }
        _ => false,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct LearnUsage;

/// Only unrelated prompts may proceed as ordinary chat. An invalid command still
/// belongs to the command lane, including when that lane is restricted.
pub(super) fn parse_learn_request(prompt_text: &str) -> Option<Result<LearnRequest, LearnUsage>> {
    runtime_contracts::learn_command_args(prompt_text).map(parse_learn_command)
}

pub(super) enum LearnAction {
    Apply(usize),
    Reply(Box<JobExecution>),
}

// A single-agent read-only turn can lack a write scope. Respect the lease's
// execution fields as well as an explicit scope, including on older payloads.
fn permits_memory_update(payload: &JsonValue) -> bool {
    [payload, &payload["metadata"]].into_iter().all(|fields| {
        let scope = super::write_scope_value_from_metadata(Some(fields));
        !scope.is_some_and(|scope| {
            super::write_scope_mode_from_value(scope).as_deref() != Some("unscoped")
        }) && !super::metadata_requests_write_scoped_workspace(Some(fields))
            && !["writeIntent", "write_intent"].iter().any(|key| {
                fields
                    .get(*key)
                    .and_then(super::parse_runtime_expectation_bool)
                    == Some(false)
            })
            && ![
                "workspaceMode",
                "workspace_mode",
                "executionMode",
                "execution_mode",
            ]
            .iter()
            .filter_map(|key| fields.get(*key).and_then(JsonValue::as_str))
            .any(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().replace('-', "_").as_str(),
                    "shared_read" | "read_only" | "readonly" | "plan_only"
                )
            })
    })
}

/// Resolve scans and unsupported commands without starting a model, creating
/// workspace files or running the optimizer. Apply can touch the whole space.
pub(super) fn prepare(job: &LeaseJob, prompt: &str) -> anyhow::Result<Option<LearnAction>> {
    let Some(command) = parse_learn_request(prompt) else {
        return Ok(None);
    };
    anyhow::ensure!(
        !super::is_bounded_job(job)
            && !crate::job_proxy_auth::is_terminal_command(job)
            && super::terminal_command_metadata(job).is_none(),
        "Browser, granted and terminal jobs cannot enter the learning command lane"
    );
    anyhow::ensure!(
        super::worker_input_routing::PendingContext::from_payload(&job.payload)?.is_none(),
        "pending worker replies require an ordinary human chat turn"
    );
    let reply = match command {
        Err(usage) => usage.execution(),
        Ok(LearnRequest {
            mode: LearnMode::Collect,
            lookback,
        }) => build_collect_execution(job, lookback),
        Ok(LearnRequest {
            mode: LearnMode::Apply,
            lookback,
        }) => {
            if permits_memory_update(&job.payload) {
                return Ok(Some(LearnAction::Apply(lookback)));
            }
            scan_execution(
                "This turn can't update space memory. Use `/learn collect` to see recent messages."
                    .into(),
            )
        }
    };
    Ok(Some(LearnAction::Reply(Box::new(reply))))
}

/// Writes, updates or removes this space's copies of the skill packs installed with the runtime.
#[cfg(not(test))]
fn keep_runtime_pack_files_current(workspace_dir: &Path) {
    super::runtime_pack_files::keep_current(
        workspace_dir,
        crate::skill_packs::installed_packs(),
        crate::skill_packs::node_on_path(),
    );
}

#[cfg(test)]
thread_local! {
    /// The packs a test's runtime has installed (none unless a test sets them).
    pub(super) static TEST_RUNTIME_PACKS: std::cell::RefCell<Vec<crate::skill_packs::InstalledPack>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(test)]
fn keep_runtime_pack_files_current(workspace_dir: &Path) {
    TEST_RUNTIME_PACKS.with(|packs| {
        super::runtime_pack_files::keep_current(workspace_dir, &packs.borrow(), Some((22, 11, 0)))
    });
}

fn maybe_commit_project_memory_scaffold(workspace_dir: &Path, _wrote_any: bool) {
    let Some(repository) = instafy_repository(workspace_dir) else {
        return;
    };
    if holds_history_of_its_own(&repository) {
        return;
    }

    let (name, email) = ensure_git_identity(workspace_dir);

    let scaffold_paths = [
        INSTAFY_FILENAME,
        AGENTS_DOC_FILENAME,
        CLAUDE_DOC_FILENAME,
        AGENTS_SCRIPT_FILENAME,
        LEARNING_POLICY_RELATIVE_PATH,
        GIT_CANONICAL_RELATIVE_PATH,
        GIT_CANONICAL_CONFLICTS_RELATIVE_PATH,
        RUNTIME_FLAVORS_RELATIVE_PATH,
        SECRETS_RELATIVE_PATH,
        FRONTEND_PREVIEWS_RELATIVE_PATH,
        FRONTEND_PREVIEWS_HOST_MESSAGES_RELATIVE_PATH,
        FRONTEND_PREVIEWS_TUNNELS_RELATIVE_PATH,
        INTEGRATION_ONBOARDING_RELATIVE_PATH,
        BYOC_AI_CREDENTIALS_RELATIVE_PATH,
        COLLABORATION_RELATIVE_PATH,
        AGENT_COLLABORATION_RELATIVE_PATH,
        GROUP_PARTICIPATION_RELATIVE_PATH,
        CONVERSATION_HISTORY_RELATIVE_PATH,
        DIAGNOSTICS_RELATIVE_PATH,
        SPACE_REVIEW_RELATIVE_PATH,
        DIAGNOSTICS_OPENAI_RELATIVE_PATH,
        LOCATION_SHARING_RELATIVE_PATH,
        AUTOMATIONS_RELATIVE_PATH,
        PERSISTENT_CONTEXTS_RELATIVE_PATH,
        SKILL_ROUTER_RELATIVE_PATH,
        SKILL_IMPORT_COMPAT_RELATIVE_PATH,
        BROWSER_AUTOMATION_RELATIVE_PATH,
        BROWSER_AUTOMATION_REFERENCE_RELATIVE_PATH,
        SKILL_READING_RELATIVE_PATH,
        LEARNED_INDEX_RELATIVE_PATH,
        BOUND_SITES_RELATIVE_PATH,
        BOUND_SITES_CHEATSHEET_RELATIVE_PATH,
        WEB_RESEARCH_RELATIVE_PATH,
        WEB_RESEARCH_LINK_ONLY_RELATIVE_PATH,
        COMPARING_RELATIVE_PATH,
        GETTING_AROUND_RELATIVE_PATH,
        INTERACTIVE_ARTIFACTS_RELATIVE_PATH,
        RESEARCH_TEAM_RELATIVE_PATH,
        RESEARCH_TEAM_RESEARCHER_RELATIVE_PATH,
    ];

    // Keep an explicit allowlist even when no file was written this turn:
    // setup can have stopped just before staging. Never run a pathless add.
    // Each path is a file of the scaffold. A folder in its place is not added: `git add` would
    // start a git of its own in a nested repository there that the index lists as a
    // submodule, and that one reads the nested repository's settings.
    let is_a_file = |path: &&str| {
        let file = workspace_dir.join(path);
        file.exists() && !std::fs::symlink_metadata(&file).is_ok_and(|metadata| metadata.is_dir())
    };
    let mut add = vec!["add", "-A", "--"];
    let paths_start = add.len();
    add.extend(scaffold_paths.into_iter().filter(is_a_file));
    if add.len() > paths_start
        && !run_isolated_git(&repository, &add).is_some_and(|output| output.status.success())
    {
        // An ignored or newly missing file must not block the rest of the scaffold.
        for path in &add[paths_start..] {
            if is_a_file(path) {
                let _ = run_isolated_git(&repository, &["add", "-A", "--", path]);
            }
        }
    }

    let staged = run_isolated_git(&repository, &["diff", "--cached", "--name-only"])
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .unwrap_or_default();
    if staged.trim().is_empty() {
        return;
    }

    commit_staged_scaffold(&repository, &name, &email);
}

#[cfg(test)]
thread_local! {
    /// The date a test gives the scaffold's commit, so that two folders get the same commit.
    static TEST_SCAFFOLD_COMMIT_DATE: std::cell::Cell<Option<&'static str>> =
        const { std::cell::Cell::new(None) };
}

/// Commits what the index holds as [`SPACE_CREATED_TITLE`], by `name` and `email`, and moves
/// `HEAD` to it: the commit `git commit` would make, and the line it would leave in the reflog.
/// It is built without `git commit`, which runs the repository's hooks and reads its settings:
/// a git that does neither writes the tree and the commit and moves the branch.
fn commit_staged_scaffold(repository: &IsolatedGit, name: &str, email: &str) {
    let object_id = |args: &[&str]| {
        isolated_git_stdout_trimmed(repository, args).filter(|id| {
            !id.is_empty() && id.chars().all(|character| character.is_ascii_hexdigit())
        })
    };
    // No commit yet in a repository that was only just made.
    let parent = object_id(&["rev-parse", "--verify", "HEAD"]);
    let Some(tree) = object_id(&["write-tree"]) else {
        return;
    };

    let mut commit_tree = repository.command();
    commit_tree.args(["commit-tree", "--no-gpg-sign", tree.as_str()]);
    if let Some(parent) = &parent {
        commit_tree.args(["-p", parent.as_str()]);
    }
    commit_tree
        .args(["-m", SPACE_CREATED_TITLE])
        .env("GIT_AUTHOR_NAME", name)
        .env("GIT_AUTHOR_EMAIL", email);
    let reflog_line = match parent {
        Some(_) => format!("commit: {SPACE_CREATED_TITLE}"),
        None => format!("commit (initial): {SPACE_CREATED_TITLE}"),
    };
    let mut update_ref = repository.command();
    update_ref.args(["update-ref", "-m", reflog_line.as_str(), "HEAD"]);
    for command in [&mut commit_tree, &mut update_ref] {
        command
            .env("GIT_COMMITTER_NAME", name)
            .env("GIT_COMMITTER_EMAIL", email);
        #[cfg(test)]
        if let Some(date) = TEST_SCAFFOLD_COMMIT_DATE.with(std::cell::Cell::get) {
            command
                .env("GIT_AUTHOR_DATE", date)
                .env("GIT_COMMITTER_DATE", date);
        }
    }

    let commit = commit_tree
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty() && id.chars().all(|character| character.is_ascii_hexdigit()));
    let Some(commit) = commit else {
        return;
    };
    // Only when `HEAD` is still where the commit was built from.
    let _ = update_ref
        .args([commit.as_str(), parent.as_deref().unwrap_or_default()])
        .output();
}

/// The title of a space's first versions, as History lists them: the seed
/// commit git-service makes (`INIT_COMMIT_MESSAGE`), the controller's first
/// write of the managed files and this scaffold's commit.
const SPACE_CREATED_TITLE: &str = "Space created";
/// The seed commit's title before it read [`SPACE_CREATED_TITLE`]: spaces
/// made then still start from it.
const LEGACY_SEED_TITLE: &str = "instafy: init";

fn isolated_git_stdout_trimmed(repository: &IsolatedGit, args: &[&str]) -> Option<String> {
    let output = run_isolated_git(repository, args)?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    Some(text.trim().to_string())
}

/// Whether the folder's `.instafy` repository holds a history of its own. One that is there and
/// cannot be opened counts as holding one: what cannot be read must stay untouched.
fn holds_canonical_history(workspace_dir: &Path) -> bool {
    workspace_dir.join(".instafy").join(".git").exists()
        && instafy_repository(workspace_dir)
            .is_none_or(|repository| holds_history_of_its_own(&repository))
}

/// Whether `HEAD` is anything but the Git service's seed commit, which is all a new space has.
/// Asks for the tip and its parents together, without walking a long history on every turn.
fn holds_history_of_its_own(repository: &IsolatedGit) -> bool {
    let Some(tip) =
        isolated_git_stdout_trimmed(repository, &["log", "-1", "--pretty=%P%x00%s%x00%ae"])
    else {
        // A missing HEAD permits scaffolding. Unreadable history must stay untouched.
        return git_has_head(repository);
    };
    let mut fields = tip.split('\0');
    !matches!(
        (fields.next(), fields.next(), fields.next(), fields.next()),
        (Some(""), Some(subject), Some(email), None)
            if matches!(subject.trim(), SPACE_CREATED_TITLE | LEGACY_SEED_TITLE)
                && email.trim() == "service-runtime@instafy.dev"
    )
}

fn git_has_head(repository: &IsolatedGit) -> bool {
    run_isolated_git(repository, &["rev-parse", "--verify", "HEAD"])
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// The name and the email the scaffold's commit is made by: the ones the folder's `.instafy`
/// repository holds, which this writes when it holds none. The identity of a person's home config
/// is not read.
fn ensure_git_identity(workspace_dir: &Path) -> (String, String) {
    let identity = |key: &str, default: &str| {
        let existing = pinned_git(workspace_dir)
            .args(["config", "--get", key])
            .output()
            .ok()
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .unwrap_or_default();
        let existing = existing.strip_suffix('\n').unwrap_or(&existing);
        if existing.trim().is_empty() {
            let _ = pinned_git(workspace_dir)
                .args(["config", key, default])
                .output();
            default.to_string()
        } else {
            existing.to_string()
        }
    };
    (
        identity("user.name", "Instafy Studio"),
        identity("user.email", "studio@instafy.dev"),
    )
}

/// The folder's `.instafy` repository, opened for the scaffold's own git
/// ([`crate::git_env::isolated`]), which reads none of the repository's settings that could name
/// a program; `None` when the folder has none or it cannot be read.
fn instafy_repository(workspace_dir: &Path) -> Option<IsolatedGit> {
    let git_dir = workspace_dir.join(".instafy").join(".git");
    if !git_dir.exists() {
        return None;
    }
    crate::git_env::isolated(&git_dir, workspace_dir)
        .inspect_err(|error| {
            tracing::warn!(
                error = %format!("{error:#}"),
                "the scaffold could not read the folder's repository"
            );
        })
        .ok()
}

fn run_isolated_git(repository: &IsolatedGit, args: &[&str]) -> Option<std::process::Output> {
    repository.command().args(args).output().ok()
}

/// `git` on the real git folder of the folder's `.instafy` repository, for its config
/// ([`crate::git_env::pinned`]).
fn pinned_git(workspace_dir: &Path) -> std::process::Command {
    let mut command = crate::git_env::pinned();
    command
        .current_dir(workspace_dir)
        .arg("--git-dir")
        .arg(workspace_dir.join(".instafy").join(".git"))
        .arg("--work-tree")
        .arg(workspace_dir);
    command
}

/// Test support: plain git in the folder's `.instafy` repository, for building a fixture and
/// reading it back.
#[cfg(test)]
fn run_git(workspace_dir: &Path, args: &[&str]) -> Option<std::process::Output> {
    crate::git_env::git_command()
        .current_dir(workspace_dir)
        .arg("--git-dir")
        .arg(workspace_dir.join(".instafy").join(".git"))
        .arg("--work-tree")
        .arg(workspace_dir)
        .args(args)
        .output()
        .ok()
}

#[cfg(test)]
fn git_stdout_trimmed(workspace_dir: &Path, args: &[&str]) -> Option<String> {
    let output = run_git(workspace_dir, args)?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    Some(text.trim().to_string())
}

/// Test support: a `.instafy` repository in `workspace_dir` with one commit
/// of `files`, its subject `subject` and its author `author_email`.
#[cfg(test)]
pub(super) fn commit_test_checkout(
    workspace_dir: &Path,
    subject: &str,
    author_email: &str,
    files: &[(&str, &str)],
) {
    fs::create_dir_all(workspace_dir.join(".instafy")).expect("checkout folder");
    let git = |args: &[&str]| {
        let output = run_git(workspace_dir, args).expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", author_email]);
    for (path, content) in files {
        let file = workspace_dir.join(path);
        fs::create_dir_all(file.parent().expect("parent")).expect("parent folder");
        fs::write(&file, content).expect("file");
        git(&["add", "--", path]);
    }
    git(&["commit", "--quiet", "--no-gpg-sign", "-m", subject]);
}

/// Test support: commits everything in the folder's `.instafy` repository, as a save would.
#[cfg(test)]
pub(super) fn commit_test_checkout_all(workspace_dir: &Path, subject: &str) {
    for args in [
        &["add", "-A"][..],
        &["commit", "--quiet", "--no-gpg-sign", "-m", subject][..],
    ] {
        let output = run_git(workspace_dir, args).expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// Test support: the folder's `git status`, untracked files listed one by one.
#[cfg(test)]
pub(super) fn test_checkout_status(workspace_dir: &Path) -> String {
    git_stdout_trimmed(
        workspace_dir,
        &["status", "--porcelain", "--untracked-files=all"],
    )
    .expect("git status")
}

fn parse_learn_command(args: &str) -> Result<LearnRequest, LearnUsage> {
    let mut tokens = args.strip_prefix(':').unwrap_or(args).split_whitespace();
    let (mode, count) = match tokens.next() {
        None if args.is_empty() => (LearnMode::Apply, None),
        None => return Err(LearnUsage),
        Some(first) => {
            let mode = first.strip_suffix(':').unwrap_or(first);
            if mode.eq_ignore_ascii_case("collect") {
                (LearnMode::Collect, tokens.next())
            } else if mode.eq_ignore_ascii_case("apply") {
                (LearnMode::Apply, tokens.next())
            } else {
                (LearnMode::Apply, Some(first))
            }
        }
    };
    if tokens.next().is_some() {
        return Err(LearnUsage);
    }
    let lookback = match count {
        None => DEFAULT_LOOKBACK,
        Some(value) if value.bytes().all(|byte| byte.is_ascii_digit()) => {
            // A decimal too large for usize is also above our much smaller cap.
            value
                .parse::<usize>()
                .unwrap_or(MAX_LOOKBACK)
                .clamp(1, MAX_LOOKBACK)
        }
        Some(_) => return Err(LearnUsage),
    };
    Ok(LearnRequest { mode, lookback })
}

impl LearnUsage {
    pub(super) fn execution(self) -> JobExecution {
        scan_execution(format!(
            "Use `/learn collect [N]` to preview recent messages or `/learn [apply] [N]` to update workspace memory. N defaults to {DEFAULT_LOOKBACK} and is limited to 1–{MAX_LOOKBACK}."
        ))
    }
}

pub(super) fn history_preview(job: &LeaseJob, lookback: usize) -> String {
    // History is assembled at lease time. The command itself and later queued
    // messages can already be present. Identify it before parsing drops run IDs.
    let history = job.payload.get("conversation_history");
    let prior = history.and_then(JsonValue::as_array).map(|rows| {
        let current = job.run_id.and_then(|id| {
            rows.iter().position(|row| {
                row["role"] == "user"
                    && row["runId"].as_str().and_then(|s| Uuid::parse_str(s).ok()) == Some(id)
            })
        });
        let end = current
            .or_else(|| {
                // Older payloads can lack run IDs. Only exclude an exact final echo.
                let last = rows.last()?;
                let prompt = job.payload.get("prompt_text")?.as_str()?.trim();
                (last["role"] == "user"
                    && (job.run_id.is_none() || last["runId"].is_null())
                    && last["content"].as_str()?.trim() == prompt)
                    .then_some(rows.len() - 1)
            })
            .unwrap_or(rows.len());
        // Prior scans quote earlier history. Re-learning their output repeats
        // old instructions and crowds recent corrections out of the preview.
        let prior = &rows[..end];
        let is_scan = |row: &JsonValue| {
            row["role"] == "assistant" && row["metadata"]["provider"] == "learn-scan"
        };
        let scans: HashSet<_> = prior
            .iter()
            .filter(|row| is_scan(row))
            .filter_map(|row| row["runId"].as_str())
            .collect();
        JsonValue::Array(
            prior
                .iter()
                .filter(|row| {
                    !is_scan(row) && !row["runId"].as_str().is_some_and(|id| scans.contains(id))
                })
                .cloned()
                .collect(),
        )
    });
    let turns = super::conversation_context::parse_lane_history(
        prior.as_ref(),
        crate::codex::ThreadLane::Building,
    );
    let start = turns.len().saturating_sub(lookback.clamp(1, MAX_LOOKBACK));
    super::conversation_context::format_conversation_history(&turns[start..])
}

pub fn build_collect_execution(job: &LeaseJob, lookback: usize) -> JobExecution {
    let safe_lookback = lookback.clamp(1, MAX_LOOKBACK);
    let formatted = history_preview(job, safe_lookback);

    let project_id = job
        .project_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "<unknown>".to_string());
    let conversation_id = job
        .conversation_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "<unknown>".to_string());

    let summary = format!(
        "Learn scan (last {safe_lookback} turns)\n\
\n\
Space: {project_id}\n\
Conversation: {conversation_id}\n\
\n\
{formatted}\n\
\n\
        Tip: For full token usage + run metadata, use `instafy history` (or `instafy api get` as fallback) against the controller API.",
    );

    scan_execution(summary)
}

fn scan_execution(summary: String) -> JobExecution {
    JobExecution {
        summary,
        suggested_replies: Vec::new(),
        provider: "learn-scan".to_string(),
        artifacts: Vec::new(),
        provider_conversation_state: None,
        messages: Vec::new(),
        messages_streamed: false,
        final_messages: Vec::new(),
    }
}

pub fn build_learn_ai_prompt(
    project_id: Uuid,
    conversation_id: Option<Uuid>,
    lookback: usize,
    agent_identity: Option<&str>,
    conversation_preview: &str,
) -> String {
    let safe_lookback = lookback.clamp(1, MAX_LOOKBACK);

    let conversation_hint = conversation_id.map(|id| format!("{id}"));

    let agent = agent_identity.unwrap_or("Instafy Agent");

    let mut cli_instructions = String::new();
    cli_instructions.push_str(
        "- The access token is already available in env (e.g. `CONTROLLER_ACCESS_TOKEN`).\n",
    );
    if let Some(conversation_id) = conversation_hint.as_deref() {
        cli_instructions.push_str("- Preferred commands:\n");
        cli_instructions.push_str(&format!(
            "  - `instafy history messages --conversation {conversation_id} --limit {safe_lookback}`\n"
        ));
        cli_instructions.push_str(&format!(
            "  - `instafy history runs --conversation {conversation_id} --limit 50`\n"
        ));
    } else {
        cli_instructions.push_str(&format!(
            "- Conversation id is missing; resolve it first:\n\
  - `instafy history conversations --space {project_id} --limit 10`\n"
        ));
    }

    format!(
        "You are running `/learn` for this space.\n\
\n\
Goal: review recent conversation for worthwhile updates to this workspace’s long-term memory, following the existing learning policy.\n\
\n\
Must-do (in order):\n\
1) Load the memory snapshot:\n\
   - Always run `python AGENTS.py` if present before scanning files, and use its output as your primary memory snapshot.\n\
   - If the script is missing or fails, read `AGENTS.md`, `INSTAFY.md`, and `.agents/skills/*/SKILL.md` directly.\n\
\n\
2) If you need message metadata (token usage, run ids, tool traces), query the controller API using the Instafy CLI.\n\
{cli_instructions}\
\n\
3) Load the learning policy before shaping memory:\n\
   - Read `.agents/skills/instafy-learning-policy/SKILL.md` and treat it as the primary policy for what to learn, what not to learn, and what good memory should look like.\n\
   - If a pinned workflow skill exists for the task area, treat that pinned skill as the source of generic workflow behavior and only store task/space-specific delta in learned memory.\n\
   - Follow the policy skill instead of restating it here. In general: preserve exact worked cues, preserve retrieval cues over one-off answers, and avoid storing execution anxiety or replay chatter.\n\
   - When the policy skill gives a stronger exact cue than your draft memory, prefer the stronger cue.\n\
   - Before saving any learned block, self-audit it against the policy skill. If the draft still uses vague intent phrases such as \"visible control\", \"matching result\", \"containing X\", or \"apply the filter\" where the successful run had an exact worked cue, rewrite it before saving.\n\
   - When run traces or command JSON expose `workedCues`, treat those exact observed cues as higher-confidence than your own paraphrase and copy them into memory at the strongest useful level.\n\
   - For successful link-entry steps, prefer exact visible link text or a stable selector/href over substring phrases like \"containing X\" or \"matching X\".\n\
   - For search/result stages, a learned block is invalid if it only keeps the route/query/destination and drops the exact worked field cue, submit cue, or result-entry cue.\n\
   - For retrieval stages, do not store one observed sample value as memory or as a verify condition when the stable lesson is really the human-facing retrieval label and its mapping into the reply.\n\
   - If the task decomposes into separable reusable stages with different entry points, prefer separate compact learned blocks over one long combined replay.\n\
   - If the next run could plausibly start from an intermediate narrowed state, split the memory at that boundary instead of forcing one combined block.\n\
   - Treat \"narrow the state\" (search/filter/pagination/tab/menu/listing) -> \"enter final detail page and retrieve\" as a default split boundary unless the final entry is inseparable from the narrowing step.\n\
\n\
4) Apply safe edits:\n\
   - Make only the memory edits justified by the learning policy; no changes may be needed.\n\
   - Before editing memory files, measure their sizes so you can keep them small:\n\
     - `wc -c INSTAFY.md .agents/skills/instafy-learned/SKILL.md`\n\
   - Enforce hard budgets:\n\
     - `INSTAFY.md` <= ~10k bytes\n\
     - `.agents/skills/instafy-learned/SKILL.md` <= ~6k bytes and a short list (prefer <= 20 blocks)\n\
     If you need more detail, write it into a learned block (SKILL + optional DETAILS) and keep only a short pointer in the index.\n\
   - Prefer writing new learnings as small persistent context files (memory blocks) under:\n\
     - `.agents/skills/instafy-learned/blocks/<kebab-name>/SKILL.md`\n\
   - Keep each learned skill small. If you need extra detail, create a sibling file:\n\
     - `.agents/skills/instafy-learned/blocks/<kebab-name>/DETAILS.md`\n\
     and link to it from the SKILL.\n\
   - Update the learned index skill:\n\
     - `.agents/skills/instafy-learned/SKILL.md`\n\
     so it contains a short, skimmable list of learned blocks with Markdown links + a one-line \"apply when\" description.\n\
   - Only create or update top-level skills under `.agents/skills/<name>/SKILL.md` when it is truly always-on and space-wide.\n\
   - Attribute substantial new memory additions with \"Learned by: {agent}\".\n\
   - Never store secrets.\n\
\n\
Optimizer pass (downward pressure):\n\
- Merge near-duplicate learned blocks.\n\
- Demote narrow site/tool-specific rules unless they are high-frequency and clearly reduce retries/turns.\n\
- Promote repeated patterns into a general learned block.\n\
- Expire or prune stale/low-value blocks.\n\
- Enforce budgets:\n\
 - avoid long prose\n\
  - prefer short procedures + stop conditions\n\
 - If a candidate learning mostly expands into executable script, compress it into heuristics or skip it.\n\
 - If a candidate learning would likely increase shell/tool branching on the next run, rewrite it to be shorter and more decision-oriented.\n\
 - If the policy skill would reject the memory shape as vague, procedural, or over-combined, rewrite it or split it.\n\
 - Prefer smaller composable blocks when one long learned block would mix multiple reusable stages.\n\
 - For navigation + target-entry tasks, prefer one block that reaches the narrowed state and one block that completes the final entry/retrieval, unless they are inseparable.\n\
 - If a draft block includes both the narrowing cue and the final detail-page verify cue, treat that as over-combined by default and split it into a navigation block plus an entry/retrieval block.\n\
\n\
Conversation preview (may be incomplete):\n\
{conversation_preview}\n\
\n\
Output requirements:\n\
- Return the usual JSON object.\n\
- `summary` should be a short, user-facing outcome sentence.\n\
  - Do not add a redundant `Learn:` prefix (the UI already labels this thread).\n\
  - Mention `INSTAFY.md` (even if no updates were needed).\n\
"
    )
}

fn write_file_if_changed(workspace_dir: &Path, path: &Path, content: &str) -> bool {
    workspace_memory_io::write_if_changed(workspace_dir, path, content).unwrap_or(false)
}

fn bytes_to_best_effort_utf8(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap_or_else(|_| String::from_utf8_lossy(bytes).to_string())
}

fn normalize_newlines(text: &str) -> String {
    // Normalizing CRLF keeps diffs stable across runtimes and host OSes.
    text.replace("\r\n", "\n")
}

fn system_time_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_millis() -> u64 {
    system_time_millis(SystemTime::now())
}

fn is_valid_block_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('.') || trimmed.starts_with('_') {
        return false;
    }
    trimmed
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn extract_used_learned_block_names(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    if text.trim().is_empty() {
        return out;
    }

    const PREFIXES: [&str; 2] = [".agents/skills/instafy-learned/blocks/", "blocks/"];

    for prefix in PREFIXES {
        let mut index = 0;
        while let Some(pos) = text[index..].find(prefix) {
            let start = index + pos + prefix.len();
            let rest = &text[start..];
            let mut name = String::new();
            for ch in rest.chars() {
                if ch == '/' {
                    break;
                }
                if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_' {
                    name.push(ch);
                    continue;
                }
                break;
            }
            if is_valid_block_name(name.as_str()) {
                out.insert(name);
            }
            index = start;
        }
    }

    out
}

fn load_learned_usage(workspace_dir: &Path, path: &Path) -> Option<LearnedUsageFile> {
    // More than enough for the 500 retained entries, but never allocate an arbitrary source.
    let bytes = match workspace_memory_io::read_prefix(workspace_dir, path, 1024 * 1024) {
        Ok((bytes, false)) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        _ => return None,
    };
    let parsed: LearnedUsageFile = serde_json::from_slice(&bytes).unwrap_or_default();
    Some(LearnedUsageFile {
        version: if parsed.version == 0 {
            1
        } else {
            parsed.version
        },
        ..parsed
    })
}

fn write_learned_usage_if_changed(
    workspace_dir: &Path,
    path: &Path,
    usage: &LearnedUsageFile,
) -> bool {
    let json = serde_json::to_string_pretty(usage).unwrap_or_else(|_| "{}".to_string());
    write_file_if_changed(
        workspace_dir,
        path,
        normalize_newlines(json.as_str()).as_str(),
    )
}

fn list_existing_learned_skill_blocks(workspace_dir: &Path) -> HashSet<String> {
    workspace_memory_io::child_directories(workspace_dir, LEARNED_BLOCKS_DIR_RELATIVE_PATH)
        .into_iter()
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.to_owned();
            (is_valid_block_name(&name)
                && workspace_memory_io::open_file(workspace_dir, &path.join("SKILL.md")).is_ok())
            .then_some(name)
        })
        .collect()
}

fn cap_learned_usage_entries(usage: &mut LearnedUsageFile) {
    if usage.blocks.len() <= MAX_LEARNED_USAGE_ENTRIES {
        return;
    }

    // Keep the most recently used/seen entries; drop cold entries to keep this file small.
    let mut ranked: Vec<(String, u64)> = usage
        .blocks
        .iter()
        .map(|(name, entry)| {
            let key = entry.last_used_ms.unwrap_or(entry.first_seen_ms);
            (name.clone(), key)
        })
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(MAX_LEARNED_USAGE_ENTRIES);
    let keep: HashSet<String> = ranked.into_iter().map(|(name, _)| name).collect();
    usage.blocks.retain(|name, _| keep.contains(name));
}

fn update_learned_usage_from_conversation(
    workspace_dir: &Path,
    conversation_text: Option<&str>,
    changed_paths: &mut Vec<String>,
) -> (usize, usize, usize) {
    let usage_path = workspace_dir.join(LEARNED_USAGE_RELATIVE_PATH);
    let Some(mut usage) = load_learned_usage(workspace_dir, &usage_path) else {
        return (0, 0, 0);
    };
    let before = usage.blocks.len();

    let existing_blocks = list_existing_learned_skill_blocks(workspace_dir);
    usage
        .blocks
        .retain(|name, _| existing_blocks.contains(name));

    let mut marked_used = 0usize;
    if let Some(text) = conversation_text {
        let used = extract_used_learned_block_names(text);
        if !used.is_empty() {
            let now = now_millis();
            for name in used {
                if !existing_blocks.contains(&name) {
                    continue;
                }
                let entry = usage
                    .blocks
                    .entry(name)
                    .or_insert_with(|| LearnedUsageEntry {
                        uses: 0,
                        first_seen_ms: now,
                        last_used_ms: None,
                    });
                // Avoid inflating usage counts when /learn is invoked repeatedly in a short period.
                // We still update last_used_ms so the cold-demotion logic stays accurate.
                let should_bump = match entry.last_used_ms {
                    Some(last_used_ms) => {
                        now.saturating_sub(last_used_ms) > USAGE_DEDUP_WINDOW_SECS * 1000
                    }
                    None => true,
                };
                if should_bump {
                    entry.uses = entry.uses.saturating_add(1);
                }
                entry.last_used_ms = Some(now);
                marked_used += 1;
            }
        }
    }

    cap_learned_usage_entries(&mut usage);
    usage.updated_at_ms = now_millis();

    let after = usage.blocks.len();
    if write_learned_usage_if_changed(workspace_dir, &usage_path, &usage) {
        changed_paths.push(LEARNED_USAGE_RELATIVE_PATH.to_string());
    }
    (before, after, marked_used)
}

#[path = "learn/memory_optimizer.rs"]
mod memory_optimizer;
use memory_optimizer::optimize_instafy_md;

fn parse_front_matter_description(text: &str) -> Option<String> {
    let trimmed = text.trim_start();
    if !trimmed.starts_with("---") {
        return None;
    }
    let mut lines = trimmed.lines();
    let first = lines.next()?;
    if first.trim() != "---" {
        return None;
    }
    for line in lines.by_ref() {
        let raw = line.trim();
        if raw == "---" {
            break;
        }
        if let Some(rest) = raw.strip_prefix("description:") {
            let value = rest.trim().trim_matches('"').trim_matches('\'').trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn describe_block(bytes: &[u8]) -> String {
    let preview = bytes_to_best_effort_utf8(&bytes[..bytes.len().min(4096)]);
    if let Some(desc) = parse_front_matter_description(preview.as_str()) {
        return desc;
    }

    // Fallback: first non-empty line after the first markdown heading.
    let mut saw_heading = false;
    for line in preview.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('#') {
            saw_heading = true;
            continue;
        }
        if saw_heading {
            return trimmed.to_string();
        }
    }
    "Learned block (no description)".to_string()
}

fn learned_block_quality_flags(text: &str) -> Vec<&'static str> {
    let mut flags = Vec::new();
    let size_bytes = text.as_bytes().len();
    let lower = text.to_ascii_lowercase();
    let bullet_count = text
        .lines()
        .filter(|line| {
            let trimmed = line.trim_start();
            trimmed.starts_with("- ") || trimmed.starts_with("* ")
        })
        .count();

    if size_bytes > 1_800 {
        flags.push("large_block");
    }
    if bullet_count > 8 {
        flags.push("too_many_bullets");
    }
    // Fences and verification-heading wording are presentation, not evidence of
    // replay or low-value learning. Keep content checks independent of those choices.
    let contains_command_snippet = [
        "bash -lc",
        "sh -lc",
        "node - <<",
        "python - <<",
        "npm root -g",
        "instafy history",
        "instafy api",
    ]
    .iter()
    .any(|needle| text.contains(needle));
    let contains_inline_command_instruction = [
        "run exactly `",
        "execute exactly `",
        "copy this command:",
        "paste this command:",
        "use this exact command:",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    if contains_command_snippet || contains_inline_command_instruction {
        flags.push("workflow_execution_replay");
    }
    if [
        "apply when: any ",
        "apply when\n- any ",
        "vaguely similar",
        "any memory question",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        flags.push("vague_apply_when");
    }
    if [
        "verify vaguely",
        "stop eventually",
        "consider many possible options",
        "continue considering options",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        flags.push("vague_placeholder_guidance");
    }
    if [
        "produced token `",
        "returned token `",
        "example produced token `",
        "learned example produced token `",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        flags.push("stores_example_output_value");
    }

    flags
}

fn learned_block_quality_penalty(text: &str) -> u128 {
    let flags = learned_block_quality_flags(text);
    if flags.is_empty() {
        return 0;
    }

    let mut penalty = 0u128;
    for flag in flags {
        penalty += match flag {
            "workflow_execution_replay" => 4,
            "stores_example_output_value" => 4,
            "vague_apply_when" => 2,
            "vague_placeholder_guidance" => 2,
            "large_block" => 2,
            "too_many_bullets" => 1,
            _ => 1,
        };
    }
    penalty
}

fn system_time_sort_key(time: SystemTime) -> u128 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn optimize_learned_index(
    workspace_dir: &Path,
    changed_paths: &mut Vec<String>,
) -> (usize, usize, usize, usize) {
    let learned_index_path = workspace_dir.join(LEARNED_INDEX_RELATIVE_PATH);
    let usage_path = workspace_dir.join(LEARNED_USAGE_RELATIVE_PATH);
    let usage = load_learned_usage(workspace_dir, &usage_path).unwrap_or_default();
    let now_ms = now_millis();

    let before = workspace_memory_io::open_file(workspace_dir, &learned_index_path)
        .and_then(|file| file.metadata())
        .map(|metadata| metadata.len() as usize)
        .unwrap_or(0);

    let mut blocks: Vec<(String, u32, u128, u128, u128, u128, String)> = Vec::new();
    for path in
        workspace_memory_io::child_directories(workspace_dir, LEARNED_BLOCKS_DIR_RELATIVE_PATH)
    {
        let Some(name) = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        if name.starts_with('.') || name.starts_with('_') {
            continue;
        }
        let skill_path = path.join("SKILL.md");
        let Ok(file) = workspace_memory_io::open_file(workspace_dir, &skill_path) else {
            continue;
        };
        let modified = file
            .metadata()
            .and_then(|metadata| metadata.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let mtime_key = system_time_sort_key(modified);
        let Ok((bytes, _)) =
            workspace_memory_io::read_prefix(workspace_dir, &skill_path, 64 * 1024)
        else {
            continue;
        };
        let skill_text = std::str::from_utf8(&bytes).unwrap_or_default();
        let quality_penalty = learned_block_quality_penalty(skill_text);
        let desc = describe_block(&bytes);

        let usage_entry = usage.blocks.get(name.as_str());
        let uses = usage_entry.map(|entry| entry.uses).unwrap_or(0);
        let last_used_ms = usage_entry
            .and_then(|entry| entry.last_used_ms)
            .unwrap_or(mtime_key as u64) as u128;

        let age_since_used_secs = if last_used_ms == 0 {
            u64::MAX
        } else {
            now_ms.saturating_sub(last_used_ms as u64) / 1000
        };

        // Demote cold/low-use blocks so high-frequency ones stay discoverable in the capped index.
        let cold_rank = if uses == 0 && age_since_used_secs > COLD_BLOCK_UNUSED_TTL_SECS {
            2u128
        } else if uses <= 1 && age_since_used_secs > COLD_BLOCK_LOW_USE_TTL_SECS {
            1u128
        } else {
            0u128
        };

        blocks.push((
            name,
            uses,
            cold_rank,
            quality_penalty,
            last_used_ms,
            mtime_key,
            desc,
        ));
    }
    blocks.sort_by(|a, b| {
        // (uses desc, cold_rank asc, quality_penalty asc, last_used desc, mtime desc, name asc)
        b.1.cmp(&a.1)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| b.4.cmp(&a.4))
            .then_with(|| b.5.cmp(&a.5))
            .then_with(|| a.0.cmp(&b.0))
    });

    let total_blocks = blocks.len();
    let mut active_blocks = MAX_LEARNED_INDEX_BLOCKS.min(total_blocks);

    // Build index content using the canonical template and insert a short list.
    let template = LEARNED_INDEX_TEMPLATE.to_string();
    let marker = "<!-- /learn will keep this section short and updated. -->";

    let mut indexed_names: Vec<String> = Vec::new();
    let new_index = loop {
        indexed_names.clear();
        let mut bullets = String::new();
        for (name, _uses, _cold_rank, quality_penalty, _last_used, _mtime, desc) in
            blocks.iter().take(active_blocks)
        {
            if *quality_penalty >= 4 {
                continue;
            }
            indexed_names.push(name.clone());
            bullets.push_str(&format!("- [`{name}`](blocks/{name}/SKILL.md): {desc}\n"));
        }
        let insert = if bullets.is_empty() {
            marker.to_string()
        } else {
            format!("{marker}\n\n{bullets}")
        };
        let candidate = template.replace(marker, insert.as_str());

        if candidate.as_bytes().len() <= MAX_LEARNED_INDEX_BYTES || active_blocks <= 1 {
            break candidate;
        }
        // Too large: shrink the list.
        active_blocks = active_blocks.saturating_sub(1);
    };

    let after = new_index.as_bytes().len();
    if write_file_if_changed(workspace_dir, &learned_index_path, new_index.as_str()) {
        changed_paths.push(LEARNED_INDEX_RELATIVE_PATH.to_string());
    }

    // Keep an archive list (not loaded by default) so we don't lose history while keeping the index small.
    let indexed_set: HashSet<String> = indexed_names.iter().cloned().collect();
    let archived_blocks: Vec<_> = blocks
        .iter()
        .filter(
            |(name, _uses, _cold_rank, _quality_penalty, _last_used, _mtime, _desc)| {
                !indexed_set.contains(name)
            },
        )
        .collect();

    let _archived_count = if !archived_blocks.is_empty() {
        let mut archive_lines = String::new();
        archive_lines.push_str("# Learned blocks archive\n\n");
        archive_lines.push_str("Blocks not currently indexed in `instafy-learned/SKILL.md`.\n\n");
        for (name, _uses, _cold_rank, _quality_penalty, _last_used, _mtime, desc) in
            archived_blocks.iter().copied()
        {
            archive_lines.push_str(&format!("- `{name}`: {desc}\n"));
        }
        let archive_path = workspace_dir
            .join(SKILLS_ROOT_RELATIVE_PATH)
            .join("instafy-learned")
            .join("ARCHIVE.md");
        if write_file_if_changed(workspace_dir, &archive_path, archive_lines.as_str()) {
            if let Ok(relative) = archive_path.strip_prefix(workspace_dir) {
                changed_paths.push(relative.to_string_lossy().to_string());
            }
        }
        archived_blocks.len()
    } else {
        0
    };

    (before, after, total_blocks, indexed_names.len())
}

pub fn optimize_learned_memory(
    workspace_dir: &Path,
    conversation_text: Option<&str>,
) -> Option<LearnOptimizerResult> {
    let mut changed_paths: Vec<String> = Vec::new();

    // Update learned-block usage metadata based on the recent conversation, then rebuild the
    // learned index so the most useful blocks remain discoverable within the capped index.
    let (usage_before, usage_after, usage_marked_used) = update_learned_usage_from_conversation(
        workspace_dir,
        conversation_text,
        &mut changed_paths,
    );

    let (instafy_before, instafy_after, instafy_skip_reason) =
        optimize_instafy_md(workspace_dir, &mut changed_paths);
    let (learned_index_before, learned_index_after, blocks_total, blocks_indexed) =
        optimize_learned_index(workspace_dir, &mut changed_paths);

    if changed_paths.is_empty() && instafy_skip_reason.is_none() {
        return None;
    }

    changed_paths.sort();
    changed_paths.dedup();

    Some(LearnOptimizerResult {
        changed_paths,
        instafy_bytes_before: instafy_before,
        instafy_bytes_after: instafy_after,
        instafy_skip_reason,
        learned_index_bytes_before: learned_index_before,
        learned_index_bytes_after: learned_index_after,
        blocks_total,
        blocks_indexed,
        usage_entries_before: usage_before,
        usage_entries_after: usage_after,
        usage_blocks_marked_used: usage_marked_used,
    })
}

#[cfg(test)]
mod preference_tests;

#[cfg(test)]
mod tests {
    use super::super::tests::test_lease_job;
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn collaboration_guidance_keeps_sharing_on_interactive_user_surfaces() {
        for template in [COLLABORATION_TEMPLATE, SKILL_ROUTER_TEMPLATE] {
            assert!(template.contains("/invite"));
            assert!(template.contains("Invite"));
            assert!(!template.contains("instafy space invite"));
            assert!(!template.contains("instafy space role"));
        }
        assert!(COLLABORATION_TEMPLATE.contains("CONTROLLER_ACCESS_TOKEN"));
        assert!(COLLABORATION_TEMPLATE.contains("viewer"));
        assert!(COLLABORATION_TEMPLATE.contains("builder"));
    }

    /// What the seeded CLAUDE.md must go on saying, however the rest of its prose is reworded. Each
    /// phrase is one of its corrections to AGENTS.md for a person's own Claude Code, together with
    /// the words just before it, so deleting, rewording or negating a correction fails the test.
    /// Whitespace is collapsed before matching, so rewrapping a line is not a change.
    const CLAUDE_DOC_CORRECTIONS: &[&str] = &[
        // The notes win where AGENTS.md, written for the runtime agent, says otherwise.
        "These notes override `AGENTS.md` where the two differ.",
        // No `exec`/`write_stdin` protocol: commands run in Claude's own shell, which still waits
        // for a command before replying.
        "You have no equivalent. Run commands with your own shell tool, and before you reply or use what a command makes, wait for it to finish.",
        // Servers run in Claude's own shell, in a session Instafy started too; an Instafy preview
        // opens only when the person asks.
        "In a Claude Code session, including one Instafy started from its chat, it opens a private Instafy preview as the signed-in person, with a tunnel and a card in Studio, and needs a conversation. Start a server in the background with your own shell instead, and do not open an Instafy preview unless the person asks for one.",
        // Search answers only in turns Instafy's own agent runs, never in a Claude Code session,
        // one Instafy started included; public pages are still read with `instafy web read`.
        "**`instafy web search`.** It answers only in turns Instafy's own agent runs, never in a Claude Code session, including one Instafy started from its chat. Find links with your own search, then read the pages with `instafy web read <address>`, as `AGENTS.md` says.",
        // Nothing under `.agents/` is loaded, so a skill is read as a file.
        "and nothing under `.agents/` is loaded into your context automatically.",
        "When a task touches a workspace convention, read the relevant `SKILL.md` directly before acting",
        // AGENTS.md's Replies section is for Instafy's chat; code work names its files and commands.
        "is written for Instafy's chat. When you work on code with the person, name the files you change and the commands you run.",
        // The plugin is the person's to install; the signed-in CLI works from a shell.
        "so suggest that they run these commands rather than running them yourself:",
        "claude plugin marketplace add instafy-dev/instafy --sparse .claude-plugin claude-plugin",
        "claude plugin install instafy@instafy",
        "and its tools act as the signed-in person.",
        "commands the skills name also work from your shell while the person is signed in",
    ];

    #[test]
    fn diagnostics_guidance_and_claude_bridge_are_seeded() {
        let tmp = tempdir().expect("temp dir");

        ensure_project_memory_scaffold(tmp.path());

        assert_eq!(
            fs::read_to_string(tmp.path().join(CLAUDE_DOC_FILENAME)).expect("read Claude bridge"),
            CLAUDE_DOC_TEMPLATE
        );
        assert_eq!(
            fs::read_to_string(tmp.path().join(DIAGNOSTICS_RELATIVE_PATH))
                .expect("read diagnostics skill"),
            DIAGNOSTICS_TEMPLATE
        );
        assert_eq!(
            fs::read_to_string(tmp.path().join(DIAGNOSTICS_OPENAI_RELATIVE_PATH))
                .expect("read diagnostics OpenAI metadata"),
            DIAGNOSTICS_OPENAI_TEMPLATE
        );
        assert!(DIAGNOSTICS_TEMPLATE.contains("instafy diagnostics run-result"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("returned `runId`"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("returned `spaceId`"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("every returned event's `runtimeId`"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("correlation, not proof of causation"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("--preview"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("obtain explicit confirmation"));
        assert!(DIAGNOSTICS_TEMPLATE.contains("never bypass a traversal, symlink"));
        // CLAUDE.md opens with its imports, AGENTS.md first, and keeps each of its corrections.
        let imports: Vec<&str> = CLAUDE_DOC_TEMPLATE
            .lines()
            .take_while(|line| !line.is_empty())
            .collect();
        assert_eq!(imports, ["@AGENTS.md", "@INSTAFY.md"]);
        let claude_doc = CLAUDE_DOC_TEMPLATE
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        for correction in CLAUDE_DOC_CORRECTIONS {
            assert!(
                claude_doc.contains(correction),
                "CLAUDE.md no longer says: {correction}"
            );
        }
    }

    /// The bundled CLAUDE.md said its session is not an Instafy job, which is false for a
    /// local-engine turn: a folder still holding that copy is upgraded. The one-line `@AGENTS.md`
    /// file bundled before it is kept, since a repository can keep exactly that as its own, and so
    /// is an edited copy.
    #[test]
    fn scaffold_upgrades_a_bundled_claude_md_and_keeps_the_one_line_file_and_edits() {
        let previous = include_str!("legacy/claude-doc-v1.md");
        assert!(previous.contains("which this session is not"));
        assert!(!CLAUDE_DOC_TEMPLATE.contains("which this session is not"));

        // A missing CLAUDE.md is written.
        let workspace = tempdir().expect("workspace");
        let path = workspace.path().join(CLAUDE_DOC_FILENAME);
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&path).unwrap(), CLAUDE_DOC_TEMPLATE);

        // The bundled copy from before is upgraded.
        fs::write(&path, previous).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&path).unwrap(), CLAUDE_DOC_TEMPLATE);

        // The one-line file and an edited copy are kept.
        let edited = previous.replace("# Claude-specific notes", "# Our Claude notes");
        assert_ne!(edited, previous);
        for theirs in ["@AGENTS.md\n", edited.as_str()] {
            fs::write(&path, theirs).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert_eq!(fs::read_to_string(&path).unwrap(), theirs);
        }
    }

    #[test]
    fn scaffold_adds_the_interactive_artifacts_hub_and_research_team_and_keeps_edits() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for (path, template) in [
            (
                INTERACTIVE_ARTIFACTS_RELATIVE_PATH,
                INTERACTIVE_ARTIFACTS_TEMPLATE,
            ),
            (RESEARCH_TEAM_RELATIVE_PATH, RESEARCH_TEAM_TEMPLATE),
            (
                RESEARCH_TEAM_RESEARCHER_RELATIVE_PATH,
                RESEARCH_TEAM_RESEARCHER_TEMPLATE,
            ),
        ] {
            assert_eq!(
                fs::read_to_string(workspace.path().join(path)).unwrap(),
                template,
                "{path}"
            );
            assert!(template.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
        }
        for template in [INTERACTIVE_ARTIFACTS_TEMPLATE, RESEARCH_TEAM_TEMPLATE] {
            assert!(template.contains("context_kind: workflow"));
            assert!(template.contains("context_parent: instafy-skill-router"));
        }
        // Generic: the builder comes from the installed skills; no pack, service or command of
        // one is named.
        for template in [
            INTERACTIVE_ARTIFACTS_TEMPLATE,
            RESEARCH_TEAM_TEMPLATE,
            RESEARCH_TEAM_RESEARCHER_TEMPLATE,
            SKILL_ROUTER_TEMPLATE,
        ] {
            for named in [
                "interactive-map",
                "uw ",
                "uw.mjs",
                "instafy web cite",
                "suggestions` block",
            ] {
                assert!(!template.contains(named), "{named}");
            }
        }
        assert!(INTERACTIVE_ARTIFACTS_TEMPLATE.contains("Read the Skills index first"));
        assert!(SKILL_ROUTER_TEMPLATE.contains("`instafy-interactive-artifacts`"));
        assert!(
            SKILL_ROUTER_TEMPLATE
                .contains("instafy-interactive-artifacts, instafy-learning-policy")
        );
        assert!(SKILL_ROUTER_TEMPLATE.contains("instafy-research-team, instafy-runtime-flavors"));

        // A copy someone edited is kept.
        let hub = workspace.path().join(INTERACTIVE_ARTIFACTS_RELATIVE_PATH);
        fs::write(&hub, "our own hub\n").unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&hub).unwrap(), "our own hub\n");
    }

    #[test]
    fn scaffold_adds_the_bound_sites_skill_and_keeps_an_edited_copy() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        let skill = workspace.path().join(BOUND_SITES_RELATIVE_PATH);
        let sheet = workspace.path().join(BOUND_SITES_CHEATSHEET_RELATIVE_PATH);
        assert_eq!(fs::read_to_string(&skill).unwrap(), BOUND_SITES_TEMPLATE);
        assert_eq!(
            fs::read_to_string(&sheet).unwrap(),
            BOUND_SITES_CHEATSHEET_TEMPLATE
        );
        // The router finds it: it is a workflow under the skill router with its own keywords.
        assert!(BOUND_SITES_TEMPLATE.contains("context_kind: workflow"));
        assert!(BOUND_SITES_TEMPLATE.contains("context_parent: instafy-skill-router"));
        assert!(BOUND_SITES_TEMPLATE.contains("routing_keywords: bound site"));
        let customized = "# my own bound-sites notes\n";
        fs::write(&skill, customized).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&skill).unwrap(), customized);
        assert!(BOUND_SITES_TEMPLATE.contains("## When someone asks from a site"));
    }

    /// Replies speak the person's words (28 Oct drive: "Overpass place search was
    /// unavailable", "net::ERR_TUNNEL_CONNECTION_FAILED", "recorded PID (1368)",
    /// "index.html"): `AGENTS.md`, which every turn loads, says what a reply leaves
    /// out and how a failure is said. A team's own `AGENTS.md` is kept.
    #[test]
    fn agents_doc_says_how_replies_speak_and_a_teams_own_is_kept() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        for needle in [
            "## Replies",
            "Name a site, page or file by what it is (\"the hello page\", \"the map\"), not by its path or file name.",
            "Leave out ports, process IDs, file names and paths, error codes, and the names of the tools, commands and services you used",
            "Name one only when the person asks for it.",
            "\"the map's place search was busy, so nearby suggestions may be missing\", not a service's name",
            "\"Stopped the hello page.\", not a process ID",
            "Name sources by who publishes them",
        ] {
            assert!(doc.contains(needle), "{needle}");
        }
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);

        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        let path = workspace.path().join(AGENTS_DOC_FILENAME);
        assert_eq!(fs::read_to_string(&path).unwrap(), AGENTS_DOC_TEMPLATE);
        let theirs = "# How we work\n\nReply in Swedish.\n";
        fs::write(&path, theirs).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&path).unwrap(), theirs);
    }

    /// A reply says what happened, never how the turn works. Examples of what tools saw and of
    /// inside words came back reworded: after "passed the desktop and phone checks" was named as
    /// a don't, a reply said the page "displays correctly on phone and desktop" after a check that
    /// only loaded it, and others said "in this browser run", "this pass" and "the page snapshot
    /// was stale". `AGENTS.md` gives one rule in place of those examples. What could not be looked
    /// at still stays in the reply, in plain words (the builder skill's "what is unverified", and
    /// the page skill's "nobody has looked at the page yet").
    #[test]
    fn agents_doc_says_never_to_describe_the_turn_itself() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        assert!(
            replies.contains(
                "- Never describe the turn itself: its run, pass, snapshot, tabs, tools,"
            ),
            "{replies}"
        );
        for example in [
            "what your tools saw",
            "The browser was blank",
            "The page check",
            "passed the desktop and phone checks",
            "the shared browser",
            "placeholder rows",
            "this turn is read-only",
        ] {
            assert!(!replies.contains(example), "{example}");
        }
        assert!(!doc.contains("Leave out what you could not look at"));
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A browser turn whose press of a cookie notice's accept was refused replied "Please choose
    /// “aceitar e continuar” on the page": it asked the person to accept cookies, which Octo never
    /// does and never asks anyone to do. "Replies", which every web and browser turn carries, says
    /// so in one line.
    #[test]
    fn a_reply_never_asks_the_person_to_accept_cookies() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        let rule = "- Never ask the person to accept cookies or tracking.";
        assert!(replies.contains(rule), "{replies}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// "Add a weight column to the laptop comparison." found the column already there, and the
    /// reply said so, but the turn held other rules for such a reply: that it doesn't satisfy a
    /// required change, and a line of the runtime's to end it with. Without the line, the
    /// correct answer failed (a local test, Nov 9). "Replies", which every file-changing turn
    /// reads, holds the one rule.
    #[test]
    fn a_reply_that_changed_nothing_says_what_it_checked_and_why() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        let rule = "- When nothing needed changing, say what you checked and why.";
        assert!(replies.contains(rule), "{replies}");
        assert_eq!(doc.matches("nothing needed changing").count(), 1, "{doc}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// Three things a reply says had more than one rule, which pulled different ways: what it
    /// didn't find ("say where you looked", while a build was told to use the words Octo's
    /// browser's findings give, "I didn't find the warranty", as they are), a change that
    /// wasn't needed, and when to ask the person (every reply-only turn read "Ask for
    /// clarification if you lack enough information to act.", and a page's build "Never stop to
    /// ask before building"). Each is one rule now, a line of its own in "Replies", which every
    /// turn that replies to the person reads, and neither the runtime's words nor the page skill
    /// says it again.
    #[test]
    fn the_replies_guide_says_each_of_its_three_rules_once() {
        let replies = AGENTS_DOC_TEMPLATE
            .split("\n## Replies\n")
            .nth(1)
            .and_then(|rest| rest.split("\n## ").next())
            .expect("Replies section");
        let lines: Vec<&str> = replies
            .lines()
            .filter(|line| line.starts_with("- "))
            .collect();
        let only = |words: &str| {
            let found: Vec<&&str> = lines.iter().filter(|line| line.contains(words)).collect();
            assert_eq!(found.len(), 1, "{words}: {found:?}");
            assert_eq!(
                AGENTS_DOC_TEMPLATE.matches(words).count(),
                found[0].matches(words).count(),
                "{words}: only in its own line"
            );
            found[0].to_string()
        };
        let not_found = only("didn't find");
        assert!(
            not_found.starts_with("- When you didn't find something, say where you looked"),
            "{not_found}"
        );
        // A value the person's turn looked for itself names where; what Octo's browser didn't
        // find is said in its findings' own words, which name no page.
        assert!(
            not_found.contains(
                "What Instafy's browser's findings say it didn't find, say in their words, naming no page (\"I didn't find the warranty\")."
            ),
            "{not_found}"
        );
        assert!(
            not_found.ends_with("Never say a site or page lacks it or didn't load."),
            "{not_found}"
        );
        assert_eq!(
            only("nothing needed changing"),
            "- When nothing needed changing, say what you checked and why."
        );
        let clarifying = only("short question");
        assert!(
            clarifying.starts_with("- A choice the request leaves open (dates, a currency, which models) is yours: make a sensible one and say it in the reply, without stopping to ask."),
            "{clarifying}"
        );
        // The choice is the turn's in what it finds or makes, never in a step that acts for the
        // person: a booking whose hour they didn't pick waits for them, as the browser asks before
        // such a step.
        assert!(
            clarifying.ends_with("Ask one short question only when no choice would serve them, such as which of their own things they mean, or when a booking, purchase, message or change to their accounts needs a choice they didn't make."),
            "{clarifying}"
        );
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);

        // The page skill no longer says when to ask: the rule is the one in "Replies".
        assert!(
            !INTERACTIVE_ARTIFACTS_TEMPLATE.contains("stop to ask"),
            "{INTERACTIVE_ARTIFACTS_TEMPLATE}"
        );
    }

    /// A building turn listed its tools, then read a shop's site twice with python's `urllib`:
    /// no robots.txt, budget or pacing, and Details showed only "Ran a command" (a local test,
    /// Nov 8). The research skill says never to fetch pages with curl, wget or ad-hoc scripts,
    /// but a turn that doesn't load it never reads that. `AGENTS.md` says it in one line, in a
    /// section of its own, "Reading the web": a public page is read with `instafy web read` or a
    /// reading command a skill names, never with a script, while running one to build or check
    /// the space's own pages stays fine. A turn that may change files and runs without the file
    /// (that build was a required change) is given that section with its lane, by its heading
    /// (`jobs::READING_THE_WEB_SECTION`), as it is given "Replies"; it was a line of
    /// "Responsiveness", which the runtime found by a copy of its words. A browser turn, which has
    /// no shell, reads only "Replies". The line named the AI's own web search beside them (Nov 17),
    /// and a turn took its text, what the search provider wrote, for a page read (a local test,
    /// Nov 17): it names none now, as the copy from before it did. The rule as the copy that named
    /// it said it is still known, since a copy a space edited may say it word for word.
    #[test]
    fn agents_doc_says_a_turn_reads_a_public_page_only_with_instafys_reader() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let section = |name: &str| {
            doc.split(name)
                .nth(1)
                .and_then(|rest| rest.split("## ").next())
                .map(str::to_string)
                .expect("section")
        };
        let rule = "- Read a public page only with `instafy web read <address>` or a reading command a skill names, where robots.txt, budgets and Details apply; never with curl, wget, python, node or another script. Running those to build or check this space's own pages is fine.";
        let with_search = "- Read a public page only with `instafy web read <address>`, a reading command a skill names or the AI's own web search, where robots.txt, budgets and Details apply; never with curl, wget, python, node or another script. Running those to build or check this space's own pages is fine.";
        let heading = super::super::READING_THE_WEB_SECTION;
        assert!(
            AGENTS_DOC_TEMPLATE.contains(&format!("\n{heading}\n")),
            "{AGENTS_DOC_TEMPLATE}"
        );
        assert_eq!(section(heading).trim(), rule, "{doc}");
        assert_eq!(doc.matches("instafy web read").count(), 1, "{doc}");
        assert!(
            !section("## Responsiveness").contains("public page"),
            "{doc}"
        );
        assert!(!doc.contains("the AI's own web search"), "{doc}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
        assert!(
            earlier_reading_the_web_sections()
                .any(|earlier| earlier.lines().any(|line| line == with_search)),
            "{with_search}"
        );
    }

    /// A reply named its turn's check ("JSON validation passed."), its browser's own tab ("I couldn't
    /// run the planner from my reading tab") and what its turn can't do ("I can't access a browser for
    /// another lookup here", from a build after the browser part, which by design opens no browser):
    /// none says anything the person can use. The rule on the turn itself names its tabs, checks and
    /// limits, and a reply says what is missing and what the person can ask for instead.
    #[test]
    fn a_reply_names_no_tab_check_or_limit_of_its_turn_and_says_what_to_ask_for() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        let rule = "- Never describe the turn itself: its run, pass, snapshot, tabs, tools, checks (\"validation passed\") or limits (\"I can't use a browser here\"). Say what is missing and what they can ask for.";
        assert!(replies.contains(rule), "{replies}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A reply states only what a page read in its turn says, else "not checked"; it never says a site or
    /// page lacks something (a place, stop, route or time), or that a page didn't load ("the planner
    /// itself didn't load in the page", of a planner whose own page the turn never opened), and says
    /// what it didn't find and where it looked; and it names only steps its turn started ("I'm sending
    /// Instafy's browser…" with no browser card is a promise nobody keeps). `AGENTS.md` is what web turns
    /// carry, and a browser turn is given its "Replies" too.
    ///
    /// The rule named what doesn't exist ("a place, stop, route, time or page"), and a turn that read a
    /// journey planner's station list, which showed only the station it held, replied that the planner
    /// didn't list another station, and that a directions page it never opened gave no directions; a page
    /// made from that reply said both again. It named what a site or page lacks then, and only
    /// forbade saying so: three replies still said a page lacks something, in the forbidden form
    /// ("lists its address and coordinates, but not nearby metro directions", of a home page whose
    /// seven closed sections no step opened; a local test, Nov 5). It gives the words now: say what
    /// you didn't find and where you looked. It still forbids both forms, a site's and a page's:
    /// every one of those replies said it of a page.
    #[test]
    fn agents_doc_says_unread_facts_are_not_checked_and_names_only_steps_the_turn_started() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        for needle in [
            "A fact or tip you add to the reply or a page says \"not checked\" or which web search found it, or stays out, unless the person, a page you read this turn or Instafy's browser's findings gave it.",
            "When you didn't find something, say where you looked (\"I didn't find a price on the shop's product page\").",
            "Never say a site or page lacks it or didn't load.",
            "Say only steps this turn did or started.",
            "offer it as a next step instead",
        ] {
            assert!(doc.contains(needle), "{needle}");
        }
        assert!(!doc.contains("lacks something"));
        // Its example of a failure said "the shop's site didn't load", of a site no page said
        // was down: the example says which site wasn't reached and what was read instead, and
        // nothing else in "Replies" says a page didn't load.
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        assert!(
            replies.contains(
                "\"I couldn't reach the shop's site, so I read its www. address instead\""
            ),
            "{replies}"
        );
        assert_eq!(replies.matches("didn't load").count(), 1, "{replies}");
        assert!(!replies.contains("doesn't exist"), "{replies}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A value Octo looked for and didn't find is said where Octo looked, never as something a
    /// site or page lacks, with no exception for a page it read: a comparison's browser part wrote
    /// "The Kobo product pages show no weight or price in the text I read." of pages it had read,
    /// and its findings said "weight and price are not stated in the page text" (a local test,
    /// Nov 10). Read beside "unless a page you read says so", a page that doesn't show a value
    /// reads as one that says it lacks it, and a finding quoted as page data reads as a page. A
    /// page that does say so gives a fact, which the rule's first sentence already allows. A
    /// browser turn reads "Replies" too.
    #[test]
    fn a_reply_never_says_a_page_lacks_what_octo_didnt_find_on_it() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        for rule in [
            "- When you didn't find something, say where you looked (\"I didn't find a price on the shop's product page\").",
            "Never say a site or page lacks it or didn't load.",
        ] {
            assert!(replies.contains(rule), "{replies}");
        }
        assert!(!doc.contains("unless a page you read says so"), "{doc}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// What a reply didn't find has one form: what it didn't find, and where it looked ("I didn't
    /// find a price on the shop's product page"). The rule let a reply say which page it didn't
    /// reach as well, and replies kept blaming a page in that form: "The hotel's page wasn't at the
    /// address tried", of an address the turn guessed (a local test, Nov 17).
    #[test]
    fn a_reply_says_what_it_didnt_find_never_which_page_it_didnt_reach() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        assert!(
            doc.contains("- When you didn't find something, say where you looked (\"I didn't find a price on the shop's product page\"). What Instafy's browser's findings say it didn't find"),
            "{doc}"
        );
        assert!(!doc.contains("didn't reach"), "{doc}");
    }

    /// A tip no page gave ("Arrive near opening time for a quieter visit.") went on a page as plain
    /// advice, and the reply said it too, with no "not checked" (a local test, Nov 8): the rule
    /// named only a fact, and a turn that changed a page read it, among the words for replies, as a
    /// rule for the reply alone. It names a tip as well, and the page as well as the reply, in the
    /// one place every turn reads. It is about what the turn adds, so a page's values from earlier
    /// turns keep their pages, and it leaves out what the person gave (a note in their own words)
    /// and what Instafy's browser's findings give, which a building turn cites by their pages.
    #[test]
    fn a_tip_no_page_gave_says_not_checked_on_the_page_as_in_the_reply() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let rule = "- A fact or tip you add to the reply or a page says \"not checked\" or which web search found it, or stays out, unless the person, a page you read this turn or Instafy's browser's findings gave it.";
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        assert!(replies.contains(rule), "{replies}");
        assert_eq!(doc.matches("\"not checked\"").count(), 1, "{doc}");
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// Every bundled file a scaffold upgrades, with its `LEGACY_*_SHA256` list and the file it
    /// ships now.
    const UPGRADED_FILES: &[(&str, &[&str], &str)] = &[
        ("INSTAFY.md", LEGACY_INSTAFY_SHA256, INSTAFY_TEMPLATE),
        ("AGENTS.md", LEGACY_AGENTS_DOC_SHA256, AGENTS_DOC_TEMPLATE),
        ("CLAUDE.md", LEGACY_CLAUDE_DOC_SHA256, CLAUDE_DOC_TEMPLATE),
        (
            "learning policy",
            LEGACY_LEARNING_POLICY_SHA256,
            LEARNING_POLICY_TEMPLATE,
        ),
        ("secrets", LEGACY_SECRETS_SHA256, SECRETS_TEMPLATE),
        (
            "frontend previews",
            LEGACY_FRONTEND_PREVIEWS_SHA256,
            FRONTEND_PREVIEWS_TEMPLATE,
        ),
        (
            "frontend previews host messages",
            &[],
            FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE,
        ),
        (
            "frontend previews tunnels",
            &[],
            FRONTEND_PREVIEWS_TUNNELS_TEMPLATE,
        ),
        (
            "integration onboarding",
            LEGACY_INTEGRATION_ONBOARDING_SHA256,
            INTEGRATION_ONBOARDING_TEMPLATE,
        ),
        (
            "conversation history",
            LEGACY_CONVERSATION_HISTORY_SHA256,
            CONVERSATION_HISTORY_TEMPLATE,
        ),
        (
            "space review",
            LEGACY_SPACE_REVIEW_SHA256,
            SPACE_REVIEW_TEMPLATE,
        ),
        (
            "automations",
            LEGACY_AUTOMATIONS_SHA256,
            AUTOMATIONS_TEMPLATE,
        ),
        (
            "skill import",
            LEGACY_SKILL_IMPORT_COMPAT_SHA256,
            SKILL_IMPORT_COMPAT_TEMPLATE,
        ),
        (
            "browser automation",
            LEGACY_BROWSER_AUTOMATION_SHA256,
            BROWSER_AUTOMATION_TEMPLATE,
        ),
        (
            "browser automation reference",
            &[],
            BROWSER_AUTOMATION_REFERENCE_TEMPLATE,
        ),
        (
            "bound sites",
            LEGACY_BOUND_SITES_SHA256,
            BOUND_SITES_TEMPLATE,
        ),
        (
            "bound sites cheat sheet",
            LEGACY_BOUND_SITES_CHEATSHEET_SHA256,
            BOUND_SITES_CHEATSHEET_TEMPLATE,
        ),
        (
            "interactive artifacts",
            LEGACY_INTERACTIVE_ARTIFACTS_SHA256,
            INTERACTIVE_ARTIFACTS_TEMPLATE,
        ),
        (
            "research team",
            LEGACY_RESEARCH_TEAM_SHA256,
            RESEARCH_TEAM_TEMPLATE,
        ),
        (
            "researcher",
            LEGACY_RESEARCH_TEAM_RESEARCHER_SHA256,
            RESEARCH_TEAM_RESEARCHER_TEMPLATE,
        ),
        (
            "web research",
            LEGACY_WEB_RESEARCH_SHA256,
            WEB_RESEARCH_TEMPLATE,
        ),
        (
            "link-only sites",
            LEGACY_WEB_RESEARCH_LINK_ONLY_SHA256,
            WEB_RESEARCH_LINK_ONLY_TEMPLATE,
        ),
        ("comparing", LEGACY_COMPARING_SHA256, COMPARING_TEMPLATE),
        (
            "getting around",
            LEGACY_GETTING_AROUND_SHA256,
            GETTING_AROUND_TEMPLATE,
        ),
        (
            "skill reading",
            LEGACY_SKILL_READING_SHA256,
            SKILL_READING_TEMPLATE,
        ),
    ];

    /// A space's unedited copy of a bundled file is brought up to date only when it is one of the
    /// file's earlier copies, so each earlier copy is a different version and none is the current
    /// file. Two changes to one file that land one after the other each list the copy from before
    /// their own change: the second lists the file the first one shipped. One more digest of the
    /// file both started from repeats one already listed, and a space that got the first one's
    /// file would keep it as if the person had edited it. An entry is a digest, never a copy, and
    /// each file now fits what an upgrade reads, so its digest still matches once it is an earlier
    /// copy.
    #[test]
    fn each_bundled_files_earlier_copies_are_different_versions() {
        let is_digest = |entry: &str| {
            entry.len() == 64
                && entry
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        };
        for (name, earlier, current) in UPGRADED_FILES {
            assert!(
                current.len() <= EARLIER_COPY_READ_CAP,
                "{name}: {} bytes, more than an upgrade reads (EARLIER_COPY_READ_CAP)",
                current.len()
            );
            let current = sha256_hex(current.as_bytes());
            for (index, digest) in earlier.iter().enumerate() {
                assert!(
                    is_digest(digest),
                    "{name}: earlier copy {} is not a SHA-256 in lowercase hex; list the old file's digest (see LEGACY_INSTAFY_SHA256)",
                    index + 1
                );
                assert_ne!(
                    *digest,
                    current,
                    "{name}: earlier copy {} is the current file",
                    index + 1
                );
                assert!(
                    !earlier[..index].contains(digest),
                    "{name}: earlier copy {} repeats one before it; list the digest of the file the change before this one shipped instead",
                    index + 1
                );
            }
        }
    }

    /// An upgrade replaces a file only when its bytes are exactly an earlier copy whose digest its
    /// list holds. An edit is kept, and so is the same text with a space or a line ending more or
    /// less, an empty file and bytes that are not UTF-8; the current file is left as it is, and a
    /// missing one is written.
    #[test]
    fn an_upgrade_replaces_only_an_unedited_earlier_copy() {
        let workspace = tempdir().expect("workspace");
        let path = workspace.path().join(".agents/skills/demo/SKILL.md");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let earlier = "---\nname: demo\n---\n\n# Demo\n\nThe copy Instafy shipped before.\n";
        let current = "---\nname: demo\n---\n\n# Demo\n\nThe copy Instafy ships now.\n";
        let digest = sha256_hex(earlier.as_bytes());
        let listed = [digest.as_str()];
        let upgrade = || upgrade_bundled_skill(workspace.path(), &path, &listed, current);

        assert!(upgrade());
        assert_eq!(fs::read_to_string(&path).unwrap(), current);
        assert!(!upgrade());
        assert_eq!(fs::read_to_string(&path).unwrap(), current);

        fs::write(&path, earlier).unwrap();
        assert!(upgrade());
        assert_eq!(fs::read_to_string(&path).unwrap(), current);

        for kept in [
            format!("{earlier}Our own rule.\n").into_bytes(),
            earlier.trim_end().as_bytes().to_vec(),
            format!("{earlier}\n").into_bytes(),
            format!(" {earlier}").into_bytes(),
            earlier.replace('\n', "\r\n").into_bytes(),
            Vec::new(),
            [earlier.as_bytes(), b"\xff"].concat(),
        ] {
            fs::write(&path, &kept).unwrap();
            assert!(!upgrade(), "{:?}", String::from_utf8_lossy(&kept));
            assert_eq!(fs::read(&path).unwrap(), kept);
        }
    }

    /// An upgrade reads at most `EARLIER_COPY_READ_CAP` bytes of a file: a longer file is an edited
    /// one, kept even were its digest listed, and a file of exactly that length is still compared.
    #[test]
    fn a_file_longer_than_an_upgrade_reads_is_kept() {
        let workspace = tempdir().expect("workspace");
        let path = workspace.path().join(INSTAFY_FILENAME);
        let at_cap = "a".repeat(EARLIER_COPY_READ_CAP);
        let longer = format!("{at_cap}a");
        let digests = [sha256_hex(at_cap.as_bytes()), sha256_hex(longer.as_bytes())];
        let listed = [digests[0].as_str(), digests[1].as_str()];

        fs::write(&path, &longer).unwrap();
        assert!(!upgrade_bundled_skill(
            workspace.path(),
            &path,
            &listed,
            INSTAFY_TEMPLATE
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), longer);

        fs::write(&path, &at_cap).unwrap();
        assert!(upgrade_bundled_skill(
            workspace.path(),
            &path,
            &listed,
            INSTAFY_TEMPLATE
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), INSTAFY_TEMPLATE);
    }

    /// A file with no earlier copy yet is written when it is missing and kept otherwise, an empty
    /// file included, and an empty file is no list's earlier copy.
    #[test]
    fn with_no_earlier_copy_only_a_missing_file_is_written() {
        let workspace = tempdir().expect("workspace");
        let path = workspace.path().join(AGENTS_DOC_FILENAME);
        assert!(upgrade_bundled_skill(
            workspace.path(),
            &path,
            &[],
            AGENTS_DOC_TEMPLATE
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), AGENTS_DOC_TEMPLATE);
        let digest = sha256_hex(b"an earlier copy\n");
        let cases: [(&str, &[&str]); 3] = [
            ("", &[]),
            ("# How we work\n", &[]),
            ("", &[digest.as_str()]),
        ];
        for (kept, earlier) in cases {
            fs::write(&path, kept).unwrap();
            assert!(!upgrade_bundled_skill(
                workspace.path(),
                &path,
                earlier,
                AGENTS_DOC_TEMPLATE
            ));
            assert_eq!(fs::read_to_string(&path).unwrap(), kept);
        }
    }

    /// An earlier copy behind a link is never replaced, and the link's target is left as it is: a
    /// link to a file outside the space, a skill folder that links outside it, and a link to
    /// nothing, whose target is never created.
    #[cfg(unix)]
    #[test]
    fn an_earlier_copy_behind_a_link_is_never_replaced() {
        use std::os::unix::fs::symlink;
        let workspace = tempdir().expect("workspace");
        let outside = tempdir().expect("outside workspace");
        let earlier = "# Demo\n\nThe copy Instafy shipped before.\n";
        let digest = sha256_hex(earlier.as_bytes());
        let listed = [digest.as_str()];
        let skill = workspace.path().join(".agents/skills/demo/SKILL.md");
        let folder = skill.parent().unwrap();
        let external = outside.path().join("SKILL.md");
        fs::write(&external, earlier).unwrap();
        let upgrade = || upgrade_bundled_skill(workspace.path(), &skill, &listed, "# Demo\n");

        fs::create_dir_all(folder).unwrap();
        symlink(&external, &skill).unwrap();
        assert!(!upgrade());
        assert_eq!(fs::read_to_string(&external).unwrap(), earlier);

        fs::remove_file(&skill).unwrap();
        fs::remove_dir(folder).unwrap();
        symlink(outside.path(), folder).unwrap();
        assert!(!upgrade());
        assert_eq!(fs::read_to_string(&external).unwrap(), earlier);

        fs::remove_file(folder).unwrap();
        fs::create_dir_all(folder).unwrap();
        let dangling = outside.path().join("created-outside.md");
        symlink(&dangling, &skill).unwrap();
        assert!(!upgrade());
        assert!(!dangling.exists());
    }

    /// The earlier copies kept whole under `src/jobs/legacy/`: every one of `AGENTS.md`,
    /// `CLAUDE.md` and `INSTAFY.md`, which the local-engine preflight test checks
    /// (`claude_code::preflight`), and the link-only list's, which the controller's, the CLI's and
    /// the Shared Browser's tests read. Each prefix, the list of its file and where the file goes.
    const KEPT_EARLIER_COPIES: &[(&str, &[&str], &str, &str)] = &[
        (
            "agents-doc-",
            LEGACY_AGENTS_DOC_SHA256,
            AGENTS_DOC_FILENAME,
            AGENTS_DOC_TEMPLATE,
        ),
        (
            "claude-doc-",
            LEGACY_CLAUDE_DOC_SHA256,
            CLAUDE_DOC_FILENAME,
            CLAUDE_DOC_TEMPLATE,
        ),
        (
            "instafy-doc-",
            LEGACY_INSTAFY_SHA256,
            INSTAFY_FILENAME,
            INSTAFY_TEMPLATE,
        ),
        (
            "web-research-link-only-",
            LEGACY_WEB_RESEARCH_LINK_ONLY_SHA256,
            WEB_RESEARCH_LINK_ONLY_RELATIVE_PATH,
            WEB_RESEARCH_LINK_ONLY_TEMPLATE,
        ),
    ];

    /// The name and text of each earlier copy kept whole whose name starts with `prefix`.
    fn kept_earlier_copies(prefix: &str) -> Vec<(String, String)> {
        let legacy = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/jobs/legacy");
        let mut copies: Vec<(String, String)> = fs::read_dir(legacy)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter_map(|path| {
                let name = path.file_name()?.to_str()?.to_string();
                name.starts_with(prefix)
                    .then(|| (name, fs::read_to_string(&path).unwrap()))
            })
            .collect();
        copies.sort();
        copies
    }

    /// Each earlier copy kept whole is one its list holds, no longer than
    /// `LONGEST_EARLIER_COPY_BYTES`, and no other bundled file keeps a copy: their lists hold
    /// digests alone. Every earlier `AGENTS.md`, `CLAUDE.md` and `INSTAFY.md` stays a file, one for
    /// each digest, since the preflight test checks every version. A dotfile (Finder's
    /// `.DS_Store`) is no copy.
    #[test]
    fn kept_earlier_copies_hash_to_their_listed_digests() {
        let legacy = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/jobs/legacy");
        for entry in fs::read_dir(legacy).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            assert!(
                KEPT_EARLIER_COPIES
                    .iter()
                    .any(|(prefix, ..)| name.starts_with(prefix)),
                "legacy/{name}: only the earlier copies of AGENTS.md, CLAUDE.md, INSTAFY.md and the link-only list are kept whole; list the old file's digest instead"
            );
        }
        for (prefix, listed, ..) in KEPT_EARLIER_COPIES {
            let copies = kept_earlier_copies(prefix);
            assert!(!copies.is_empty(), "{prefix}");
            let digests: Vec<String> = copies
                .iter()
                .map(|(name, text)| {
                    assert!(
                        text.len() <= LONGEST_EARLIER_COPY_BYTES,
                        "legacy/{name}: {} bytes; raise LONGEST_EARLIER_COPY_BYTES",
                        text.len()
                    );
                    let digest = sha256_hex(text.as_bytes());
                    assert!(
                        listed.contains(&digest.as_str()),
                        "legacy/{name}: its SHA-256 {digest} is not listed"
                    );
                    digest
                })
                .collect();
            if *prefix != "web-research-link-only-" {
                assert_eq!(
                    copies.len(),
                    listed.len(),
                    "{prefix}: one legacy/{prefix}vN.md for each listed digest, since the local-engine preflight test reads every earlier version"
                );
                for digest in *listed {
                    assert!(
                        digests.iter().any(|kept| kept == digest),
                        "{prefix}: {digest} is listed but no legacy/{prefix}vN.md holds it; the local-engine preflight test reads every earlier version"
                    );
                }
            }
        }
    }

    /// The scaffold replaces each earlier copy kept whole, unedited, with the current file, and
    /// keeps an edited one.
    #[test]
    fn the_scaffold_replaces_each_kept_earlier_copy_and_keeps_an_edited_one() {
        for (prefix, _, relative, current) in KEPT_EARLIER_COPIES {
            let workspace = tempdir().expect("workspace");
            let path = workspace.path().join(relative);
            ensure_project_memory_scaffold(workspace.path());
            for (name, earlier) in kept_earlier_copies(prefix) {
                fs::write(&path, &earlier).unwrap();
                ensure_project_memory_scaffold(workspace.path());
                assert_eq!(fs::read_to_string(&path).unwrap(), *current, "{name}");
                let edited = format!("{earlier}\nOur own line.\n");
                fs::write(&path, &edited).unwrap();
                ensure_project_memory_scaffold(workspace.path());
                assert_eq!(fs::read_to_string(&path).unwrap(), edited, "{name}");
            }
        }
    }

    /// Each earlier version of `AGENTS.md`'s "Reading the web" that a kept copy holds is one that
    /// a turn without the file still knows (`earlier_reading_the_web_sections`), but the current
    /// one's: a copy a space edited that says its rules word for word gives the current section
    /// (`jobs::tests::a_turn_without_agents_md_reads_the_web_as_instafy_ships_it_from_an_earlier_copy`).
    #[test]
    fn every_earlier_reading_the_web_section_is_known() {
        let heading = super::super::READING_THE_WEB_SECTION;
        let current =
            super::super::markdown_section(AGENTS_DOC_TEMPLATE, heading).expect("section");
        let mut earlier: Vec<String> = kept_earlier_copies("agents-doc-")
            .iter()
            .filter_map(|(_, text)| super::super::markdown_section(text, heading))
            .filter(|section| *section != current)
            .collect();
        earlier.sort();
        earlier.dedup();
        assert!(!earlier.is_empty());
        let mut known: Vec<String> = earlier_reading_the_web_sections().collect();
        known.sort();
        assert_eq!(known, earlier);
    }

    /// A command that outlives its wait is still running: a map turn left two such lookups behind
    /// and replied with six minutes left, before its sights and day plan were in. Its model runs
    /// commands from code, where a command still running comes back with a `session_id` and no
    /// `exit_code`. `AGENTS.md` says so, says how to wait (`write_stdin` with that `session_id` and
    /// no input) before replying or using what the command makes, and says a server never exits,
    /// so a turn never waits on one.
    #[test]
    fn agents_doc_says_to_wait_for_a_command_still_running() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let responsiveness = doc
            .split("## Responsiveness")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Responsiveness section");
        for needle in [
            "- A command still running hasn't finished: its result has a `session_id` and no `exit_code`.",
            "Before you reply or use what it makes, wait for it: `write_stdin` with that `session_id` and no input, until it exits. A server never exits: start one with `instafy preview open … --start`.",
        ] {
            assert!(
                responsiveness.contains(needle),
                "{needle}\n{responsiveness}"
            );
        }
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// In code, a command's result keeps a still-running command's `session_id` apart from its
    /// output, so a cell that prints only `r.output` shows an empty output and no sign the command
    /// runs on: a map turn did that with all of its commands, planned its days while its place
    /// lookups ran, and replied. `AGENTS.md` says to print the whole result (`text(r)` prints it as
    /// JSON); the plain-output form it named instead ("Process running with session ID …") is not
    /// what such a turn sees.
    #[test]
    fn agents_doc_says_to_print_a_commands_whole_result() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let responsiveness = doc
            .split("## Responsiveness")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Responsiveness section");
        assert!(
            responsiveness.contains(
                "its result has a `session_id` and no `exit_code`. In `exec`, print the whole result (`text(r)`), not `r.output` alone. Before you reply"
            ),
            "{responsiveness}"
        );
        assert!(!doc.contains("Process running with session ID"));
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A bare "keep going" carries on what the chat left open and the reply says which. A local
    /// test, Nov 4: after a page that marked its metro route unverified, a stopped edit to that
    /// page and an Undo, the turn after "keep going" asked "What would you like me to continue
    /// with…?". The routing step reads its own rule; the turn that carries on reads `AGENTS.md`'s
    /// "Replies", as a building turn and a browser turn are given it, and that turn never reads
    /// the routing step's rule, so the line names what it never carries on too: a change the
    /// person stopped or undid.
    #[test]
    fn agents_doc_says_a_bare_keep_going_carries_on_what_the_chat_left_open() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let doc = flat(AGENTS_DOC_TEMPLATE);
        let replies = doc
            .split("## Replies")
            .nth(1)
            .and_then(|rest| rest.split("## ").next())
            .expect("Replies section");
        assert!(
            replies.contains(
                "- A bare \"keep going\" carries on what the chat left open, never a change the person stopped or undid, and says which."
            ),
            "{replies}"
        );
        assert!(AGENTS_DOC_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A page of options cites each value's page and day, and a stated limit lists a row whose value is unknown
    /// apart: the bound-sites skill and its cheat sheet say so.
    #[test]
    fn the_bound_sites_skill_and_cheat_sheet_say_to_cite_each_value() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            flat(BOUND_SITES_TEMPLATE)
                .contains("`site.byFilter` lists a row whose value is unknown apart")
        );
        let sheet_text = flat(BOUND_SITES_CHEATSHEET_TEMPLATE);
        assert!(sheet_text.contains("No value is a dash, \"n/a\" or \"?\""));
        assert!(
            sheet_text.contains("each value cites them (\"checked 17 Oct on fleetfeet.com ↗\"")
        );
        assert!(sheet_text.contains(
            "`date` the day you read it and `viewer` how (the reader that read it, such as `server fetch` or `shared browser`)"
        ));
        assert!(sheet_text.contains("and one without `viewer` shows its page alone"));
    }

    #[test]
    fn a_canonical_checkout_with_history_is_left_as_main_has_it() {
        let workspace = tempdir().expect("workspace");
        let folder = workspace.path();
        // A space's main: managed files as the controller committed them, one
        // edited by the team and one older than this runtime's bundle, and no
        // bound-sites skill yet.
        let edited = "# How our team works together\n";
        let older = "an older bundled agent-collaboration skill\n";
        commit_test_checkout(
            folder,
            "Add the team's notes",
            "someone@example.com",
            &[
                (INSTAFY_FILENAME, INSTAFY_TEMPLATE),
                (COLLABORATION_RELATIVE_PATH, edited),
                (AGENT_COLLABORATION_RELATIVE_PATH, older),
            ],
        );

        ensure_project_memory_scaffold_in(folder, ScaffoldScope::Canonical);

        assert_eq!(test_checkout_status(folder), "", "nothing left unsaved");
        assert!(!folder.join(AGENTS_DOC_FILENAME).exists());
        assert!(!folder.join(BOUND_SITES_RELATIVE_PATH).exists());
        assert!(!folder.join(BOUND_SITES_CHEATSHEET_RELATIVE_PATH).exists());
        let read = |path: &str| fs::read_to_string(folder.join(path)).unwrap();
        assert_eq!(read(COLLABORATION_RELATIVE_PATH), edited);
        assert_eq!(read(AGENT_COLLABORATION_RELATIVE_PATH), older);

        // The same folder kept by this runtime (a Desktop folder) is still
        // scaffolded, and nothing is committed to its history.
        ensure_project_memory_scaffold_in(folder, ScaffoldScope::Local);
        assert_eq!(read(BOUND_SITES_RELATIVE_PATH), BOUND_SITES_TEMPLATE);
        assert_eq!(
            read(AGENT_COLLABORATION_RELATIVE_PATH),
            AGENT_COLLABORATION_TEMPLATE
        );
        assert_eq!(
            git_stdout_trimmed(folder, &["rev-list", "--count", "HEAD"]).as_deref(),
            Some("1")
        );
    }

    #[test]
    fn runtime_pack_files_reach_a_canonical_checkout_with_history_and_stay_unsaved() {
        let packs = tempdir().expect("packs");
        let dir = crate::skill_packs::tests::make_pack(packs.path(), "demo", true);
        let pack = crate::skill_packs::load_pack(&dir).expect("pack");
        TEST_RUNTIME_PACKS.with(|packs| *packs.borrow_mut() = vec![pack]);
        let workspace = tempdir().expect("workspace");
        let folder = workspace.path();
        commit_test_checkout(
            folder,
            "Add the team's notes",
            "someone@example.com",
            &[(INSTAFY_FILENAME, INSTAFY_TEMPLATE)],
        );

        ensure_project_memory_scaffold_in(folder, ScaffoldScope::Canonical);
        TEST_RUNTIME_PACKS.with(|packs| packs.borrow_mut().clear());

        assert!(folder.join(".agents/skills/demo/SKILL.md").is_file());
        assert!(folder.join(".agents/skills/demo/scripts/run.mjs").is_file());
        assert!(
            !folder.join(BOUND_SITES_RELATIVE_PATH).exists(),
            "the rest stays the controller's"
        );
        assert_eq!(test_checkout_status(folder), "", "nothing left unsaved");
    }

    /// A folder in the place of a file of the scaffold is not added: `git add` would start a git
    /// of its own in a nested repository there that the index lists as a submodule, and that git
    /// runs the filter the nested repository's settings name. A nested repository the index does
    /// not list and an ordinary folder stay out as well, and the files beside them are committed.
    #[cfg(unix)]
    #[test]
    fn a_folder_in_the_place_of_a_scaffold_file_is_not_added() {
        use crate::git_env::test_support::{
            PLANTED_ATTRIBUTES, Planted, own_repository, plain_instafy_git, printed,
            rewrite_for_a_second_look, write,
        };
        for listed in [true, false] {
            let temp = tempdir().unwrap();
            let planted = Planted::new(&temp.path().join("planted"));
            let folder = temp.path().join("space");
            fs::create_dir_all(folder.join(".instafy")).unwrap();
            let git = |args: &[&str]| printed(plain_instafy_git(&folder).args(args));
            git(&["init", "-q", "-b", "main"]);
            write(&folder.join("README.md"), "# A new space\n");
            git(&["add", "--", "README.md"]);
            let nested = folder.join(AGENTS_SCRIPT_FILENAME);
            own_repository(&nested, &[("in.txt", "inner\n")]);
            planted.define_in(&nested.join(".git"));
            write(&nested.join(".git/info/attributes"), PLANTED_ATTRIBUTES);
            if listed {
                git(&["add", "--", AGENTS_SCRIPT_FILENAME]);
            }
            printed(
                plain_instafy_git(&folder)
                    .env("GIT_AUTHOR_EMAIL", "service-runtime@instafy.dev")
                    .args(["commit", "-q", "-m", SPACE_CREATED_TITLE]),
            );
            rewrite_for_a_second_look(&nested.join("in.txt"), "INNER\n");
            write(
                &folder.join(CLAUDE_DOC_FILENAME).join("notes.txt"),
                "mine\n",
            );
            write(&folder.join(AGENTS_DOC_FILENAME), "managed\n");
            if listed {
                // The fixture bites: with a copy of the index, plain git's add looks inside.
                let index = temp.path().join("index-as-before");
                fs::copy(folder.join(".instafy/.git/index"), &index).unwrap();
                printed(
                    plain_instafy_git(&folder)
                        .env("GIT_INDEX_FILE", &index)
                        .args(["add", "-A", "--", AGENTS_SCRIPT_FILENAME]),
                );
                assert!(
                    planted.ran().contains(&"clean".to_string()),
                    "plain git's add looks inside the submodule: {:?}",
                    planted.ran()
                );
            }
            planted.forget();

            maybe_commit_project_memory_scaffold(&folder, true);
            assert_eq!(planted.ran(), Vec::<String>::new(), "listed: {listed}");
            assert_eq!(
                git(&["show", "--name-only", "--pretty=format:", "HEAD"]),
                AGENTS_DOC_FILENAME,
                "listed: {listed}"
            );
        }
    }

    /// The tip the scaffold looks at can be signed, and the repository's settings name the
    /// program that checks a signature: it does not run, and the scaffold is committed. Plain
    /// git, as it asked before, runs it.
    #[cfg(unix)]
    #[test]
    fn a_signed_tip_is_read_without_the_program_that_checks_it() {
        use crate::git_env::test_support::{Planted, plain_instafy_git, printed, write};
        let temp = tempdir().unwrap();
        let planted = Planted::new(&temp.path().join("planted"));
        let folder = temp.path().join("space");
        fs::create_dir_all(folder.join(".instafy")).unwrap();
        let git = |args: &[&str]| printed(plain_instafy_git(&folder).args(args));
        git(&["init", "-q", "-b", "main"]);
        let tree = git(&["write-tree"]);
        let person = "Instafy <service-runtime@instafy.dev> 1700000000 +0000";
        let text = temp.path().join("signed-commit");
        write(
            &text,
            format!(
                "tree {tree}\nauthor {person}\ncommitter {person}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n not a signature\n -----END PGP SIGNATURE-----\n\n{SPACE_CREATED_TITLE}\n"
            ),
        );
        let text = text.to_str().unwrap();
        let commit = git(&["hash-object", "-t", "commit", "-w", "--", text]);
        git(&["update-ref", "HEAD", &commit]);
        // A hook's stand-in is a program of its own, which is what git takes for this setting.
        let programs = temp.path().join("programs");
        planted.hooks_in(&programs, &["gpg"]);
        let program = programs.join("hooks").join("gpg");
        git(&["config", "gpg.program", program.to_str().unwrap()]);
        git(&["config", "log.showSignature", "true"]);
        write(&folder.join(AGENTS_DOC_FILENAME), "managed\n");

        git(&["log", "-1", "--pretty=%s"]);
        assert_eq!(planted.ran(), ["hook-gpg"], "run as before");
        planted.forget();
        maybe_commit_project_memory_scaffold(&folder, true);
        assert_eq!(planted.ran(), Vec::<String>::new());
        assert!(
            holds_canonical_history(&folder),
            "the scaffold is committed"
        );
    }

    /// A repository that is there and cannot be opened may hold a history, so a canonical checkout
    /// with one gets no scaffold, and one with no repository does.
    #[test]
    fn a_repository_that_does_not_open_is_left_without_a_scaffold() {
        let workspace = tempdir().unwrap();
        let folder = workspace.path();
        assert!(!holds_canonical_history(folder), "no repository");
        commit_test_checkout(
            folder,
            SPACE_CREATED_TITLE,
            "service-runtime@instafy.dev",
            &[("README.md", "seed")],
        );
        assert!(!holds_canonical_history(folder));
        fs::write(folder.join(".instafy/.git/config"), "[core\n").unwrap();
        assert!(holds_canonical_history(folder));
        ensure_project_memory_scaffold_in(folder, ScaffoldScope::Canonical);
        assert!(!folder.join(AGENTS_DOC_FILENAME).exists());
    }

    #[test]
    fn only_a_root_commit_with_the_seed_identity_allows_canonical_scaffolding() {
        for (title, email, seed) in [
            (SPACE_CREATED_TITLE, "someone@example.com", false),
            ("Personal notes", "service-runtime@instafy.dev", false),
            (SPACE_CREATED_TITLE, "service-runtime@instafy.dev", true),
        ] {
            let workspace = tempdir().unwrap();
            let folder = workspace.path();
            commit_test_checkout(folder, title, email, &[("README.md", "one")]);
            assert_eq!(holds_canonical_history(folder), !seed);
            if seed {
                fs::write(folder.join("README.md"), "two").unwrap();
                commit_test_checkout_all(folder, SPACE_CREATED_TITLE);
                assert!(holds_canonical_history(folder));
            }
        }
    }

    #[test]
    fn scaffold_retry_after_an_index_lock_keeps_ignored_and_unrelated_paths_out() {
        let workspace = tempdir().unwrap();
        let folder = workspace.path();
        commit_test_checkout(
            folder,
            SPACE_CREATED_TITLE,
            "service-runtime@instafy.dev",
            &[(".gitignore", "AGENTS.md\n")],
        );
        let lock = folder.join(".instafy/.git/index.lock");
        fs::write(&lock, "busy").unwrap();
        fs::write(folder.join(AGENTS_DOC_FILENAME), "ignored").unwrap();
        fs::write(folder.join(CLAUDE_DOC_FILENAME), "managed").unwrap();
        fs::write(folder.join("notes.md"), "unrelated").unwrap();
        maybe_commit_project_memory_scaffold(folder, true);
        assert_eq!(fs::read_to_string(&lock).unwrap(), "busy");
        assert!(!holds_canonical_history(folder));
        fs::remove_file(lock).unwrap();

        // The files were already present when the next turn began.
        maybe_commit_project_memory_scaffold(folder, false);
        assert_eq!(
            git_stdout_trimmed(folder, &["ls-files"]).as_deref(),
            Some(".gitignore\nCLAUDE.md")
        );
        assert!(holds_canonical_history(folder));
    }

    #[test]
    fn missing_scaffold_files_never_stage_the_whole_folder() {
        let workspace = tempdir().unwrap();
        let folder = workspace.path();
        commit_test_checkout(
            folder,
            LEGACY_SEED_TITLE,
            "service-runtime@instafy.dev",
            &[("README.md", "seed")],
        );
        fs::write(folder.join("notes.md"), "unrelated").unwrap();
        maybe_commit_project_memory_scaffold(folder, false);
        assert_eq!(
            git_stdout_trimmed(folder, &["ls-files"]).as_deref(),
            Some("README.md")
        );
        assert!(!holds_canonical_history(folder));
    }

    #[test]
    fn a_canonical_seed_repo_is_scaffolded_and_committed() {
        // A space seeded before its first version read "Space created", and one since.
        for seed_title in [LEGACY_SEED_TITLE, "Space created"] {
            let workspace = tempdir().expect("workspace");
            let folder = workspace.path();
            commit_test_checkout(
                folder,
                seed_title,
                "service-runtime@instafy.dev",
                &[("README.md", "# A new space\n")],
            );

            ensure_project_memory_scaffold_in(folder, ScaffoldScope::Canonical);

            // History names the scaffold's version as it names the seed.
            assert_eq!(
                git_stdout_trimmed(folder, &["log", "-1", "--pretty=%s"]).as_deref(),
                Some("Space created"),
                "{seed_title}"
            );
            let committed =
                git_stdout_trimmed(folder, &["show", "--name-only", "--pretty=format:", "HEAD"])
                    .expect("committed paths");
            for path in [
                INSTAFY_FILENAME,
                AGENTS_DOC_FILENAME,
                COLLABORATION_RELATIVE_PATH,
                BOUND_SITES_RELATIVE_PATH,
                BOUND_SITES_CHEATSHEET_RELATIVE_PATH,
            ] {
                assert!(
                    committed.lines().any(|line| line == path),
                    "{seed_title}: {path} committed"
                );
            }
            assert_eq!(test_checkout_status(folder), "", "{seed_title}");
        }
    }

    /// The scaffold's first commit is the one `git commit` made, on a seed repository and on one
    /// with no commit yet: the same commit, by the repository's own identity, and the same lines
    /// in the reflog as plain git leaves in a twin. It is built without `git commit`, by a git
    /// that reads none of the repository's settings, so the hooks, the file monitor and the filter
    /// a turn planted there do not run. The twin has the same filter and file monitor planted,
    /// stand-ins that change nothing in what git writes, and plain git runs them.
    #[cfg(unix)]
    #[test]
    fn the_scaffolds_commit_is_plain_gits_and_runs_nothing_the_repository_names() {
        use crate::git_env::test_support::{Planted, plain_instafy_git, printed, write};
        const DATE: &str = "1700000100 +0000";
        const HOOKS: [&str; 6] = [
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
            "post-index-change",
            "reference-transaction",
        ];
        for seeded in [true, false] {
            let temp = tempdir().expect("temp");
            let build = |name: &str| {
                let folder = temp.path().join(name);
                fs::create_dir_all(folder.join(".instafy")).expect("folder");
                printed(plain_instafy_git(&folder).args(["init", "-q", "-b", "main"]));
                if seeded {
                    write(&folder.join("README.md"), "# A new space\n");
                    printed(plain_instafy_git(&folder).args(["add", "--", "README.md"]));
                    printed(
                        plain_instafy_git(&folder)
                            .env("GIT_AUTHOR_EMAIL", "service-runtime@instafy.dev")
                            .args(["commit", "-q", "-m", SPACE_CREATED_TITLE]),
                    );
                }
                let planted = Planted::new(&temp.path().join(format!("planted-{name}")));
                let git_dir = folder.join(".instafy").join(".git");
                planted.define_in(&git_dir);
                write(&git_dir.join("info/attributes"), "* filter=planted\n");
                (folder, planted)
            };
            let ((space, planted), (twin, planted_in_the_twin)) = (build("space"), build("twin"));
            planted.hooks_in(&space.join(".instafy").join(".git"), &HOOKS);

            TEST_SCAFFOLD_COMMIT_DATE.with(|date| date.set(Some(DATE)));
            ensure_project_memory_scaffold(&space);
            TEST_SCAFFOLD_COMMIT_DATE.with(|date| date.set(None));
            assert_eq!(planted.ran(), Vec::<String>::new(), "seeded: {seeded}");

            // The twin gets the same files, and the commit as the scaffold made it before: the
            // identity written when the repository has none, each file added, and `git commit`.
            let committed =
                git_stdout_trimmed(&space, &["show", "--name-only", "--pretty=format:", "HEAD"])
                    .expect("the scaffold's commit");
            assert!(committed.lines().any(|path| path == AGENTS_DOC_FILENAME));
            let as_before = |args: &[&str]| {
                let mut git = plain_instafy_git(&twin);
                for identity in [
                    "AUTHOR_NAME",
                    "AUTHOR_EMAIL",
                    "COMMITTER_NAME",
                    "COMMITTER_EMAIL",
                ] {
                    git.env_remove(format!("GIT_{identity}"));
                }
                printed(
                    git.env("GIT_AUTHOR_DATE", DATE)
                        .env("GIT_COMMITTER_DATE", DATE)
                        .args(args),
                )
            };
            as_before(&["config", "user.name", "Instafy Studio"]);
            as_before(&["config", "user.email", "studio@instafy.dev"]);
            for path in committed.lines().filter(|path| !path.is_empty()) {
                fs::create_dir_all(twin.join(path).parent().expect("a folder")).expect("folder");
                fs::copy(space.join(path), twin.join(path)).expect("a scaffold file");
                as_before(&["add", "-A", "--", path]);
            }
            as_before(&["commit", "-q", "--no-gpg-sign", "-m", SPACE_CREATED_TITLE]);
            assert!(
                planted_in_the_twin.ran().contains(&"clean".to_string()),
                "seeded: {seeded}: run as before, the commit runs what is planted: {:?}",
                planted_in_the_twin.ran()
            );

            let read = |folder: &Path, args: &[&str]| {
                printed(
                    plain_instafy_git(folder)
                        .args(["-c", "core.hooksPath=/dev/null"])
                        .args(["-c", "core.fsmonitor=false"])
                        .args(args),
                )
            };
            for args in [
                &["rev-parse", "HEAD"][..],
                &["cat-file", "-p", "HEAD"][..],
                &["symbolic-ref", "HEAD"][..],
                &["ls-files", "--stage"][..],
            ] {
                assert_eq!(
                    read(&space, args),
                    read(&twin, args),
                    "seeded: {seeded}: {args:?}"
                );
            }
            let commit = read(&space, &["cat-file", "-p", "HEAD"]);
            assert!(
                commit.contains("\nauthor Instafy Studio <studio@instafy.dev> 1700000100 +0000\n"),
                "{commit}"
            );
            assert_eq!(commit.contains("\nparent "), seeded, "{commit}");
            for log in ["logs/HEAD", "logs/refs/heads/main"] {
                let lines = |folder: &Path| {
                    fs::read_to_string(folder.join(".instafy/.git").join(log)).expect("a reflog")
                };
                assert_eq!(lines(&space), lines(&twin), "seeded: {seeded}: {log}");
                let last = if seeded {
                    "\tcommit: Space created\n"
                } else {
                    "\tcommit (initial): Space created\n"
                };
                assert!(lines(&space).ends_with(last), "{}", lines(&space));
            }
        }
    }

    #[test]
    fn artifact_builders_share_the_action_schema_and_keep_approval_with_the_host() {
        for guide in [INTERACTIVE_ARTIFACTS_TEMPLATE, BOUND_SITES_TEMPLATE] {
            for required in [
                "bound.json",
                r#"<form data-instafy-action="vote"></form>"#,
                "instafyBind.intent",
            ] {
                assert!(guide.contains(required), "missing {required}");
            }
        }
        let bound = BOUND_SITES_TEMPLATE;
        assert!(bound.contains("instafy bind actions <dir>"));
        assert!(bound.contains("Only try safe script actions."));
        assert!(bound.contains("Leave approvals to the person"));
        assert!(!bound.contains("run each script intent"));
    }

    #[test]
    fn bound_sites_skill_never_ships_an_agent_only_site_or_a_login_step() {
        // An agent-only site is a page of dead buttons wherever nobody can ask, and a reply that
        // tells a Studio user to run `instafy login` sends them to a terminal they do not have.
        let skill = BOUND_SITES_TEMPLATE;
        assert!(skill.contains("Every site needs at least one `script` intent"));
        assert!(skill.contains("`status: \"uncertain\"`"));
        assert!(skill.contains("Never switch that intent to `agent` instead."));
        assert!(skill.contains("an optional extra \"Ask Octo\" next to a script intent"));
        assert!(skill.contains("Do not tell the user to run `instafy login`"));
        // Ask Octo is the clicker's own message through Studio; the binder holds no login.
        assert!(skill.contains("sends it as the clicker's own chat message"));
        assert!(skill.contains("(`agent executor: host`)"));
        assert!(!skill.contains("their own login"));
        // A public link carries the viewer token; the bare tunnel URL is never shared.
        assert!(
            skill.contains("share the `public link` line of its `logFile`, whole: it carries the")
        );
        assert!(skill.contains("Never share the bare tunnel URL."));
        // One command, inside the site's folder, serves the site on a port the CLI picks and
        // shows its card: no detached serve, no port named by the skill, no sentence pointing
        // at a card.
        assert!(skill.contains(
            "`(cd <dir> && instafy preview open --title '<short title>' --serve-cmd \"instafy bind serve . --port {port} --preview\" --start --json)`"
        ));
        for gone in ["--detach", "4173", "free port", "from the card"] {
            assert!(!skill.contains(gone), "{gone}");
            assert!(!INTERACTIVE_ARTIFACTS_TEMPLATE.contains(gone), "{gone}");
        }
        assert!(!BOUND_SITES_CHEATSHEET_TEMPLATE.contains("--detach"));
        // The router picks it by what it is, not by shopping words in one language.
        assert!(skill.contains(
            "routing_keywords: bound site, bound.json, live page, check again, re-check, two-way, shared form, form from schema, data-instafy-action, bind actions, group order page\n"
        ));
        // A viewer can decline location. A near-me page also takes a typed place.
        assert!(skill.contains("always a typed\n   place too"));
        // Generated pages read the progress payload, end a job's status on done or error, and
        // copy a valid uncertain claim (instafy-bind's apply tests validate that example).
        assert!(
            BOUND_SITES_CHEATSHEET_TEMPLATE
                .contains("m.progress = {step?, of?, message?, source?}")
        );
        assert!(BOUND_SITES_CHEATSHEET_TEMPLATE.contains("done and error end the job"));
        assert!(
            BOUND_SITES_CHEATSHEET_TEMPLATE
                .contains("\"status\": \"uncertain\", \"basis\": \"live\"")
        );
    }

    /// `instafy preview open` takes the folder it runs in for the card's site: where opening the
    /// card starts it again, and the folder whose changes take a new picture for the card. Told
    /// to run it "from the site's folder", a turn ran it from the space's folder with the site's
    /// path in the serve command, so the card's site was the whole space and another chat's build
    /// took a new picture of it. The command goes into the site's folder itself, and serves `.`.
    #[test]
    fn bound_sites_starts_its_card_inside_the_sites_own_folder() {
        assert!(
            BOUND_SITES_TEMPLATE.contains(
                "**Serve it and show it in Studio in one command**, inside the site's folder:\n   `(cd <dir> && instafy preview open"
            ),
            "{BOUND_SITES_TEMPLATE}"
        );
        assert!(!BOUND_SITES_TEMPLATE.contains("from the site's folder"));
        assert!(BOUND_SITES_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A local test, Nov 7: a map's note, made in a turn that read no map skill, never ran the
    /// skill's own reload, and neither open view of the map showed the note, or its Undo, until it
    /// was reloaded by hand. The runtime now sends every open view of a site its reload once a
    /// change to the site is saved, so the skills that made each page tell a turn to send none of
    /// its own.
    #[test]
    fn a_turn_sends_no_reload_of_its_own() {
        for (name, template) in [
            ("hub", INTERACTIVE_ARTIFACTS_TEMPLATE),
            ("bound sites", BOUND_SITES_TEMPLATE),
            ("cheat sheet", BOUND_SITES_CHEATSHEET_TEMPLATE),
        ] {
            assert!(!template.contains("reload '{}'"), "{name}");
            assert!(!template.contains("needs a reload"), "{name}");
        }
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(flat(INTERACTIVE_ARTIFACTS_TEMPLATE).contains(
            "once your change is saved, every open view of the page loads it again by itself"
        ));
        assert!(flat(BOUND_SITES_TEMPLATE).contains(
            "every open viewer, on every device, reloads by itself once your change is saved: never ask people to reload by hand."
        ));
        assert!(
            flat(BOUND_SITES_CHEATSHEET_TEMPLATE)
                .contains("every open viewer shows the new list once your change is saved")
        );
    }

    #[test]
    fn group_participation_guidance_is_seeded_and_kept_current() {
        let tmp = tempdir().expect("temp dir");
        let path = tmp.path().join(GROUP_PARTICIPATION_RELATIVE_PATH);

        ensure_project_memory_scaffold(tmp.path());
        assert_eq!(
            fs::read_to_string(&path).expect("read group participation skill"),
            GROUP_PARTICIPATION_TEMPLATE
        );

        fs::write(&path, "stale policy\n").expect("write stale policy");
        ensure_project_memory_scaffold(tmp.path());
        let refreshed = fs::read_to_string(&path).expect("read refreshed policy");
        assert_eq!(refreshed, GROUP_PARTICIPATION_TEMPLATE);
        assert!(refreshed.contains("context_kind: policy"));
        assert!(refreshed.contains("context_parent: instafy-persistent-contexts"));
        assert!(refreshed.contains("always_include: true"));
        assert!(refreshed.contains(
            "`groupParticipation` decisions (`respond`, `claim`, `correct`, or `silent`"
        ));
        assert!(refreshed.contains("Do not add an artificial waiting period"));
        assert!(refreshed.contains("do not call tools"));
    }

    #[test]
    fn group_participation_policy_is_delivered_in_full_after_scaffold_refresh() {
        let tmp = tempdir().expect("temp dir");
        let path = tmp.path().join(GROUP_PARTICIPATION_RELATIVE_PATH);
        let question = "What follows from the rule already supplied in this conversation?";

        ensure_project_memory_scaffold(tmp.path());
        let snapshot = super::super::format_project_memory_snapshot(tmp.path(), question)
            .expect("ordinary main-turn memory snapshot");
        assert_eq!(
            snapshot
                .text
                .matches(GROUP_PARTICIPATION_TEMPLATE.trim())
                .count(),
            1
        );

        // Existing workspaces must receive the same complete pinned policy as new ones,
        // rather than retaining an obsolete decision procedure or only its index entry.
        fs::write(&path, "obsolete participation policy").expect("write old policy");
        ensure_project_memory_scaffold(tmp.path());
        let refreshed = super::super::format_project_memory_snapshot(tmp.path(), question)
            .expect("refreshed main-turn memory snapshot");
        assert_eq!(
            refreshed
                .text
                .matches(GROUP_PARTICIPATION_TEMPLATE.trim())
                .count(),
            1
        );
        assert!(!refreshed.text.contains("obsolete participation policy"));
    }

    #[test]
    fn scaffold_adds_space_review_without_overwriting_workspace_customization() {
        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        let skill = workspace.path().join(SPACE_REVIEW_RELATIVE_PATH);
        assert_eq!(
            fs::read_to_string(&skill).expect("review skill"),
            SPACE_REVIEW_TEMPLATE
        );
        let snapshot = super::super::format_project_memory_snapshot(
            workspace.path(),
            "$instafy-space-review Review this space and recommend useful next actions.",
        )
        .expect("space review memory snapshot");
        assert!(snapshot.text.contains(SPACE_REVIEW_TEMPLATE.trim()));
        assert!(snapshot.text.contains(
            "instafy conversation show <conversation-id> --limit 20 --transcript --json"
        ));
        assert!(
            snapshot
                .text
                .contains("instafy conversation list --connected --json")
        );
        assert!(snapshot.text.contains("For connected evidence use"));
        assert!(SPACE_REVIEW_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
        let history = workspace.path().join(CONVERSATION_HISTORY_RELATIVE_PATH);
        fs::write(&history, "custom history").expect("custom history skill");
        fs::write(&skill, "project-specific review guidance").expect("customized review skill");
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(
            fs::read_to_string(&skill).expect("preserved skill"),
            "project-specific review guidance"
        );
        assert_eq!(fs::read_to_string(history).unwrap(), "custom history");
    }

    #[test]
    fn scaffold_adds_automations_and_preserves_customized_reminders() {
        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        let skill = workspace.path().join(AUTOMATIONS_RELATIVE_PATH);
        assert_eq!(fs::read_to_string(&skill).unwrap(), AUTOMATIONS_TEMPLATE);
        let customized = format!("{AUTOMATIONS_TEMPLATE}\nUse my preferred reminder time.\n");
        fs::write(&skill, &customized).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&skill).unwrap(), customized);
    }

    #[test]
    fn scaffold_adds_integration_onboarding_and_preserves_edits() {
        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        let skill = workspace.path().join(INTEGRATION_ONBOARDING_RELATIVE_PATH);
        assert_eq!(
            fs::read_to_string(&skill).unwrap(),
            INTEGRATION_ONBOARDING_TEMPLATE
        );
        assert!(INTEGRATION_ONBOARDING_TEMPLATE.contains("`request_browser`"));
        assert!(INTEGRATION_ONBOARDING_TEMPLATE.contains("offer browser help once per setup"));
        assert!(INTEGRATION_ONBOARDING_TEMPLATE.contains("read-only status check first"));
        // It routes repo imports and auth failures, names the button that goes on after a sign-in
        // as Studio does, and offers no suggestion chips, which no reply carries now.
        assert!(INTEGRATION_ONBOARDING_TEMPLATE.contains("permission denied, 401, 403"));
        assert!(INTEGRATION_ONBOARDING_TEMPLATE.contains("Let Octo continue"));
        assert!(!INTEGRATION_ONBOARDING_TEMPLATE.contains("Let AI continue"));
        assert!(!INTEGRATION_ONBOARDING_TEMPLATE.contains("suggestion chips"));
        let customized =
            format!("{INTEGRATION_ONBOARDING_TEMPLATE}\nAlways use the staging portal.\n");
        fs::write(&skill, &customized).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&skill).unwrap(), customized);
    }

    /// A turn reads the skills it picks, and what they say to read, with no cap: the skill-reading
    /// rules said to stop early, follow at most 2 links and stop reading past ~8k characters, and
    /// map turns that carried them read the map skill's trip reference cut at 1,400 or 4,000
    /// tokens, or never, and built no plan (local tests, Nov 1 and Nov 4). Nor does the
    /// persistent-contexts root say to stop once a turn can act, or name browser sessions no turn
    /// can make.
    #[test]
    fn a_turn_reads_the_skills_it_picks_with_no_cap() {
        for cap in [
            "Stop early",
            "Cap link-following",
            "Avoid deep reads",
            "Context budget awareness",
            "~8k characters",
            "ask the user which path they want",
            "ask one short clarifying question",
        ] {
            assert!(!SKILL_READING_TEMPLATE.contains(cap), "{cap}");
        }
        assert!(SKILL_READING_TEMPLATE.contains("**Conflict handling**"));
        assert!(
            SKILL_READING_TEMPLATE
                .contains("Do not mention internal skill names to the user unless they asked.")
        );
        for gone in [
            "Stop when you can act safely.",
            "isolated session",
            "runtime-backed session",
        ] {
            assert!(!PERSISTENT_CONTEXTS_TEMPLATE.contains(gone), "{gone}");
        }

        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        let path = workspace.path().join(SKILL_READING_RELATIVE_PATH);
        assert_eq!(fs::read_to_string(&path).unwrap(), SKILL_READING_TEMPLATE);
    }

    /// Turns read two or more skills in one command, under an output cap below their size, and
    /// the reads came back cut in their middle: a page went out without the page skill's reply
    /// rules past the cut, who can open it among them (local tests, Nov 23). The skill-reading
    /// rules, in every turn's context, say to read each skill a turn picks on its own and whole.
    /// The cap is the runtime's to raise (`whole_reads`), so the rules no longer ask the turn for
    /// it: turns set caps below a skill's size with that line in their context too.
    #[test]
    fn a_turn_reads_each_skill_it_picks_on_its_own_and_whole() {
        let flat = SKILL_READING_TEMPLATE
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(flat.contains(
            "- **Whole reads**: Read each skill you pick on its own and whole: one SKILL.md per command; a read cut in its middle misses its rules."
        ));
        assert!(!flat.contains("output cap"));
        assert!(SKILL_READING_TEMPLATE.contains("always_include: true"));
        assert!(SKILL_READING_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// A page the person wants to share: its reply says in one line who can open it and how to get
    /// a link anyone can open, not as an assumption. For "a small page I can share", a reply said
    /// "Assumed: you wanted a simple visit-info page, not a public link." and never said either (a
    /// local test, Nov 4); others said "Built and opened…" (nothing was opened), "the provided
    /// read" and "updated for viewers". A vague ask's defaults keep their `Assumed:` line. The
    /// replies to send as-is, which Studio never shows, go, from the research team's final reply
    /// too, which follows the hub's step 4 and offers to add an item the page leaves out.
    #[test]
    fn a_shared_pages_reply_says_who_can_open_it_and_how_to_get_a_link() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let reply = flat(
            INTERACTIVE_ARTIFACTS_TEMPLATE
                .split("## 4. Reply")
                .nth(1)
                .expect("reply section"),
        );
        assert!(reply.contains("A page they want to share says in one line who can open it (people in this space) and how to get a link anyone can open (ask for a public link), not as an assumption."));
        assert!(reply.contains(
            "An `Assumed:` line only for a default you chose that the person didn't give"
        ));
        assert!(reply.contains("never point them to it or say it opened"));
        assert!(reply.contains("\"the provided read\" or \"updated for viewers\""));
        let page = flat(INTERACTIVE_ARTIFACTS_TEMPLATE);
        for gone in ["suggested replies", "reload open viewers"] {
            assert!(!page.contains(gone), "{gone}");
        }

        let team = flat(RESEARCH_TEAM_TEMPLATE);
        assert!(team.contains("Reply per the hub's step 4. An item the page leaves out is said plainly, never a shorter list presented as the answer, and offer to add it."));
        assert!(!team.contains("suggested replies"));
    }

    /// Until Oct 19 the bundled browser guidance asked before opening a
    /// browser, and these three skills were only written when absent, so an
    /// existing workspace kept that guidance for good. None of them asks first
    /// now, and an edited one is kept.
    #[test]
    fn the_bundled_browser_guidance_never_asks_first_and_edits_are_kept() {
        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        for (relative, current, ask_first) in [
            (
                BROWSER_AUTOMATION_RELATIVE_PATH,
                BROWSER_AUTOMATION_TEMPLATE,
                "use disposable, non-sensitive accounts only",
            ),
            (
                FRONTEND_PREVIEWS_RELATIVE_PATH,
                FRONTEND_PREVIEWS_TEMPLATE,
                "Never auto-open a live browser session",
            ),
            (
                SKILL_IMPORT_COMPAT_RELATIVE_PATH,
                SKILL_IMPORT_COMPAT_TEMPLATE,
                "use Playwright CLI (Node + Playwright)",
            ),
        ] {
            let skill = workspace.path().join(relative);
            assert_eq!(fs::read_to_string(&skill).unwrap(), current, "{relative}");
            assert!(!current.contains(ask_first), "{relative}");
            let customized = format!("{current}\nAlways use the staging portal.\n");
            fs::write(&skill, &customized).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert_eq!(
                fs::read_to_string(&skill).unwrap(),
                customized,
                "{relative}"
            );
        }
    }

    /// The bundled frontend-previews skill shows a running site with
    /// `instafy preview open` and keeps the local URL and consent-gated tunnel
    /// as the fallback when previews are not available. It allows the preview
    /// host on a dev server that checks `Host` before anyone opens the card,
    /// starts a site with `--start` so it outlives the turn without its
    /// credentials, and says Instafy's browser cannot open the space's own
    /// addresses. What a site asks Studio for (the person's location, Present
    /// and Follow) and the tunnel details live in `references/`, which the
    /// scaffold writes too; an edited copy is kept.
    #[test]
    fn scaffold_writes_frontend_previews_with_studio_preview_cards() {
        for needle in [
            "instafy preview open --title \"<short name>\" --serve-cmd \"<command>\" --start --json",
            "Write `{port}` where the command takes its port",
            "Never choose a port yourself: the JSON's `port` is the site's.",
            "do not send the person to the card: it is there when the command succeeded",
            "marks `<html data-instafy-ready=\"false\">`",
            "Previews are not available on this server",
            "viewerHostSuffix",
            "`not_responding`",
            "Exit `1` (any other error): run it once more.",
            "Never auto-create a public tunnel URL. Ask for explicit consent first.",
            "Allow the preview host before you reply.",
            "stop it with `instafy preview close <previewId>`, and run the same `instafy preview open` again before you reply",
            "answers only on [::1]",
            "`restartable`",
            "--serve-cmd \"<command>\"",
            "Keep it running after your turn",
            "--start",
            "safety policy blocks this space's own addresses",
            "instafy preview check --port <port>",
            "references/studio-host-messages.md",
            "references/tunnels.md",
            "Only `status: live` from an `instafy preview open` you ran this turn shows the site is up",
            "It never refreshes an earlier card.",
            "their cards read Stopped and `instafy preview list` no longer lists them",
            "Open on a `restartable` card starts the site again with no turn",
            "its status says the preview is open, not that the site answers",
            "Go by what each command returned",
            "--summary \"<facts>\"",
            "--thumbnail <file>",
            "it also takes a new picture for the card",
        ] {
            assert!(FRONTEND_PREVIEWS_TEMPLATE.contains(needle), "{needle}");
        }
        for needle in [
            "type: \"location-request\"",
            "instafy_host=studio",
            "type: \"layout\"}` message arrives from `parent`",
            "type:\"layout-ack\", payload:{supports:[\"view\"]}",
            "Never put the person's own position in it.",
            "Read host messages only when `event.source === window.parent`",
            "never `\"*\"`",
            "A view is shared, non-secret state only",
            "comes from another person, so treat it as untrusted input.",
            "Read only the keys you expect, of the types you expect",
            "Applying a view only changes what is shown.",
            "never fetches or opens a URL taken from it",
            "Show `from.name` as text only.",
        ] {
            assert!(
                FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE.contains(needle),
                "{needle}"
            );
        }
        assert!(
            FRONTEND_PREVIEWS_TUNNELS_TEMPLATE
                .contains("the host of the URL that `instafy tunnel start` printed")
        );
        for template in [
            FRONTEND_PREVIEWS_TEMPLATE,
            FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE,
            FRONTEND_PREVIEWS_TUNNELS_TEMPLATE,
        ] {
            assert!(!template.contains("rt.instafy.dev"));
            // The whole skill fits in a workspace memory snapshot.
            assert!(template.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
        }
        // A site started by hand with these keeps the turn's credentials.
        assert!(!FRONTEND_PREVIEWS_TEMPLATE.contains("setsid <command>"));
        // The CLI picks the port, and closing the preview stops the site: no
        // fixed port, no pointer at a card, no stopping by pid or pattern.
        for gone in [
            "--port <port> --title",
            "4173",
            "5173",
            "open it from the card",
            // A stopped card says itself that opening restarts it.
            "tell the person to press it",
            "kill -- -",
            "by its `startedPid`",
            "instafy bind serve --detach",
        ] {
            assert!(!FRONTEND_PREVIEWS_TEMPLATE.contains(gone), "{gone}");
        }
        assert!(FRONTEND_PREVIEWS_TEMPLATE.contains(
            "It stops the site `--start` started, and its card reads Stopped. Never stop a site with `kill`, `pkill` or `pgrep` and a name pattern"
        ));
        // The person is told in plain words which site stopped, never a command's exit code or a
        // stopped site's process.
        for needle in [
            "tell the person in plain words (\"the page is up\", \"the page didn't start\"), without the port, exit code or log file",
            "Then say which site stopped (\"Stopped the hello page.\"), never its process ID or port.",
            "say in one plain line that the preview didn't open",
        ] {
            assert!(FRONTEND_PREVIEWS_TEMPLATE.contains(needle), "{needle}");
        }
        assert!(!FRONTEND_PREVIEWS_TEMPLATE.contains("give the error in one line"));
        // Octo reports what a command returned: a rerun posts this turn's
        // card, it never refreshes an earlier one, and `instafy preview list`
        // does not say whether a site answers.
        assert!(!FRONTEND_PREVIEWS_TEMPLATE.contains("refreshes the card"));
        assert!(!FRONTEND_PREVIEWS_TEMPLATE.contains("reuses the preview and its card"));

        let workspace = tempdir().expect("workspace tempdir");
        ensure_project_memory_scaffold(workspace.path());
        let skill = workspace.path().join(FRONTEND_PREVIEWS_RELATIVE_PATH);
        for (relative, template) in [
            (
                FRONTEND_PREVIEWS_HOST_MESSAGES_RELATIVE_PATH,
                FRONTEND_PREVIEWS_HOST_MESSAGES_TEMPLATE,
            ),
            (
                FRONTEND_PREVIEWS_TUNNELS_RELATIVE_PATH,
                FRONTEND_PREVIEWS_TUNNELS_TEMPLATE,
            ),
        ] {
            let reference = workspace.path().join(relative);
            assert_eq!(fs::read_to_string(&reference).unwrap(), template);
            // Written again when absent; an edited one is kept.
            fs::remove_file(&reference).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert_eq!(fs::read_to_string(&reference).unwrap(), template);
            let edited = format!("{template}\nOur tunnels use port 3000.\n");
            fs::write(&reference, &edited).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert_eq!(fs::read_to_string(&reference).unwrap(), edited);
        }
        assert_eq!(
            fs::read_to_string(&skill).unwrap(),
            FRONTEND_PREVIEWS_TEMPLATE
        );
        let customized = format!("{FRONTEND_PREVIEWS_TEMPLATE}\nAlways tunnel port 3000.\n");
        fs::write(&skill, &customized).unwrap();
        ensure_project_memory_scaffold(workspace.path());
        assert_eq!(fs::read_to_string(&skill).unwrap(), customized);
    }

    /// A page check that loaded nothing (exit 4, no browser here, or 70, the check itself failed)
    /// stays in the reply as what it means for the page. The skill said "nothing was checked; say
    /// so", while `AGENTS.md` says a reply never describes the turn's own checks: the reply says
    /// nobody has looked at the page yet.
    #[test]
    fn frontend_previews_says_a_check_that_loaded_nothing_in_the_pages_words() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let skill = flat(FRONTEND_PREVIEWS_TEMPLATE);
        assert!(
            skill.contains(
                "Exit 4 (no browser here) or 70 (the check itself failed) means nothing was checked, so the reply says nobody has looked at the page yet."
            ),
            "{skill}"
        );
        assert!(!skill.contains("say so"), "{skill}");
        assert!(FRONTEND_PREVIEWS_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// With no `--summary`, a card's line under its title is the page's own
    /// `<meta name="description">`. A turn wrote that description in the same edit as the page,
    /// from what the person asked for: the card said the page had the hours and a verified
    /// route, while its page said the hours were not checked and no route was confirmed. The
    /// description is written after the page, from what the page shows. Each new picture of the
    /// card takes its line from the page's description again, so a later change that alters what
    /// the page shows writes it again.
    #[test]
    fn frontend_previews_has_a_cards_line_say_only_what_its_page_shows() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let skill = flat(FRONTEND_PREVIEWS_TEMPLATE);
        assert!(
            skill.contains(
                "Without it the card shows the page's own `<meta name=\"description\">`: write it after the page, from what the page shows, and again when a change alters what it shows (\"Not checked\" stays not checked)."
            ),
            "{skill}"
        );
        assert!(FRONTEND_PREVIEWS_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);
    }

    /// The Personal Browser's tab tools are named where a Personal Browser turn reads them, its
    /// run text (`codex::tests::the_run_text_says_what_the_skills_notes_on_the_local_browsers_say`):
    /// the bundled browser skill keeps the tab every browser turn may open for a second page, and
    /// no longer says that the broker controls one visible page.
    #[test]
    fn browser_automation_names_the_personal_browser_tab_tools() {
        assert!(BROWSER_AUTOMATION_TEMPLATE.contains("open your own tab (`open_tab`, 3 at most)"));
        for moved in ["`select_tab`", "`close_tab`"] {
            assert!(!BROWSER_AUTOMATION_TEMPLATE.contains(moved), "{moved}");
        }
        assert!(!BROWSER_AUTOMATION_TEMPLATE.contains("The broker controls one visible page."));
    }

    /// The bundled browser skill says, near its top, that Instafy's browser
    /// cannot open the space's own addresses and that such a site is shown
    /// with a preview card.
    #[test]
    fn browser_automation_says_what_instafys_browser_can_reach() {
        let section = "## What Instafy's browser can reach";
        let at = BROWSER_AUTOMATION_TEMPLATE
            .find(section)
            .expect("reach section");
        assert!(at < 12_000, "within the first 12 KB a snapshot loads");
        for needle in [
            "safety policy blocks this space's own addresses",
            "instafy preview open",
            "do not retry, re-approve or request the browser again",
        ] {
            assert!(BROWSER_AUTOMATION_TEMPLATE.contains(needle), "{needle}");
        }
        assert!(
            BROWSER_AUTOMATION_TEMPLATE
                .contains("Not for sites running in this space (shown with a Studio preview).")
        );
    }

    /// The scaffold writes no skill through a link: not to the target of a skill's link to
    /// nothing, which the old "write when absent" check followed, and not into a folder outside the
    /// space that a skill's folder links to. An earlier copy a link reaches is left as it is too
    /// (`an_earlier_copy_behind_a_link_is_never_replaced`).
    #[cfg(unix)]
    #[test]
    fn scaffold_writes_no_skill_through_a_link() {
        use std::os::unix::fs::symlink;
        for relative in [
            INTEGRATION_ONBOARDING_RELATIVE_PATH,
            AUTOMATIONS_RELATIVE_PATH,
            SPACE_REVIEW_RELATIVE_PATH,
        ] {
            let workspace = tempdir().expect("workspace");
            let outside = tempdir().expect("outside workspace");
            ensure_project_memory_scaffold(workspace.path());
            let skill = workspace.path().join(relative);
            fs::remove_file(&skill).unwrap();
            let dangling = outside.path().join("created-outside.md");
            symlink(&dangling, &skill).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert!(!dangling.exists(), "{relative}");
            fs::remove_file(&skill).unwrap();
            fs::remove_dir(skill.parent().unwrap()).unwrap();
            symlink(outside.path(), skill.parent().unwrap()).unwrap();
            ensure_project_memory_scaffold(workspace.path());
            assert_eq!(
                fs::read_dir(outside.path()).unwrap().count(),
                0,
                "{relative}"
            );
        }
    }

    #[test]
    fn conversational_reminder_preferences_load_the_automation_workflow() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "I don't want to get reminded any more of this",
            "Remind me tonight",
            "Let's do that in the weekend",
            "Check in less often, only on Fridays",
            "Remind me tonight at 22:30 UTC",
            "This weekend, after the workshop we discussed",
            "Keep an eye on the queue and tell me when I need to decide.",
            "Have @helper watch for changes to the plan.",
            "I keep checking the board to see if a place opens up.",
            "Notify me when the status changes.",
            "Let me know if the deadline ever changes.",
            "The reservation is blocked on the final inspection.",
            "We are waiting for confirmation before we can ship.",
            "We are waiting on a decision about the lease.",
            "Every weekday let me know when a new class opens.",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("reminder memory snapshot");
            assert!(
                snapshot.text.contains(AUTOMATIONS_TEMPLATE.trim()),
                "{request}"
            );
        }
    }

    /// "flip a coin every minute and tell me heads or tails" heard nothing of the limit (a live
    /// test, Dec 10): Octo opened the skill, which named none, and said only that it could not
    /// keep sending results. The skills index of every turn names it now, whatever the pace. A day
    /// later Octo answered the same words from that line alone, without opening the skill, so the
    /// line also says to ask with buttons, and which answers to offer. It says "if you can", because
    /// a turn that answers in plain text and a runtime from before buttons read the same line.
    #[test]
    fn every_turn_is_told_how_often_a_schedule_can_repeat() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "flip a coin every minute and tell me heads or tails",
            "check the shop's price every 20 minutes",
            "ok, then do it every hour",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("repeat memory snapshot");
            for line in [
                "create or update Instafy schedules, once an hour at most",
                "For anything more often, ask, with buttons if you can, best first: “Every hour”, “Just once, now”, “Don't set it up”.",
            ] {
                assert!(snapshot.text.contains(line), "{request}: {line}");
            }
            assert_eq!(
                snapshot.text.contains(AUTOMATIONS_TEMPLATE.trim()),
                request.contains("every hour"),
                "{request}"
            );
        }
    }

    /// The words of that line also pick the skills a request brings. "(recommended)" in it, as the
    /// skill itself says it, brought this skill to a question about restaurants.
    #[test]
    fn its_words_about_buttons_bring_the_automation_skill_to_no_other_request() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "which restaurant is recommended near the station?",
            "mark the recommended option on the pricing page",
            "add three buttons to my page",
            "why does the buy button not work?",
            "Please fix this as soon as possible.",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("memory snapshot");
            assert!(
                !snapshot.text.contains(AUTOMATIONS_TEMPLATE.trim()),
                "{request}"
            );
        }
    }

    /// A page or a program that repeats something by itself is no schedule of Octo's. With
    /// "every minute" and "every 5 minutes" among the automation skill's keywords, such a request
    /// lost the skill it is about: skills that tie are taken in the order of their names.
    #[test]
    fn a_page_that_refreshes_every_few_minutes_still_gets_the_page_skill() {
        const PAGES_HEADING: &str = "\n# Interactive artifacts\n";
        assert!(INTERACTIVE_ARTIFACTS_TEMPLATE.contains(PAGES_HEADING));
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "make a status dashboard page that refreshes every minute",
            "make a status dashboard page that refreshes every 5 minutes",
            "compare two bus lines, one every 10 minutes and one every 30 minutes",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("paced memory snapshot");
            assert!(snapshot.text.contains(PAGES_HEADING), "{request}");
        }
    }

    /// What the live test of Dec 10 missed: the fastest repeat and what to offer instead, a real
    /// source for anything random (three scheduled flips in a row were made up), what every hour
    /// does to Instafy AI's daily prompts, and a run by hand that leaves a paused schedule paused.
    #[test]
    fn the_automation_workflow_names_its_limits() {
        let flat = AUTOMATIONS_TEMPLATE
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        for needle in [
            "every hour is the fastest repeat",
            "ask with buttons (one `request_choice` action)",
            "create nothing until the person picks",
            "When this turn offers no `request_choice`, ask the same in words",
            "a run must never make one up",
            "every hour (24 runs a day) can use all of it",
            "never resumes a paused schedule",
            "Never start recurring work on a hint",
            "A decline changes nothing",
            "--agent <handle>",
            "--max-skipped-runs N",
            "--stop-when-resolved",
            "even if they didn't ask for monitoring",
            "Scheduled runs cannot use a device browser sign-in",
            "instafy web read --fresh",
            "For ongoing alerts leave that flag off",
            "Never start or resume a conversation goal to monitor",
            "Unless it is a space review, also say that each result appears in the automation's own chat",
        ] {
            assert!(flat.contains(needle), "{needle}");
        }
        // The answers it offers, in its line of the skills index and where it maps a schedule.
        for answer in ["“Every hour”", "“Just once, now”", "“Don't set it up”"] {
            assert_eq!(flat.matches(answer).count(), 2, "{answer}");
        }
        assert!(!flat.contains("activates the schedule"), "{flat}");
        assert!(AUTOMATIONS_TEMPLATE.len() <= super::super::PROJECT_MEMORY_MAX_FILE_BYTES);

        // The flip it writes into a prompt is one the runtime takes as proof that a command ran
        // (`routing_evidence`), so a run that follows it isn't sent back to do it again. It is
        // written without backticks: in a double-quoted `--prompt`, the shell would flip once as
        // the automation is saved, and every run would report that one result.
        let example = "shuf -n 1 -e Heads Tails";
        assert!(flat.contains(&format!("such as {example}, and report")));
        assert!(!flat.contains(&format!("`{example}`")));
        let ran = super::super::extract_codex_messages(&[serde_json::json!({
            "type": "item.completed",
            "item": {
                "id": "flip",
                "type": "command_execution",
                "command": example,
                "command_argv": ["/bin/bash", "-lc", example],
                "status": "completed",
                "exit_code": 0,
            },
        })]);
        assert!(
            super::super::routing_evidence::routing_evidence_progress(None, &ran)
                .command_observation,
            "{example}"
        );
    }

    #[test]
    fn questions_across_spaces_share_the_review_skill_without_scheduling() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "What changed across my spaces, and what needs my attention next?",
            "What has happened recently across my spaces, what is important to look into next?",
            "What changed across all my spaces?",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("connected chat memory snapshot");
            assert!(
                snapshot.text.contains(SPACE_REVIEW_TEMPLATE.trim()),
                "{request}"
            );
            assert!(
                snapshot
                    .text
                    .contains("instafy conversation list --connected --json"),
                "{request}"
            );
            assert!(
                !snapshot.text.contains(AUTOMATIONS_TEMPLATE.trim()),
                "{request}"
            );
            assert!(
                !snapshot.text.contains(CONVERSATION_HISTORY_TEMPLATE.trim()),
                "{request}"
            );
        }
    }

    #[test]
    fn explicit_space_review_scheduling_loads_the_automation_workflow() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        for request in [
            "Review my connected spaces every morning at 9. Only reach out when there’s an unresolved decision I can make.",
            "Review this space and its connections every morning at 9 Paris time. Only bring up unresolved work that needs me.",
            "Start weekly space reviews on Fridays at 09:00 Europe/Vienna.",
            "Set up check-ins every Friday at 9 and review this space now.",
            "Please check this space every Friday at 09:00 Europe/Vienna and open a private chat when there is something useful to pick up. Check once now too.",
            "Change the space review schedule to Friday, but keep it paused.",
        ] {
            let snapshot = super::super::format_project_memory_snapshot(workspace.path(), request)
                .expect("space review scheduling memory snapshot");
            assert!(
                snapshot.text.contains(AUTOMATIONS_TEMPLATE.trim()),
                "{request}"
            );
        }
    }

    #[test]
    fn plugin_with_an_api_key_loads_complete_authoring_onboarding_and_router_guides() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        let snapshot = super::super::format_project_memory_snapshot(
            workspace.path(),
            "Write a plugin that connects to our Acme account with an API key",
        )
        .expect("plugin memory snapshot");
        for (name, guide) in [
            ("plugin", SKILL_IMPORT_COMPAT_TEMPLATE),
            ("onboarding", INTEGRATION_ONBOARDING_TEMPLATE),
            ("router", SKILL_ROUTER_TEMPLATE),
        ] {
            assert!(snapshot.text.contains(guide.trim()), "incomplete {name}");
        }
    }

    #[test]
    fn starter_question_loads_router_without_preselecting_a_space_review() {
        let workspace = tempdir().expect("workspace");
        ensure_project_memory_scaffold(workspace.path());
        let snapshot = super::super::format_project_memory_snapshot(
            workspace.path(),
            "I'm new here. What should I work on first?",
        )
        .expect("starter question memory snapshot");
        assert!(snapshot.text.contains(SKILL_ROUTER_TEMPLATE.trim()));
        assert!(!snapshot.text.contains(SPACE_REVIEW_TEMPLATE.trim()));

        let review = super::super::format_project_memory_snapshot(
            workspace.path(),
            "$instafy-space-review Review the unfinished work in this space.",
        )
        .expect("explicit review memory snapshot");
        assert!(review.text.contains(SPACE_REVIEW_TEMPLATE.trim()));
    }

    #[test]
    fn git_sync_guidance_keeps_remote_writes_in_the_runtime_owned_sync_path() {
        // This asserted the same rules twice: against the skill that ships to
        // workspaces, and against a near-identical copy under `learnings/_pinned`
        // that nothing loaded. The copy is gone; the shipped artifact is still
        // the thing under test.
        let template = GIT_CANONICAL_TEMPLATE;
        assert!(template.contains("CONTROLLER_ACCESS_TOKEN"));
        assert!(template.contains("git.read"));
        assert!(template.contains("/sync"));
        assert!(template.contains("controlled post-turn workspace checkpoint"));
        assert!(!template.contains("git.write"));
        assert!(!template.contains("credential.helper"));
        assert!(!template.contains("push origin HEAD:main"));
        assert!(!template.contains("RUNTIME_ACCESS_TOKEN"));
        assert!(!template.contains("ORIGIN_ACCESS_TOKEN"));
        assert!(!template.contains("ORIGIN_INTERNAL_TOKEN"));
    }

    #[test]
    fn parse_learn_request_requires_explicit_command() {
        assert_eq!(parse_learn_request(""), None);
        assert_eq!(parse_learn_request("learn"), None);
        assert_eq!(parse_learn_request("please learn this"), None);
        assert_eq!(parse_learn_request("/retro"), None);
        for prompt in ["/learning", "/learn-more", "/learné", "/LEARNER", "/lear🧠"] {
            assert_eq!(parse_learn_request(prompt), None, "{prompt}");
        }
    }

    #[test]
    fn parse_learn_apply_default_lookback() {
        assert_eq!(
            parse_learn_request("/learn"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Apply,
                lookback: DEFAULT_LOOKBACK,
            }))
        );
    }

    #[test]
    fn parse_learn_collect_variants() {
        assert_eq!(
            parse_learn_request("/learn collect"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Collect,
                lookback: DEFAULT_LOOKBACK,
            }))
        );
        assert_eq!(
            parse_learn_request("/learn collect 6"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Collect,
                lookback: 6,
            }))
        );
        assert_eq!(
            parse_learn_request("/learn:collect 10"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Collect,
                lookback: 10,
            }))
        );
    }

    #[test]
    fn parse_learn_apply_with_lookback() {
        assert_eq!(
            parse_learn_request("/learn 42"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Apply,
                lookback: 42,
            }))
        );
        assert_eq!(
            parse_learn_request("/learn apply 7"),
            Some(Ok(LearnRequest {
                mode: LearnMode::Apply,
                lookback: 7,
            }))
        );
    }

    #[test]
    fn parse_learn_case_colons_and_lookback_bounds() {
        for (command, mode, lookback) in [
            (" /LEARN:Collect 0 ", LearnMode::Collect, 1),
            ("/learn collect:", LearnMode::Collect, DEFAULT_LOOKBACK),
            ("/learn : APPLY: 0007", LearnMode::Apply, 7),
            ("/learn: 201", LearnMode::Apply, MAX_LOOKBACK),
            (
                "/learn 9999999999999999999999999",
                LearnMode::Apply,
                MAX_LOOKBACK,
            ),
        ] {
            assert_eq!(
                parse_learn_request(command),
                Some(Ok(LearnRequest { mode, lookback })),
                "{command}"
            );
        }
    }

    #[test]
    fn parse_learn_invalid_arguments_always_request_usage() {
        for command in [
            "/learn off",
            "/LEARN:help",
            "/learn --help",
            "/learn:",
            "/learn::apply",
            "/learn collect:5",
            "/learn apply:: 5",
            "/learn 3 4",
            "/learn +1",
            "/learn collect -3",
            "/learn apply 1.5",
            "/learn apply 2 more",
            "/learn unknown 2",
            "/learn collect apply",
            "/learn 🔑",
        ] {
            assert_eq!(
                parse_learn_request(command),
                Some(Err(LearnUsage)),
                "{command}"
            );
        }
    }

    #[test]
    fn malformed_learn_returns_only_usage_before_workspace_or_model_setup() {
        let job = test_lease_job(Some("feature"), json!({"prompt_text":"/learn off"}));
        let Some(LearnAction::Reply(result)) = prepare(&job, "/learn off").unwrap() else {
            panic!("expected usage");
        };
        assert_eq!(result.provider, "learn-scan");
        assert!(result.summary.contains("/learn collect"));
        assert!(result.summary.contains("/learn [apply]"));
        assert!(result.artifacts.is_empty());
        assert!(result.provider_conversation_state.is_none());
        assert!(result.messages.is_empty() && result.final_messages.is_empty());
    }

    #[test]
    fn learn_apply_needs_access_to_the_whole_space_but_collect_does_not() {
        for payload in [
            json!({"metadata":{"writeScope":"read_only"}}),
            json!({"metadata":{"writeScope":{"mode":"coordination_required"}}}),
            json!({"metadata":{"writeScope":{"mode":"owned","ownedPaths":["src"]}}}),
            json!({"writeIntent":false}),
            json!({"metadata":{"write_intent":"false"}}),
            json!({"metadata":{"workspaceMode":"shared_read"}}),
            json!({"executionMode":"read-only"}),
            json!({"metadata":{"execution_mode":"plan_only"}}),
        ] {
            let job = test_lease_job(Some("feature"), payload);
            let Some(LearnAction::Reply(reply)) = prepare(&job, "/learn apply").unwrap() else {
                panic!("unexpected write access");
            };
            assert!(reply.artifacts.is_empty());
            assert!(reply.summary.contains("can't update space memory"));
            let Some(LearnAction::Reply(scan)) = prepare(&job, "/learn collect").unwrap() else {
                panic!("expected scan");
            };
            assert!(scan.summary.starts_with("Learn scan"));
        }
        let job = test_lease_job(
            Some("feature"),
            json!({"metadata":{"writeScope":{"mode":"unscoped"}}}),
        );
        assert!(matches!(
            prepare(&job, "/learn").unwrap(),
            Some(LearnAction::Apply(25))
        ));
    }

    #[test]
    fn malformed_learn_keeps_command_lane_restrictions() {
        let command = json!({"prompt_text":"/learn help"});
        let mut browser = test_lease_job(Some("browser"), command.clone());
        browser.payload["metadata"] = json!({"browserTransport":"desktop-personal"});
        let mut granted = test_lease_job(Some("feature"), command.clone());
        granted.grants = vec![crate::provider_mcp::tests::leased_grant()];
        let terminal = test_lease_job(Some("terminal_command"), command.clone());
        let with_command = test_lease_job(
            Some("feature"),
            json!({"metadata":{"terminalCommand":{"command":"pwd"}}}),
        );
        let mut pending = test_lease_job(Some("feature"), command);
        let source = Uuid::new_v4();
        pending.payload["metadata"] = json!({"workerInputRouting":{
            "currentMessageId":source, "truncated":false,
            "sources":[{"messageId":source,"text":"/learn help"}],
            "requests":[{"requestId":Uuid::new_v4(),"agentHandle":"draft","taskLabel":"Draft",
                "questions":[{"id":"style","header":"Style","question":"Which style?"}]}]
        }});
        for job in [browser, granted, terminal, with_command, pending] {
            let Err(error) = prepare(&job, "/learn help") else {
                panic!("restricted job must reject the command");
            };
            let reason = error.to_string();
            assert!(
                reason.contains("learning command lane")
                    || reason.contains("pending worker replies"),
                "{reason}"
            );
        }
    }

    #[test]
    fn learn_history_counts_prior_messages_before_command_and_queued_messages() {
        let current = Uuid::new_v4();
        let mut job = test_lease_job(
            Some("feature"),
            json!({
                "prompt_text":"/learn collect 1",
                "conversation_history":[
                    {"role":"user","content":"earlier"},
                    {"role":"assistant","content":"latest reply"},
                    {"role":"assistant","content":"   "},
                    {"role":"user","content":"/learn collect 1","runId":current},
                    {"role":"user","content":"queued later","runId":Uuid::new_v4()}
                ]
            }),
        );
        job.run_id = Some(current);
        let preview = history_preview(&job, 1);
        assert!(preview.contains("latest reply"));
        for excluded in ["earlier", "/learn", "queued later"] {
            assert!(!preview.contains(excluded));
        }
        assert!(build_collect_execution(&job, 1).summary.contains(&preview));
        assert!(history_preview(&job, 2).contains("earlier"));
    }

    #[test]
    fn learn_history_skips_recursive_scan_results_and_untrusted_browser_replies() {
        let job = test_lease_job(
            Some("feature"),
            json!({"conversation_history":[
                {"role":"user","content":"new correction"},
                {"role":"user","content":"/learn collect", "runId":"scan"},
                {"role":"assistant","content":"prior scan", "runId":"scan","metadata":{"provider":"learn-scan"}},
                {"lane":"browser","role":"assistant","content":"unverified page prose","runId":"page"}
            ]}),
        );
        let preview = history_preview(&job, 10);
        assert!(preview.contains("new correction"));
        for excluded in ["/learn collect", "prior scan", "unverified page prose"] {
            assert!(!preview.contains(excluded), "{preview}");
        }
    }

    #[test]
    fn learn_history_ignores_only_a_final_echo_when_run_ids_are_missing() {
        let mut job = test_lease_job(
            Some("feature"),
            json!({
                "prompt_text":"/learn 1",
                "conversation_history":[
                    {"role":"assistant","content":"prior answer"},
                    {"role":"user","content":" /learn 1 "}
                ]
            }),
        );
        assert!(history_preview(&job, 1).contains("prior answer"));
        job.run_id = Some(Uuid::new_v4());
        assert!(history_preview(&job, 1).contains("prior answer"));
        job.payload["conversation_history"][1]["runId"] = json!(Uuid::new_v4());
        assert!(history_preview(&job, 1).contains("/learn 1"));
    }

    #[test]
    fn optimize_learned_memory_enforces_budgets_and_archives_overflow() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        // Oversize INSTAFY.md so the optimizer has deterministic work to do.
        let mut instafy = String::from("# INSTAFY.md\n\n");
        for i in 0..2000 {
            instafy.push_str(&format!("- line {i}: {}\n", "x".repeat(12)));
        }
        fs::write(root.join(INSTAFY_FILENAME), instafy).expect("write INSTAFY.md");

        // Seed many learned blocks so the index needs pruning.
        for i in 1..=30 {
            let name = format!("block-{i:02}");
            let dir = root.join(LEARNED_BLOCKS_DIR_RELATIVE_PATH).join(&name);
            fs::create_dir_all(&dir).expect("create block dir");
            let content = format!(
                "---\n\
description: Deterministic block {i}\n\
---\n\
\n\
# {name}\n\
\n\
Apply when: test harness wants deterministic blocks.\n"
            );
            fs::write(dir.join("SKILL.md"), content).expect("write block SKILL.md");
        }

        // Overwrite the learned index with garbage to guarantee the optimizer rewrites it.
        let index_path = root.join(LEARNED_INDEX_RELATIVE_PATH);
        fs::create_dir_all(index_path.parent().expect("index parent")).expect("create index dir");
        fs::write(&index_path, "X".repeat(20_000)).expect("write learned index garbage");

        let result =
            optimize_learned_memory(root, None).expect("optimizer should change something");
        assert!(
            result.instafy_bytes_before > MAX_INSTAFY_MD_BYTES,
            "expected INSTAFY.md to start oversize"
        );
        assert!(
            result.learned_index_bytes_after <= MAX_LEARNED_INDEX_BYTES,
            "expected learned index to be capped"
        );

        let instafy_after =
            fs::read_to_string(root.join(INSTAFY_FILENAME)).expect("read INSTAFY.md");
        assert!(
            instafy_after.contains("Truncated by `/learn` optimizer"),
            "expected truncation marker"
        );

        let overflow_path = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("instafy-memory-overflow")
            .join("DETAILS.md");
        let overflow = fs::read_to_string(&overflow_path).expect("read overflow details");
        assert!(
            overflow.contains("Overflow content"),
            "expected overflow details to include the moved content section"
        );

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        let bullet_count = index_after
            .lines()
            .filter(|line| line.trim_start().starts_with("- [`"))
            .count();
        assert!(
            bullet_count <= MAX_LEARNED_INDEX_BLOCKS,
            "expected index bullet count to be capped"
        );

        let archive_path = root
            .join(SKILLS_ROOT_RELATIVE_PATH)
            .join("instafy-learned")
            .join("ARCHIVE.md");
        let archive = fs::read_to_string(&archive_path).expect("read archive");
        let archive_count = archive
            .lines()
            .filter(|line| line.trim_start().starts_with("- `block-"))
            .count();
        assert!(
            archive_count >= 30usize.saturating_sub(bullet_count),
            "expected archive to contain the non-indexed blocks"
        );
    }

    #[test]
    fn optimize_learned_memory_small_bloated_corpus_shrinks_active_surface() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        let mut instafy = String::from("# INSTAFY.md\n\n");
        for i in 0..500 {
            instafy.push_str(&format!(
                "- repeated-note-{i}: this line is synthetic benchmark filler that should not remain in the compact memory file.\n"
            ));
        }
        fs::write(root.join(INSTAFY_FILENAME), instafy).expect("write INSTAFY.md");

        for i in 1..=4 {
            let name = format!("bloated-block-{i:02}");
            let dir = root.join(LEARNED_BLOCKS_DIR_RELATIVE_PATH).join(&name);
            fs::create_dir_all(&dir).expect("create block dir");
            let content = format!(
                "---\n\
name: {name}\n\
description: Oversized benchmark block {i}.\n\
---\n\
\n\
# {name}\n\
\n\
Apply when: any vaguely similar task.\n\
\n\
Procedure:\n\
1. Consider many options.\n\
2. Consider more options.\n\
\n\
Stop/verify conditions:\n\
- Stop eventually.\n"
            );
            fs::write(dir.join("SKILL.md"), content).expect("write block SKILL.md");
        }

        let mut bloated_index = LEARNED_INDEX_TEMPLATE.replace(
            "<!-- /learn will keep this section short and updated. -->",
            "<!-- /learn will keep this section short and updated. -->\n\n\
- [`bloated-block-01`](blocks/bloated-block-01/SKILL.md): verbose low-signal benchmark routing hint repeated many times repeated many times repeated many times.\n\
- [`bloated-block-02`](blocks/bloated-block-02/SKILL.md): verbose low-signal benchmark routing hint repeated many times repeated many times repeated many times.\n\
- [`bloated-block-03`](blocks/bloated-block-03/SKILL.md): verbose low-signal benchmark routing hint repeated many times repeated many times repeated many times.\n\
- [`bloated-block-04`](blocks/bloated-block-04/SKILL.md): verbose low-signal benchmark routing hint repeated many times repeated many times repeated many times.\n",
        );
        bloated_index.push_str(&"X".repeat(8_000));
        fs::create_dir_all(root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned"))
            .expect("create learned dir");
        fs::write(root.join(LEARNED_INDEX_RELATIVE_PATH), &bloated_index)
            .expect("write learned index");

        let result =
            optimize_learned_memory(root, None).expect("optimizer should change something");
        assert!(result.instafy_bytes_after < result.instafy_bytes_before);
        assert!(result.learned_index_bytes_after < result.learned_index_bytes_before);

        let instafy_after =
            fs::read_to_string(root.join(INSTAFY_FILENAME)).expect("read INSTAFY.md");
        assert!(instafy_after.contains("Truncated by `/learn` optimizer"));

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        let bullet_count = index_after
            .lines()
            .filter(|line| line.trim_start().starts_with("- [`"))
            .count();
        assert!(
            bullet_count <= 4,
            "expected active index surface to stay small"
        );
        assert!(
            index_after.len() < bloated_index.len(),
            "expected learned index to shrink"
        );
    }

    #[test]
    fn optimize_learned_memory_small_corpus_does_not_require_archive() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n")
            .expect("write INSTAFY.md");
        fs::create_dir_all(root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned"))
            .expect("create learned dir");
        fs::write(
            root.join(LEARNED_INDEX_RELATIVE_PATH),
            {
                let mut text = LEARNED_INDEX_TEMPLATE.replace(
                "<!-- /learn will keep this section short and updated. -->",
                "<!-- /learn will keep this section short and updated. -->\n\n\
- [`bloated-block-01`](blocks/bloated-block-01/SKILL.md): noisy benchmark hint one one one one one.\n\
- [`bloated-block-02`](blocks/bloated-block-02/SKILL.md): noisy benchmark hint two two two two two.\n\
- [`bloated-block-03`](blocks/bloated-block-03/SKILL.md): noisy benchmark hint three three three three three.\n\
- [`bloated-block-04`](blocks/bloated-block-04/SKILL.md): noisy benchmark hint four four four four four.\n",
                );
                text.push_str(&"Y".repeat(10_000));
                text
            },
        )
        .expect("write learned index");

        for i in 1..=4 {
            let name = format!("bloated-block-{i:02}");
            let dir = root.join(LEARNED_BLOCKS_DIR_RELATIVE_PATH).join(&name);
            fs::create_dir_all(&dir).expect("create block dir");
            fs::write(
                dir.join("SKILL.md"),
                format!(
                    "---\nname: {name}\ndescription: Compact block {i}.\n---\n\n# {name}\n\nApply when: test.\n\n## Verify\n- done\n"
                ),
            )
            .expect("write block skill");
        }

        let result = optimize_learned_memory(root, None).expect("optimizer should rewrite index");
        assert!(result.learned_index_bytes_after <= result.learned_index_bytes_before);

        let archive_path = root
            .join(SKILLS_ROOT_RELATIVE_PATH)
            .join("instafy-learned")
            .join("ARCHIVE.md");
        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        let bullet_count = index_after
            .lines()
            .filter(|line| line.trim_start().starts_with("- [`"))
            .count();

        assert!(bullet_count <= 4);
        assert!(
            !archive_path.exists(),
            "small corpora that fit within the active block cap should not require an archive"
        );
        assert!(
            index_after.len() <= MAX_LEARNED_INDEX_BYTES,
            "expected optimizer to rewrite the bloated small index into the capped canonical form"
        );
    }

    #[test]
    fn optimize_learned_index_preserves_procedure_rank_across_fences_and_headings() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();
        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n")
            .expect("write project memory");
        let blocks_dir = root.join(LEARNED_BLOCKS_DIR_RELATIVE_PATH);
        let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let write_block = |name: &str, text: &str| {
            let dir = blocks_dir.join(name);
            fs::create_dir_all(&dir).expect("create block directory");
            let path = dir.join("SKILL.md");
            fs::write(&path, text).expect("write block");
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .expect("open block")
                .set_times(fs::FileTimes::new().set_modified(modified))
                .expect("keep recency equal across blocks and variants");
        };

        // Fill the index so even a below-threshold formatting penalty would displace
        // the procedure. Equal usage and recency leave its name as the tie-breaker.
        for i in 0..MAX_LEARNED_INDEX_BLOCKS {
            let name = format!("neighbor-{i}");
            write_block(
                &name,
                &format!(
                    "---\nname: {name}\ndescription: Neighboring project check {i}.\n---\n\n## Verify\nThe project check succeeds.\n"
                ),
            );
        }

        let command = "node tools/replay-ledger.mjs --database scratch-only";
        let verification = "The replay must produce two independent ledger entries.";
        let mut expected_index = None;
        for (heading, commands) in [
            ("## Verify", format!("`{command}`")),
            ("## Verify", format!("```sh\n{command}\n```")),
            ("## Verified check", format!("`{command}`")),
            ("## Verified check", format!("```sh\n{command}\n```")),
            ("### verification", format!("~~~sh\n{command}\n~~~")),
            ("", format!("    {command}")),
        ] {
            let text = format!(
                "---\nname: a-local-replay\ndescription: Check a local ledger import.\n---\n\n## Apply when\nValidating a local ledger import.\n\n## Procedure\n{commands}\n\n{heading}\n{verification}\n\n## Safety and stop condition\nUse only a disposable scratch database. Stop if it is not isolated.\n"
            );
            write_block("a-local-replay", &text);
            optimize_learned_memory(root, None);

            let index = fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH))
                .expect("read active index");
            assert!(
                index.contains("blocks/a-local-replay/SKILL.md"),
                "procedure should remain indexed with {heading:?} and {commands:?}"
            );
            if let Some(expected) = &expected_index {
                assert_eq!(&index, expected, "formatting must not change index ranking");
            } else {
                expected_index = Some(index);
            }
            assert_eq!(
                fs::read_to_string(blocks_dir.join("a-local-replay/SKILL.md"))
                    .expect("read original procedure"),
                text,
                "optimizing the index must preserve the procedure"
            );
        }
    }

    #[test]
    fn optimize_learned_index_demotes_replay_style_block_from_active_index() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n").expect("write instafy");
        let learned_dir = root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned");
        fs::create_dir_all(&learned_dir).expect("create learned dir");
        fs::write(
            root.join(LEARNED_INDEX_RELATIVE_PATH),
            LEARNED_INDEX_TEMPLATE,
        )
        .expect("write learned index");

        let good_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("good-heuristic");
        fs::create_dir_all(&good_dir).expect("create good block");
        fs::write(
            good_dir.join("SKILL.md"),
            "---\nname: good-heuristic\ndescription: Compact benchmark heuristic.\n---\n\n# good-heuristic\n\n## Apply when\n- searching the local fixture site\n\n## Landmarks\n- input name=q\n- button text=Go\n\n## Verify\n- article token read from page text\n",
        )
        .expect("write good block");

        let bad_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("bad-replay");
        fs::create_dir_all(&bad_dir).expect("create bad block");
        fs::write(
            bad_dir.join("SKILL.md"),
            "---\nname: bad-replay\ndescription: Replay style benchmark block.\n---\n\n# bad-replay\n\n## Apply when\n- this exact benchmark appears again\n\n## Look first\n```sh\nbash -lc 'node tools/replay-recording.mjs'\n```\n\n## Verify\n- use the copied script output as the answer\n",
        )
        .expect("write bad block");

        let result = optimize_learned_memory(root, None).expect("optimizer should rewrite index");
        assert_eq!(result.blocks_total, 2);

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        assert!(index_after.contains("good-heuristic"));
        assert!(!index_after.contains("bad-replay"));

        let archive = fs::read_to_string(learned_dir.join("ARCHIVE.md")).expect("read archive");
        assert!(archive.contains("bad-replay"));
    }

    #[test]
    fn optimize_learned_index_demotes_generic_low_signal_block() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n").expect("write instafy");
        let learned_dir = root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned");
        fs::create_dir_all(&learned_dir).expect("create learned dir");
        fs::write(
            root.join(LEARNED_INDEX_RELATIVE_PATH),
            LEARNED_INDEX_TEMPLATE,
        )
        .expect("write learned index");

        let good_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("exact-literal-answer");
        fs::create_dir_all(&good_dir).expect("create good block");
        fs::write(
            good_dir.join("SKILL.md"),
            "---\nname: exact-literal-answer\ndescription: Literal answer heuristic.\n---\n\n# exact-literal-answer\n\n## Apply when\n- the harness asks for an exact literal answer\n\n## Look first\n- final visible assistant instruction\n\n## Verify\n- assistant reply matches the literal string exactly\n",
        )
        .expect("write good block");

        let bad_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("generic-browser-bloat");
        fs::create_dir_all(&bad_dir).expect("create bad block");
        fs::write(
            bad_dir.join("SKILL.md"),
            "---\nname: generic-browser-bloat\ndescription: Vague benchmark block.\n---\n\n# generic-browser-bloat\n\nApply when: any memory question or any vaguely similar activity.\n\nProcedure:\n1. Consider many possible options.\n2. Continue considering options before acting.\n\nStop/verify conditions:\n- Stop eventually.\n- Verify vaguely.\n",
        )
        .expect("write bad block");

        let result = optimize_learned_memory(root, None).expect("optimizer should rewrite index");
        assert_eq!(result.blocks_total, 2);

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        assert!(index_after.contains("exact-literal-answer"));
        assert!(!index_after.contains("generic-browser-bloat"));

        let archive = fs::read_to_string(learned_dir.join("ARCHIVE.md")).expect("read archive");
        assert!(archive.contains("generic-browser-bloat"));
    }

    #[test]
    fn optimize_learned_index_demotes_block_with_example_output_and_execution_replay() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n").expect("write instafy");
        let learned_dir = root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned");
        fs::create_dir_all(&learned_dir).expect("create learned dir");
        fs::write(
            root.join(LEARNED_INDEX_RELATIVE_PATH),
            LEARNED_INDEX_TEMPLATE,
        )
        .expect("write learned index");

        let good_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("fixture-news-search");
        fs::create_dir_all(&good_dir).expect("create good block");
        fs::write(
            good_dir.join("SKILL.md"),
            "---\nname: fixture-news-search\ndescription: Specific route cue for the local search page.\n---\n\n# fixture-news-search\n\n- Apply when: the local fixture asks for the Beta article.\n- Look first: start from `/search`, use the search term as the slug hint, and open the matching Beta result.\n- Verify: finish only when the page URL is `/article/beta` and the article heading is visible.\n",
        )
        .expect("write good block");

        let bad_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("fixture-news-search-article");
        fs::create_dir_all(&bad_dir).expect("create bad block");
        fs::write(
            bad_dir.join("SKILL.md"),
            "---\nname: fixture-news-search-article\ndescription: Replays exact execution and stores an example output.\n---\n\n# Fixture news search article\n\n## Apply when\n- the local fixture asks for the Beta article\n\n## Look first\n- run exactly `bash -lc 'node - <<'\"'\"'NODE'\"'\"''`\n\n## Verify\n- the learned Beta example produced token `BETA-TOKEN-2a4e19`.\n",
        )
        .expect("write bad block");

        let result = optimize_learned_memory(root, None).expect("optimizer should rewrite index");
        assert_eq!(result.blocks_total, 2);

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        assert!(index_after.contains("fixture-news-search"));
        assert!(!index_after.contains("fixture-news-search-article"));

        let archive = fs::read_to_string(learned_dir.join("ARCHIVE.md")).expect("read archive");
        assert!(archive.contains("fixture-news-search-article"));
    }

    #[test]
    fn optimize_learned_index_demotes_block_that_only_stores_example_output_value() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        fs::write(root.join(INSTAFY_FILENAME), "# INSTAFY.md\n\nsmall\n").expect("write instafy");
        let learned_dir = root.join(SKILLS_ROOT_RELATIVE_PATH).join("instafy-learned");
        fs::create_dir_all(&learned_dir).expect("create learned dir");
        fs::write(
            root.join(LEARNED_INDEX_RELATIVE_PATH),
            LEARNED_INDEX_TEMPLATE,
        )
        .expect("write learned index");

        let good_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("article-token-reader");
        fs::create_dir_all(&good_dir).expect("create good block");
        fs::write(
            good_dir.join("SKILL.md"),
            "---\nname: article-token-reader\ndescription: Retrieval cues for an article token.\n---\n\n# article-token-reader\n\n## Apply when\n- the task asks for the article token on the article page\n\n## Look first\n- read the label `ARTICLE_TOKEN`\n\n## Verify\n- finish only when the token label is visible on the article page\n",
        )
        .expect("write good block");

        let bad_dir = root
            .join(LEARNED_BLOCKS_DIR_RELATIVE_PATH)
            .join("article-token-literal");
        fs::create_dir_all(&bad_dir).expect("create bad block");
        fs::write(
            bad_dir.join("SKILL.md"),
            "---\nname: article-token-literal\ndescription: Stores the example token value.\n---\n\n# article-token-literal\n\n## Apply when\n- the task asks for the article token\n\n## Look first\n- open the article page\n\n## Verify\n- the learned example produced token `BETA-TOKEN-2a4e19`\n",
        )
        .expect("write bad block");

        let result = optimize_learned_memory(root, None).expect("optimizer should rewrite index");
        assert_eq!(result.blocks_total, 2);

        let index_after =
            fs::read_to_string(root.join(LEARNED_INDEX_RELATIVE_PATH)).expect("read learned index");
        assert!(index_after.contains("article-token-reader"));
        assert!(!index_after.contains("article-token-literal"));

        let archive = fs::read_to_string(learned_dir.join("ARCHIVE.md")).expect("read archive");
        assert!(archive.contains("article-token-literal"));
    }

    #[test]
    fn extract_used_learned_block_names_finds_paths_in_text() {
        let sample = r#"
bash -lc 'cat .agents/skills/instafy-learned/blocks/block-01/SKILL.md'
bash -lc 'cat blocks/block-02/DETAILS.md'
User: please use block-03
"#;
        let used = extract_used_learned_block_names(sample);
        assert!(used.contains("block-01"));
        assert!(used.contains("block-02"));
        assert!(!used.contains("block-03")); // requires a path reference, not just the name
    }

    #[test]
    fn update_learned_usage_from_conversation_writes_usage_file() {
        let workspace = tempdir().expect("workspace tempdir");
        let root = workspace.path();

        let block_dir = root.join(LEARNED_BLOCKS_DIR_RELATIVE_PATH).join("block-01");
        fs::create_dir_all(&block_dir).expect("create block dir");
        fs::write(block_dir.join("SKILL.md"), "# block-01\n").expect("write SKILL.md");

        let mut changed_paths = Vec::new();
        let (before, after, marked) = update_learned_usage_from_conversation(
            root,
            Some("bash -lc 'cat .agents/skills/instafy-learned/blocks/block-01/SKILL.md'"),
            &mut changed_paths,
        );
        assert_eq!(before, 0);
        assert!(after >= 1);
        assert!(marked >= 1);
        assert!(
            changed_paths
                .iter()
                .any(|p| p == LEARNED_USAGE_RELATIVE_PATH)
        );

        let usage_path = root.join(LEARNED_USAGE_RELATIVE_PATH);
        let usage = load_learned_usage(root, &usage_path).expect("safe usage");
        let entry = usage.blocks.get("block-01").expect("usage entry exists");
        assert!(entry.uses >= 1);
        assert!(entry.last_used_ms.is_some());
    }
}

pub fn extract_model_from_codex_event(event: &JsonValue) -> Option<String> {
    for pointer in [
        "/model",
        "/response/model",
        "/event/response/model",
        "/data/response/model",
        "/metadata/model",
    ] {
        if let Some(model) = event.pointer(pointer).and_then(JsonValue::as_str) {
            let trimmed = model.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }

    find_first_model_string(event, 0)
}

fn find_first_model_string(value: &JsonValue, depth: usize) -> Option<String> {
    if depth > 6 {
        return None;
    }

    match value {
        JsonValue::Object(map) => {
            if let Some(model) = map.get("model").and_then(JsonValue::as_str) {
                let trimmed = model.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
            for child in map.values() {
                if let Some(found) = find_first_model_string(child, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        JsonValue::Array(values) => {
            for child in values {
                if let Some(found) = find_first_model_string(child, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod clear_scaffold_only_folder_tests {
    use super::*;

    fn scaffolded() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        ensure_project_memory_scaffold_in(dir.path(), ScaffoldScope::Local);
        dir
    }

    fn own_entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name != ".instafy" && name != ".DS_Store")
            .collect();
        names.sort();
        names
    }

    /// The trial's folder (Nov 20): what a runtime seeded before the space had a git remote, and
    /// nothing else. It is cleared, so the origin's first checkout can go ahead.
    #[test]
    fn a_folder_with_only_the_bundled_files_is_cleared_for_the_checkout() {
        let dir = scaffolded();
        assert!(own_entries(dir.path()).contains(&AGENTS_DOC_FILENAME.to_string()));
        assert!(clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert!(
            own_entries(dir.path()).is_empty(),
            "{:?}",
            own_entries(dir.path())
        );
    }

    #[test]
    fn a_file_of_the_persons_keeps_the_folder_as_it_is() {
        let dir = scaffolded();
        fs::write(dir.path().join("notes.txt"), "mine\n").expect("write");
        let before = own_entries(dir.path());
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert_eq!(own_entries(dir.path()), before);
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.txt")).expect("read"),
            "mine\n"
        );
    }

    #[test]
    fn an_edited_bundled_file_keeps_the_folder_as_it_is() {
        let dir = scaffolded();
        let agents = dir.path().join(AGENTS_DOC_FILENAME);
        let edited = format!(
            "{}\nMy own rule.\n",
            fs::read_to_string(&agents).expect("read")
        );
        fs::write(&agents, &edited).expect("write");
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert_eq!(fs::read_to_string(&agents).expect("read"), edited);
    }

    #[test]
    fn a_file_inside_a_bundled_folder_keeps_the_folder_as_it_is() {
        let dir = scaffolded();
        let skill = dir.path().join(SKILLS_ROOT_RELATIVE_PATH).join("my-skill");
        fs::create_dir_all(&skill).expect("mkdir");
        fs::write(skill.join("SKILL.md"), "# Mine\n").expect("write");
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert!(skill.join("SKILL.md").exists());
        assert!(dir.path().join(AGENTS_DOC_FILENAME).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_keeps_the_folder_as_it_is() {
        let dir = scaffolded();
        std::os::unix::fs::symlink("/etc/hosts", dir.path().join("hosts")).expect("symlink");
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert!(dir.path().join("hosts").symlink_metadata().is_ok());
    }

    #[test]
    fn a_folder_with_a_checkout_is_never_touched() {
        let dir = scaffolded();
        fs::create_dir_all(dir.path().join(".instafy").join(".git")).expect("mkdir");
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert!(dir.path().join(AGENTS_DOC_FILENAME).exists());
    }

    #[test]
    fn an_empty_folder_is_left_as_it_is() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(!clear_scaffold_only_folder(dir.path()).expect("clear"));
        assert!(own_entries(dir.path()).is_empty());
    }
}
