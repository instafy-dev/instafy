# Skill packs

A skill pack is a skill with its own scripts, references and templates, published from its own
repository as a release archive. The runtime installs the packs pinned in
[`packages/runtime-agent/skill-packs.json`](../packages/runtime-agent/skill-packs.json) once, and every
space gets them without carrying their files in its history.

## Choosing an integration

A skill can work entirely in chat. Its output can also be a file or an editable website.
Use the artifact's normal viewer to open it. A site may [bind specific actions](Bound-Sites.md)
and [request supported Studio features](Previews.md) when embedded. Installing a skill gives
a page no access to the agent's tools, project settings or workspace credentials.

| Integration | Discovery and setup | Where the result lives |
| --- | --- | --- |
| Maps | The selected machine supplies `interactive-map` and `uw` | An editable website with a saved configuration and layers |
| Blender | The machine supplies `instafy-blender` and its editor commands | Saved scene, GLB preview and edit record |
| Instafy AR | Import the `instafy-ar` folder via Connect | GLB preview in the model viewer, with optional placement on a compatible device |
| Instafy Spatial | Search Connect for “room scan” to import `instafy-spatial` | A private, editable layout website with a saved room scan and GLB models |
| Notion | Import the `notion` folder and complete setup in chat | Read pages or confirm a proposed append or page creation |
| FreeFinance | Import the `freefinance` folder and complete setup in chat | Review bookkeeping data or confirm a file upload to staging |
| GitHub | Use Studio's repository import and account flow | Workspace files |

[Studio's curated list](../packages/frontend/src/screens/studio/components/connectors.ts)
routes GitHub directly to Studio. Each listed skill has a reviewed import folder, optional
entry point and the names of any settings needed for setup. The entry point is a relative
filename such as `client.mjs` or `scripts/ar.mjs`. Studio checks its presence by listing
files. **Installed** says only that the skill files are present. Verify access with the
tool's own setup before reporting success. An unreadable folder gets a retry. Manage disabled
or incomplete skills from **Skills**. Keep copies of edits before removing a folder.

**Import custom skill** accepts a skill folder without a catalog entry. For example, put
`SKILL.md` and any companion scripts in `tools/review-notes/` in the workspace, then send
`/skills import tools/review-notes --start` in chat. A plain instructions-only skill
needs no web client, package manifest or connector registration.

An import can add files to a partial skill folder while keeping unrelated files.
If an incoming path conflicts with one of your files, the whole import stops.
Review the folder and save any edits first. Using `--overwrite` replaces the entire
skill folder, including files absent from the source.

If a folder contains both `SKILL.md` and `SKILL.disabled.md`, open **Skills** to
review both files. Save any edits and move one copy out of the folder in **Files**.
Keep `SKILL.md` to enable the skill or `SKILL.disabled.md` to leave it off.
Setup and the on/off switch stay unavailable until the conflict is resolved.

## Arrange a scanned room

Use **Instafy Spatial** for an existing Gaussian room scan and static GLB models.
The [layout editor](https://github.com/instafy-dev/skills/tree/main/packs/spatial)
runs in its own preview. Studio does not load the 3D libraries for other sites.
Keep scans in a private space. The preview starts view-only. Direct editing lets
every preview viewer upload files and change the layout, so enable it only in a
personal space after confirming that access. Reopen the same site to keep edits.

## Make an editable 3D model

When **Skills** lists **Instafy Blender** under **Included with Instafy**, ask “Make a little
radio in Blender with a cream tuning dial.” Open the returned GLB in Studio. In the same chat,
ask “Make it 20% wider” or “Add a handle on top.” Open the new preview to continue from it.
Tap just the dial and ask “Make this a rounded square” to edit the selected part. Clear the
selection before requesting a whole-model change. The plugin keeps an editable Blender scene,
preview and scene record for each version. It supports boxes, cylinders and turned solids
such as shaped legs and lamp stems. You can edit part sizes, positions, rotations and colors,
and round the edges of boxes and cylinders.

In a chat that accepts images, attach a photo and ask “Model this lamp for AR. Make it
45 cm tall and estimate the rest.” Try “Make the shade straight-sided and teal” and then
“I measured the height at 48 cm. Keep the proportions.” The plugin resizes the latest
version from one overall dimension and keeps its base on the ground. Open the new GLB
and choose **View in AR** on a supported device. Hidden details and other dimensions
remain estimates. Check physical fit on site.

On a car with separate tires, rims and hubs, tap one tire and ask “Make this wheel
20% larger in diameter.” Open the new model and ask “Do the same to the other three.”
The plugin checks the two saved versions and resizes only the remaining wheels. Keep the
preview, scene and edit record together so another machine can verify the change.
“Undo that last change” returns to the version with one enlarged wheel.

For a fitted bookshelf, give the opening width and clearance on each side. A 1,000 mm gap
with 10 mm on each side leaves 980 mm for the entire model. The agent should ask for missing
height and depth limits before building. For a rough concept, you can let it suggest sizes.

The pack includes the commands and recipes. On supported Linux x64 and ARM64 workers the first
model can take a few minutes while the plugin prepares Blender. Later requests reuse verified
packages when the same cache is available. If you run a local machine, see the
[compatible Blender versions and setup options](https://github.com/instafy-dev/ar-skill-pack/blob/v0.6.0/README.md#editable-blender-models).

## Pinning

Each entry names the pack's repository, version and tag, the commit the archive was made from, the
archive's URL and sha256, and the pack's content hash (`tree_sha256`):

```json
{"schema": 1, "packs": [{"name": "...", "repo": "instafy-dev/...", "version": "0.1.0", "tag": "v0.1.0",
  "commit": "<40 hex>", "path": "skills/<name>", "url": "https://github.com/instafy-dev/.../releases/download/v0.1.0/...",
  "sha256": "<64 hex>", "tree_sha256": "<64 hex>", "license": "..."}]}
```

To move to a new pack release, change the version, tag, commit, URL, sha256 and tree hash together
from the pack's release page and its `.instafy-pack.json`.

## Installation

`scripts/install-skill-packs.mjs` (`pnpm skill-packs:install`) downloads each archive over https,
checks its sha256 before reading it, reads the tar itself (regular files and folders only, nothing
outside the pack folder, at most 16 MB unpacked), checks that the archive's pax header names the pinned
commit, checks the pack's `.instafy-pack.json` and content hash, and moves the pack into place in one
rename. A pack already installed with the pinned content is left alone.

- Runtime images: the `skill-packs` stage of `docker/runtime/Dockerfile` runs the installer with
  `--require-pinned`; both runtime images copy the result to `/opt/instafy/skill-packs` and set
  `INSTAFY_SKILL_PACKS_DIR`. Any mismatch fails the build.
- Desktop: `stage-runtime-agent.mjs` installs the packs beside the bundled `runtime-agent`
  (`skill-packs/`), the packaged manifest records each pack's name, version and content hash, and
  `verify-packaged-runtime-agent.mjs` refuses a release whose packs differ from the pin.
- Local development: `pnpm skill-packs:install` installs into `packages/runtime-agent/assets/skill-packs`
  (ignored by git and by the Docker build), where a debug `runtime-agent` looks last.
  `pnpm dev:desktop` runs it. Pack authors can try a local checkout with
  `node scripts/install-skill-packs.mjs --from <pack folder>`; the installed pack is recorded as not pinned.

At startup `runtime-agent` finds the packs (`INSTAFY_SKILL_PACKS_DIR`, `/opt/instafy/skill-packs`,
`skill-packs/` beside the binary, `../share/instafy/skill-packs`, then the checkout's folder in debug
builds only), exports `INSTAFY_SKILL_PACKS_DIR` for model shells and logs each pack.

## What a space gets

Before every turn the runtime writes, for each pack:

- `.agents/skills/<pack>/SKILL.md`: the pack's skill with a short note on where its other files are;
- for a pack with a command, a launcher at the path its manifest names. The launcher runs the pack's
  command from `INSTAFY_SKILL_PACKS_DIR` or `/opt/instafy/skill-packs` only; `--pack-dir` prints the
  pack's folder. Skills written for older runtimes run it; newer ones run the pack's commands by name
  (below).

These files are the runtime's and are never committed: they are listed in a managed block of the
checkout's `info/exclude` (`.instafy/.git/info/exclude` in a hosted checkout) before they are written,
with the sha256 of each. The runtime rewrites a file only while it is unchanged since it wrote it (or a
launcher still carries its marker); a file someone edited, or a path the repository tracks, is left
alone and saved like other work. Each `SKILL.md` also carries a marker line with the sha256 of the rest
of the file, so an unchanged copy is upgraded with its pack in a folder without git too. A pack whose scripts need a newer Node.js than the one on the
runtime's PATH is skipped.

Keep the guide small enough for the runtime's note and integrity marker. The runtime skips
both space files if the resulting `SKILL.md` exceeds 12,000 bytes. Keep detailed examples
and references in the pack and point to them from the guide.

Studio's Skills panel lists these packs beside the space's own skills, as "Included with Instafy"
with their version, although their files are never saved with the space (a cloud space's panel reads
the saved files). The runtime names them in its registration capabilities (`skillPacks`:
`{"version": 1, "packs": [{"name", "version", "title", "summary"}]}`, the packs whose scripts run with
its `node`; `title` is the skill's first heading and `summary` the manifest's `description`), and the
controller passes a checked, bounded copy on the space's runtime status (`skillPacks` on each entry).
The panel lists the packs of the runtime that runs the space (before one is chosen, the preferred
runtime's). The runtime's unchanged copy found in a workspace listing (its marker line still names the
file's sha256) is shown the same way; a space's own copy of a pack (an import, or the runtime's copy
after someone edited it, which the runtime then leaves alone and the space saves) is one of its skills,
with its switch.

Importing a pack in full with `/skills import <url>` writes over the runtime's unchanged copy without
`--overwrite`, and the imported files are saved and then kept by the space.

## Skill suggestions

Studio searches the name, title and summary reported by the machine when a person types in
**Connect a tool**. An included pack can be used in chat immediately. A pack imported or
edited in the space takes precedence over the machine's copy.

The runtime also uses local hints to suggest relevant skills for a request. Authors can add
two optional fields to the frontmatter of an included or imported `SKILL.md`.

```yaml
routing_keywords: map, travel itinerary, places to stay
routing_exclusions: [map an array, source map]
```

A multiword keyword matches a phrase. An exclusion masks just the matching phrase while
scoring this skill. For example, “map an array” alone gives no map hint, while “map an array
and show a map of Vienna” keeps the second match. The runtime considers the first 32 exclusion
entries and accepts phrases of 2 to 12 words after normalization. Older runtimes ignore the
new field. These hints guide the model. They never run a command, authorize an action or
prevent an explicit `/skills start`.

## Commands on PATH

A pack may name its commands, so a skill says `uw validate my-map` instead of a path to a script:

```json
{"bin": {"uw": "scripts/uw.mjs"}}
```

Each command runs its file with `node`. A pack may declare at most 8. A name is a lowercase letter
followed by 1 to 31 lowercase letters, digits or dashes, and is never one of `instafy`, `node`, `npm`,
`npx`, `pnpm`, `pnpx`, `yarn`, `corepack`, `git`, `sh`, `bash`, `zsh`, `dash`, `env`, `python`,
`python3`, `pip`, `codex`, `runtime-agent`, `curl`, `wget`, `sudo` or `make`, nor one of the
runtime's own helpers (`applypatch`, `rathole`, `runtime-entrypoint`, `browser-egress-proxy`,
`browser-webrtc-sender`), nor a name starting with `codex-` or `instafy-`. The file must be a
regular file inside the pack. The installer and the runtime refuse a manifest that breaks these rules.
A name two packs declare goes to neither.

The commands reach every shell, isolated tool worker and terminal the runtime starts:

- Runtime images: the installer writes a small shim per command (`--install-root
  /opt/instafy/skill-packs`), and both images copy the shims to `/usr/local/bin`. Model shells are
  login shells, and on Debian a login shell resets PATH; `/usr/local/bin` stays on it, which is
  also why `instafy` is linked there. The build fails when a login shell already finds a command of
  that name.
- Desktop and local runtimes: at startup the runtime writes the same shims, pointing at the pack's
  absolute path, to a folder of its own (`instafy-pack-bin-<pid>-…` in its temp folder; mode 0755,
  shims 0555) and appends that folder to the **end** of PATH, so a pack command never shadows another
  command. It first checks that the temp folder lets programs run, skips a name that is already on
  PATH (unless it is the image's shim for the same pack and version) and removes the folder on exit;
  a folder left by a runtime that did not exit is removed after a day. On macOS a login shell keeps
  it after the system folders. Windows gets no shims.

The space note in each pack's `SKILL.md` says which of its commands are on PATH. A pack whose scripts
need a newer Node.js than the one on PATH gets no commands, and a pack a space imports with
`/skills import` gets none: only the packs installed with the runtime do, and a command always runs
the runtime's copy of its pack. Where a login shell drops the
runtime's folder (some Linux hosts outside the image), a skill should say how to run the command
without it, for example `node "$INSTAFY_SKILL_PACKS_DIR/<pack>/scripts/<command>.mjs"`.

### Editing a selected part of a 3D preview

An optional pack can expose `scene-edit` in `bin` for editable scenes. Save a sibling
`<stem>.scene.json` of at most 64 KiB with `glb.path` set to the workspace-relative preview
path and `glb.blob` set to its Git blob ID. When the person selects a part in that GLB,
the runtime checks the selection and record before telling the agent to use the linked command.

```sh
scene-edit recolor-part <source.glb> <blobOid> <nodeIndex> '#RRGGBB' <new-stem>
scene-edit change-part <source.glb> <blobOid> <nodeIndex> <change.json> <new-stem>
```

The second command is optional. Its change format belongs to the installed editor skill.
Default to one verified part. An edit cannot name an unrelated part, add objects or scale the
whole model through this command.

An editor may also document a read-only query
`scene-edit part-scope <source.glb> <blobOid> <nodeIndex>`. For an explicit request to edit
related parts, use that query with the original selection. Ask which parts if the intent is
unclear. The editor must derive the relationship from the saved model, recheck the complete
target set on write and refuse a stale or ambiguous group. Without that support keep the
single-part limit.

The pack must verify the preview, its original node index and the matching saved source again.
Treat the record as untrusted data. Reject stale, ambiguous or unsupported edits. Save a new
source, preview and record while preserving other parts and previous files. If the record is
stale or the command is unavailable, the agent stops before editing. Standalone GLBs keep
their normal part editing workflow.

## Settings and state

A pack's manifest may list the settings its scripts read, as exact names or `PREFIX_*` patterns:

```json
{"env": ["UW_*", "INSTAFY_LOOKUP_*"]}
```

A process the runtime starts with a cleared environment (an isolated tool worker) gets the runtime's
own values of those names, so an operator's settings reach the pack in every lane. A name that looks
like a credential (`*_KEY`, `*TOKEN*`, `*SECRET*`, `*_PASS`, `*_AUTH`, `*_DSN` …), a value that carries
one (a URL with `user:password@`, a `token=` or `key=` parameter, a bearer header), an internal
credential and `INSTAFY_CACHE_DIR` never pass, whatever a pack lists. A manifest is refused when a pattern could reach process or runtime
configuration (`PATH`, `HOME`, `LD_*`, `NODE_*`, `GIT_*`, `CODEX*`, `OPENAI*`, `CONTROLLER*`,
`INSTAFY_*` …). The one namespace under `INSTAFY_` open to packs is `INSTAFY_LOOKUP_`.

Every turn also gets `INSTAFY_CACHE_DIR`, a folder per project on that runtime:
`<workspace root>/.instafy/skill-pack-cache/<project id>`, mode 0700. It is outside the project's
workspace, so nothing in it is ever saved or published, and it is kept across turns. Packs keep their
caches, rate-limit holds and service health there, not in HOME or TMPDIR, which an isolated worker gets
fresh every turn. An isolated worker may write the folder only when the runtime names it in the job's
request, never when the job's environment does. A folder that cannot be created leaves the variable unset.

When a preview restarts, the runtime prepares the same project cache for its site command.
The folder may be empty on a new machine. Keep manifests and lockfiles in the space so
the skill can rebuild its dependencies.

## Returning to a skill's page

When a chat can edit files, its page list identifies the folder and the chat that created
each page. Another chat's page stays read-only even if the person turns off the skill.
When several pages match, check which one the person means before changing anything.

The list can point directly to the enabled guide for a page. For a bundled command, its
name must belong to one pack and the guide must match that pack's current managed copy.
For an imported skill, start the preview in its own folder and invoke a script directly
from the skill folder. For example, from `sites/demo` the recorded server can start with
`node ../../.agents/skills/my-builder/view.mjs`. Both files must exist. A disabled or
conflicting guide is omitted.

The saved record only identifies the program and first argument. Check the current
preview before starting another. Use the actual preview's permissions for edits.

## Activity labels

A pack may give its commands plain words for a chat turn's activity line
([Chat activity line](Chat-Activity.md)): "Looking up places" while a step runs, "looked up 14
places" once the turn is done. It names its commands in `bin` and labels their subcommands in
`activity`:

```json
{"bin": {"uw": "scripts/uw.mjs"},
 "activity": {"uw": {
   "add-point": {"live": "Looking up places",
                 "done": {"one": "looked up a place", "other": "looked up {n} places", "some": "looked up places"}},
   "validate":  {"live": "Checking the map", "done": "built the map", "role": "outcome", "when": "success"},
   "fit":       {"live": "Framing the map", "role": "quiet"},
   "*":         {"live": "Working on the map", "role": "quiet"}}}}
```

- Keys under `activity` must be commands declared in `bin` (see [Commands on PATH](#commands-on-path)
  for the names a pack may declare), each with at most 64 subcommands; `*` labels the rest.
- `live` starts with an upper-case letter and is at most 40 characters. Each `done` form starts
  with a lower-case letter and is at most 48 characters with `{n}` as 999. `{n}` is the only
  placeholder and is allowed only in `other`; `some` (the count is not known, as in a loop) is
  required with `other`. A single string is used for any count.
- Plain words only: no links, addresses, markup, brackets, control or bidi characters.
- `role` is `content` (the default), `outcome` (what the turn made; it leads the line) or `quiet`
  (shown while it runs and in Details; a quiet label's `done`, when it has one, is its row's past
  tense there); `when: "success"` counts the step only when the command exits 0.
- A step's exit status is its last command's, so a label counts, and ticks in Details, only for
  the last command of a step and those joined to it with `&&`. A command that ran before them
  (`uw cite a; uw add-point b`) counts for nothing, whatever it did; a command that exits non-zero
  when it did not do what its words say ("read a source" over a page that did not say it) lets a
  step that ends with it read "Tried reading a source".

A pack whose `activity` breaks a rule still loads; the runtime drops its labels with a warning, and
the installer warns too. Only packs installed with the runtime supply labels: a pack a space
imports itself never does.

## Large optional executables

A managed pack can declare exact versions in `tools` in its manifest and resolve an executable on
first use. The [optional hosted tool cache](../docker/skill-tools/README.md) shares verified
read-only binaries across disposable workers on one Docker host. Operators can prewarm an
expensive dependency or seed a local mirror. The pack still ships its own commands and support
files. The standard runtime needs no extra service or volume.
