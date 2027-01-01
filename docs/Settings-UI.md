# Settings navigation and surfaces

Space settings include **AI helpers → Concurrent helpers per task**. It shows the
controller's native subagent limit, excluding the parent agent, separately from shared team
worker capacity. Only space managers can save a change; other members can inspect the value.
Saving updates this field only. Running tasks keep their limit and later jobs receive the
new value. Older controllers show an unavailable explanation instead of an editable default.

## Shared component contracts

Screens own arrangement: widths, grid/flex placement, gaps, wrapping and truncation.
Shared components own typography, palettes, corners, interaction states and touch targets.
Use an existing appearance prop before supplying color, padding or font overrides. Repeated
visual overrides in two or more real consumers are a reason to improve the shared component.
Do not rely on the order of Tailwind class strings to override a preset; generated CSS order
determines the winner. Arbitrary layout classes remain supported.

- `Button` and `IconButton` adapt to the primary pointer: fine pointers keep compact
  sizes at every width; coarse pointers keep at least 44px targets. Resizing a desktop
  window alone does not enlarge its buttons. `variant="text"` is the inline action treatment. Quiet actions (`ghost`, `outline`, `text`) use `tone`
  (`neutral`, `muted`, `accent`, `danger`) for their complete normal/hover/pressed palette.
  Filled actions keep their existing variants. `elevation="none"` removes decorative
  shadows from filled and outlined actions without removing their keyboard focus ring. Avoid nested color spans, `!text-*` workarounds
  and locally reconstructed destructive hover states.
- Prefer `Button preset="inline"` for contextual actions in notices and lists, and
  `preset="form"` for submit/cancel actions in forms. Both own 14px text, 12px corners
  and flat elevation. Inline uses 10px horizontal / 6px vertical padding; form uses
  14px / 8px. At the default font size they are 32px / 36px tall on fine pointers,
  including outlined variants; coarse pointers retain a 44px minimum target.
  Outlines replace 1px of vertical padding rather than increasing the height.
  Labels can wrap and increase height. A preset also supplies padding for a text
  variant; an unpreset text action keeps its existing unpadded inline treatment.
  Choose importance with `variant` and `tone`, and arrangement with layout classes.
  TypeScript rejects `size`, `radius` or `elevation` alongside a preset. Keep these
  individual props for specialized controls such as icons and chips; the presets
  do not change unconverted buttons. `SettingsFormActions` uses the form preset;
  invitation conflict and member actions share the inline preset with chat invites.
- Toolbar and dialog utility icons (Back, Close, Copy, Refresh, Expand and More) use
  the shared `IconButton` 8px corner default, usually with `variant="ghost"`.
  Keep the compact shared size and its 44px coarse-pointer target rather than
  fixing dimensions at a viewport breakpoint. Quiet actions have no permanent
  fill or border; hover/pressed surfaces and keyboard focus remain visible.
  Separate adjacent utility controls by 8px so their focus rings have clearance.
  Shape follows the control's context; primary or destructive importance comes
  from its variant/tone, not a circular shape or a locally reconstructed palette.
  Labelled contextual/form actions keep the inline/form presets above. Composer
  Send/Stop/Voice, standalone image-overlay dismissal, avatar badges, identity
  chips and compound tab controls retain their purpose-specific shapes.
  Browser address fields use the shared input's 12px radius, including the mobile
  address trigger. Enter in the field goes, with no Go button beside it; only the
  phone address editor keeps its Go/Clear utilities, with the shared 8px corners.
- Image attachment previews use `AttachmentThumbnail`: 48px in the composer and
  96px in messages, with shared quiet-button interaction, 8px corners and no
  decorative border or shadow. The image supplies the thumbnail's content; it is
  not a file-type icon. Loading/unavailable states use the muted `Surface` and
  shared caption text. The composer tray uses `Surface tone="muted" radius="xl"
  shadow="none"`; its local classes only arrange and scroll the previews.
- Content-sized toolbar controls, such as participant stacks and a browser-location
  icon plus chevron, use `Button preset="toolbar"`. It owns flat elevation, 8px
  corners, 4px padding and a 32px minimum mouse target;
  the shared 44px minimum still applies to coarse pointers. Width grows with the
  contents instead of forcing a stack into a square. Use the quiet variant for
  these triggers. People's avatars and ownership rings inside remain circular, AI
  faces keep their rounded square tiles, and status badges remain informational.
  Toolbar actions with visible words, such as image Fit and Width, use
  `Button preset="toolbarLabel"`: the same flat 8px corners and 32px mouse / 44px
  touch minimum, with 10px horizontal and 4px vertical padding. Use `variant="ghost"`
  for quiet, repeatable actions; callers do not override their padding or radius.
  The compact `toolbar` preset stays appropriate for icon/chevron and count utilities.
  Take/Request/Give/Release control use the inline action preset; browser approval
  Allow/Deny use the form preset.
  Browser participant popovers use `Text bodyCompact` with primary contrast for
  names and `caption` with muted contrast for supporting status. Show Controls
  and Requested beside the corresponding person. The compact Give control action
  sits in the first requester's row; its accessible label retains the complete
  recipient name. Keep other controls in the footer and preserve request order.
  The composer's stash and queue triggers share `ToolbarCountButton`, built on
  this same toolbar preset: quiet when closed, with the secondary surface when
  expanded. Bookmark means stashed drafts; the numbered list means queued
  messages. Both have circular count badges, capped at 99+, with the exact count
  in their accessible label and tooltip. The opened queue visibly names
  "Queued messages" above the bubbles. Chat / Browser retain visible text labels.
  Triggers do not supply their own border, palette or size.
  Stash restore rows use the inline preset; their panel uses one solid surface
  and shared text variants. Delete, goal utilities, Collapse draft and Remove
  attachment use quiet utility icons with 8px corners. Goal actions move onto
  their own row in a narrow pane, preserving readable summary text and touch
  targets. Browser page chips use the inline preset with a neutral selected
  surface and quiet inactive actions. They retain their pressed/page-selection
  semantics and horizontal scrolling; they are not conversation navigation tabs.
- Composer action menus use `StudioMenuAction` for the shared menu-row presentation
  with button semantics inside their drill-in dialog. `StudioMenuItem` retains menu
  semantics elsewhere. Both share compact mouse / 44px touch rows, focus treatment,
  8px corners and `MenuItemContent` typography. Supporting descriptions use its
  description slot; utility icons are plain 16px icons, not nested bordered tiles.
  Shared separators reset the native rule border so only the themed 1px divider
  is visible. Popover scroll areas follow the selected theme's native color scheme.
  Message and conversation actions use the same rows and keyboard navigation.
  Message stats are a readable definition list rather than a group of status badges;
  Back and Copy remain outside its scroll area. Escape or native Back returns from
  stats to the actions before dismissing, restoring focus to the stats action.
  The context-menu owner measures its width and full content height before clamping
  position, so enlarged text stays inside the viewport with room to scroll.
  Its modal content participates
  in the shared native-browser occlusion contract.
  Private-chat invitation confirmations use the small shared editor dialog,
  responsive gutters and wrapping form actions. The title scrolls with the body
  so enlarged text on short screens leaves room to read; actions remain fixed.
  Closing cancels without sending;
  pending invitations keep focus and block dismissal and duplicate submission.
- The opt-in `studio-scrollbar` preset gives pointer-driven transcript and message
  action surfaces a consistent themed scrollbar. Chromium/Electron reserve a
  12px lane around a 6px painted thumb; other engines use native thin scrollbars.
  Touch and forced-color modes keep native styling. Reading insets are separate
  from the scrollbar gutter; adjacent surfaces align using its measured occupied
  width, including when the platform uses overlay scrollbars.
- Slash-command and mention suggestions use `ComposerSuggestions` for the floating
  surface and native menu-row presentation. Labels and descriptions share the
  menu typography; mention avatars remain round. Lexical owns anchoring,
  highlighting, selection and keyboard focus, so these remain native buttons
  rather than a separate React Aria menu that takes focus from the editor.
- Browser location, session and sharing menus use shared menu actions, descriptions,
  text and separators. Session details retains its native disclosure behavior with
  the shared native-row presentation. Viewport bounds and native browser-overlay
  registration remain feature-owned. The composer's silence hint uses a quiet
  `IconButton` dismiss action with the shared 44px coarse-pointer target.
- Queue and saved drafts use `ComposerMessagePanel` for their 384px maximum measure,
  14px heading, 16px icon and 12px/8px header insets. `ComposerMessagePopover` owns
  viewport clearance and anchoring, leaving extra side room for queue dragging.
  The saved-draft list has one surface; the queue retains individual message bubbles.
  Their scroll limits remain distinct to suit a compact draft list and message previews.
  Queue drag previews use the shared floating surface and body typography.
- Stop and Take over confirmations use the small modal, responsive body gutters,
  bounded scrolling, subtitle/body typography and wrapping form-preset actions.
  The confirmation button remains distinct from its quiet cancel action. Their
  focus, busy state and browser-control permissions belong to the feature.
- `Input` and both native/styled `Select` share medium defaults and control size tokens.
  `Field label` plus matching `htmlFor`/control `id` also labels app-rendered selects;
  explicit ARIA labels remain authoritative. `Checkbox` owns its interaction target
  independently of the visible 16/20px box. Parent
  layouts must allow that target to grow on narrow or touch screens.
- Provider, credential and model pickers use `FormPickerTrigger` and `FormPickerPopover`.
  Their feature-specific choices and actions remain in each picker. Connect visible field
  labels using a trigger `id`/`htmlFor` or a label ID/`aria-labelledby`.
  `ControlTrigger` supplies the shared input surface, 12px corners and focus states
  to both form pickers and the phone browser address field, without an action-button
  shadow or press nudge. The owning feature supplies menu or dialog semantics.
  Recent-site labels/descriptions use shared body/caption typography and retain
  their combobox slots; clearing history is a quiet inline action. On desktop,
  Tab reaches that action without navigating; clearing or Escape returns focus
  to the address field, and Tab again continues through the toolbar.
- Scrolling editors use `StudioDialogModal layout="editor"`, a `StudioDialogHeader`,
  `StudioDialogBody scrollable` and `StudioDialogFooter`. The shared shell owns viewport
  bounds and scrolling; callers may choose width and supply their form contents. Mobile
  full-screen editors keep their existing `ResponsiveDialogSurface` behavior.
- Use semantic `Text` variants for compact headings and descriptions rather than adding
  competing font-size/line-height classes. `InlineNotice` owns severity styling and accepts
  an `actions` slot. Its `density` selects compact or comfortable copy. Shared success,
  information, warning and danger colors come from the same semantic definitions.
  Warning notices keep the semantic icon and surface with neutral prose. Each tone's text
  meets WCAG AA (4.5:1) and its icon 3:1, on its surface and bare, at rest and on a hovered
  row, in both themes; `src/theme/__tests__/semanticTones.test.ts` measures them from the
  theme tokens. Muted buttons use the same grey as muted `Text`, so muted is not an
  "unavailable" look: an unavailable control that keeps focus (`aria-disabled`, not
  `isDisabled`) keeps its tone and fades with `aria-disabled:opacity-60`, as a disabled
  button does.
- Words a person needs to read use `Text tone="muted"` or stronger; `tone="subtle"` (2.1:1 in
  light) is for decoration, `aria-hidden` separators and text on a dark panel only. Status
  words use the semantic tones, and a chip takes its colour from `Badge`'s `tone`, never from
  colour classes in `className`: Tailwind orders utilities that set the same property by name,
  so a Badge's neutral classes, a menu row's grey and Button's own text colour paint over a
  plain colour class. A colour that must win there is marked important, as the danger rows in
  Settings navigation and the workspace tab menu are, and the token test guards them. Muted
  text reads 4.39:1 on the slate-100 fill, so a row that turns slate-100 darkens its text too:
  hovered, focused and pressed menu rows go to slate-800, a selected row's subtitle to
  `secondary`, and Home's rows hover with slate-50.
- Use `SegmentedControl` for a mutually exclusive value. Reusing its CSS on separate buttons
  omits its radio-group and arrow-key behavior. Navigation tabs keep their navigation semantics.
  Like action buttons, segment sizing follows the primary pointer rather than the viewport:
  fine pointers keep compact 28px (`xs`) or 36px (`sm`) options at any width; coarse pointers
  get at least 44px targets. The group's surrounding padding adds 8px to its total height.
- Conversation view navigation uses the shared tab presentation presets, not radio
  controls. The `contained` preset owns 12px corners, 14px labels, 12px horizontal
  padding, a 44px minimum height and selected/hover/focus styling for composer
  tabs. The `underline` preset retains the header treatment. Tab owners keep
  panel selection, keyboard navigation, scrolling and close behavior.

The local component reference at `/tests/fixtures/component-system/index.html` runs against
the Vite dev server. It mounts production components with inert local state and no backend
session; it is not a product route or a production build entrypoint. Use it to inspect both
themes, widths, control states and a scrolling editor together. The component browser tests
`component-system-reference.spec.ts` and `button-appearance-responsive.spec.ts` check rendered
sizes, selection/focus, interaction palettes and pending states. Extend those contracts when
adding a shared variant rather than locking a one-off screen override into a test.

The companion `/tests/fixtures/control-surfaces/index.html` mounts the Files filter,
Appearance settings, settings footer and machine menu directly. Its callbacks are inert;
use it to review consumer alignment, wrapping and recovery actions. The
`control-surfaces-responsive.spec.ts` and `credential-entry-appearance.spec.ts` browser
checks cover mouse/touch targets at narrow and wide widths in both themes. These are
component checks, not authenticated backend or physical-device tests. The Machines example
uses its production `SettingsShell` at full available width, not a half-width comparison.

`SettingsShell width="comfortable"` caps a list/form surface at 56rem (896px at the default
root size), including its gutters. Skills and Machines use this option so controls stay near their
content on ultrawide screens. The default `wide` shell remains 72rem for other settings.
Both stay fluid below their cap and center within the available pane; extra viewport width
becomes margins, not larger fonts or indefinitely stretched rows.

### Spacing and width presets

Choose width by the task, not by the size of the monitor. A readable settings list uses
`comfortable` (896px including gutters); a denser settings workspace can use `wide`
(1152px including gutters). `SettingsFormLayout` limits a single form to 672px inside
that shell. The shell supplies one horizontal inset: 12px on narrow screens, 16px at
`sm+`, and 24px when the measured pane is wide enough. Chat's 896px content measure
excludes its outer gutters, so it is not the same box as a comfortable settings page.
Do not increase font sizes merely because a screen is wider.

For overlays, let the shared shell own the viewport clearance and use these presets:

- Mounted `StudioDialogModal` content occludes native surfaces such as Electron's
  Personal Browser, including dialogs opened beside the browser in a split view.
  Nested dialogs keep the native page covered until every covering modal unmounts.
  A modal containing the native surface itself uses `occludesNativeSurface={false}`;
  covering dialogs still occlude that fullscreen surface. Notifications keep their
  reserved browser row and do not suspend the interactive page.
- `StudioDialogModal size="sm" | "md" | "lg"` caps width at 384 / 512 / 672px.
  The default remains `md`. Pick the smallest size that fits the form; keep the
  shared safe-area-aware 16px minimum viewport clearance.
- `size="media"` gives image previews up to 90vw / 1280px while retaining the same
  safe-area clearance and bounded header/body layout. Use this for visual material
  that needs desktop reading room, rather than widening ordinary forms.
- `layout="media"` defaults to that media width and the bounded editor frame on
  desktop, filling its bounded height so the image canvas has a stable viewport. At
  widths up to 767px, or with a coarse pointer and a viewport up to 500px tall, it
  becomes a fullscreen transparent surface over an opaque dark backdrop.
  The shared preset selects one set of frame classes; callers do not undo card
  borders, shadows or gutters with overrides. `useStudioMediaImmersive()` reads
  the same query for gesture behavior. The dialog's `data-media-immersive`
  attribute selects its inner presentation without duplicating breakpoints.
  Use its `--studio-media-safe-top/right/bottom/left` properties for content and
  Close clearance; each keeps at least 16px and respects the native safe area.
  Pair it with `StudioDialogHeader layout="media"`: the title remains available
  to assistive technology while its controls float at the mobile top-right safe
  area. The header and its controls stay mounted across rotation, preserving focus.
  Focus containment, Escape/native Back and native-surface occlusion stay shared.
- `gutter="responsive"` opts an entire dialog into 16px horizontal padding below
  640px and 20px above it. Header, body and `StudioDialogFooter padding="default"`
  share that inset and use 16px vertical padding. The legacy default stays 20px
  horizontally, so unchanged custom sections do not become misaligned. Migrate
  header, body and footer together, removing their local padding classes. The
  footer remains unpadded by default for callers whose actions already own padding;
  `divider` adds a separator when fixed actions need that boundary.
  `StudioDialogHeader wrapTitle` lets a confirmation question wrap beside Close;
  resource titles retain their existing single-line truncation by default.
- `StudioPopover layout="menu"` supplies 8px padding, a 2px trigger gap and 8px
  viewport clearance. Its 192px minimum width is clamped to the available viewport.
  `layout="form"` uses the same spacing and follows the trigger's width, also clamped.
  For team and space pickers, set `joinTrigger` to connect the button to the
  panel with a continuous surface. A form picker joins by default only when
  both edges align with its field. Use `joinTrigger={false}` to opt out.
  The join follows actual placement after a flip or resize. If the trigger
  protrudes past the panel, the surface stays separate. Action menus keep
  the gap and tighter corners facing the button. An explicit `offset` keeps
  the surfaces separate. Shared buttons stay still while expanded. On popup
  triggers, the down chevron turns up while open. Use `aria-haspopup` and
  `aria-expanded` to distinguish popups from inline disclosures.
  Explicit `offset` and `containerPadding` remain supported. Omitting `layout`
  preserves legacy geometry; do not apply menu padding around a rich form that
  already owns its inset.

The shared Select uses the form-popover preset; action menus in Chats, Automations,
AI connections and run controls use the menu preset. Listbox options, like menu items,
keep compact mouse rows and at least 44px touch targets. Keep feature-specific choice
contents in the caller rather than rebuilding menu geometry there.

Message quote-source actions use the quiet shared `IconButton` within the quote,
with a 32px mouse target and a 44px touch target. A quote without source metadata
keeps a decorative glyph rather than an inactive-looking control.
Quoted sources and inline message references use the shared exact-message route;
stale references from another space show unavailable feedback without opening its latest chat.
Workspace file references retain click-to-open and a passive hover preview. Holding a
reference on touch, or choosing Preview from its right-click / Shift+F10 menu, opens
a persistent `StudioPopover` dialog with Close and Open file actions. Transient errors
offer Try again without navigating away. Escape and Close return focus to the reference.
Preview surfaces use `Surface`, `ContentHeader`, `Text`, `LoadingStatus`, and `InlineNotice`;
syntax highlighting remains specific to the code excerpt. The folder gives way to the
filename, content scrolls within the available height, and hover previews stay clear of
the composer and visual viewport. The [chat reference fixture](../packages/frontend/tests/fixtures/chat-references/README.md)
checks these controls with inert file reads on phone and desktop layouts in both themes.
Select options use a checkmark for the current value and a separate keyboard-visible
focus ring. Disabled options belong to the owning Select's selection state, so neither
pointer nor keyboard interaction can select them. Avoid repeating the selected value
as helper text below a field; its trigger already shows that value.
Menu items and picker options use the same inset keyboard focus ring so scroll areas
do not clip it. AI connection Test, Replace and Make default use quiet actions; mobile
menus contain actions only, including Replace. Selecting Test closes the menu and
returns focus to its trigger. Testing progress and results stay in the connection row;
failure guidance wraps instead of relying on a hover tooltip. A sign-in or key that no
longer works reads "Needs reconnect" and says what the row's own button does about it
(sign in again or replace), never the server's text. Any other failure of the
AI service reads as it does in a chat (`describeFailedCredentialTest`), also when a new
key fails its check. The Default badge also belongs to the row, rather than a disabled
menu item.

New-chat, recent-space, organization-context and compact-header action popovers also
use the menu preset. They retain their content-specific widths and navigation behavior;
the shared shell owns the padding, trigger gap and viewport clearance. Private-chat
selection and Invite use the bounded editor layout, keeping their existing preferred
widths. Agent profile header, body and footer share responsive gutters. When a footer
contains `SettingsFormActions`, retain its inset divider and action spacing instead of
adding another divider or a second padded action wrapper.

History confirmation stays a compact dialog with shared body spacing and semantic text;
Cancel remains the initial focus. Team settings errors and invitation conflicts use
`InlineNotice`, with recovery or resolution controls in its actions slot. Local loading
states use `LoadingStatus`; permissions and the scope of each recovery action stay with
the owning screen.

Browser permission prompts retain their in-pane overlay and focus behavior, while using
`Surface`, `Checkbox`, and responsive `StudioDialogBody`/`StudioDialogFooter` spacing.
Long destinations scroll with the body; Allow and Deny remain reachable in the footer.
Participant control decisions use the inline action preset and shared body/caption
typography. Keep identities and permission scope visible when those rows wrap.

Use `InlineNotice appearance="inline"` for errors inside an existing toolbar, sharing
popover or composer. It supplies the semantic icon and readable, wrapping text without
adding another bordered panel. Standalone recovery guidance uses the default panel and
its actions slot. Do not truncate actionable errors or make their explanation available
only in a hover tooltip. Recovery actions retain their existing permission checks,
destinations and pending behavior; shared presentation does not own that logic.

Floating feedback uses `FeedbackNotice`: a neutral floating `Surface`, 12px radius,
subtle shadow, shared text and action slots, with semantic color on the status icon.
Actions sit in a wrapping footer aligned with the message column. Dismiss icons
align with the first text line while retaining the shared full pointer/touch target.
Use its compact treatment for passive acknowledgements. Its owner supplies placement,
announcements and lifetime; the component does not turn an inline error into a popup.
Preview confirmations and location notices share a bounded lane so they cannot cover
one another. Keep approval text complete and controls reachable when the lane scrolls.
Global notices are constrained to the visual viewport, including keyboard-open states.

The `/tests/fixtures/browser-approval-feedback/index.html` review mounts the actual
approval, participant-control, handoff and recovery components with inert data. Its
required browser checks cover 320px, 390px and desktop widths in both themes, including
keyboard focus, pending decisions, long errors, touch targets and retry actions. These
are component checks, not proof of a live browser transport or provider connection.

Project invitations follow the same notice and action presets as team invitations,
including pending-role conflicts and prepared email invitations. Notification settings
use shared text and recovery notices while retaining their saving live region and
device-permission behavior. The notification prompt uses the shared surface palette;
its location and available width remain owned by the conversation.

Automation editors use the shared editor frame, responsive body/footer gutters and
`SettingsFormActions`. Schedule fields and weekday choices keep their own arrangement.
The phone editor retains `MobileFocusDialog`, so its keyboard-aware scroll area and
short-viewport footer behavior remain consistent with other focused forms.

Space-switcher utilities and shared local-tab controls use the same quiet utility-button
shape and 8px spacing as other toolbars. The remote keyboard's trigger is a toolbar
utility in both browsers, in place in a shared tab's toolbar and in a slot of the Shared
Browser toolbar, whose input bar opens over the page; no trigger floats over the page.
Navigation rows retain their intentional 48px targets, and identity avatars retain their
own shapes.
In a shared browser pane narrower than 360px, Release moves into More so the current
view mode stays readable. This uses the pane width, including panes inside wide screens.

The `style-followups-settings`, `style-followups-controls` and
`style-followups-automation` fixtures under `packages/frontend/tests/fixtures` exercise
these production components with inert data. Their READMEs document interaction checks;
the shared fixture guide covers accurate mobile/desktop before-and-after captures.

Secrets uses the comfortable page width and a plain, wrapping list. Recovery uses one
`InlineNotice` with its Retry action; agent choices keep a bounded scroll area within
the editor. Secrets and AI connection editors opt all shared sections into responsive
gutters. API-key forms keep Connect in a footer outside the normal scrolling body.
On phones these forms retain `MobileFocusDialog`, including its visual-viewport
handling, Back behavior and very-short-viewport fallback. The footer scrolls with the
form when there is too little room to fix both header and actions on screen.

Secrets says what a secret is for: keys and tokens that agents' commands need, which the agents a
person allows get as environment variables when they run commands. Its empty state and editor
link to Your AI for the AI that answers in chat, and Your AI's Connections tab points back to
Secrets in one line. When a secret's name is the API key of a provider Your AI connects
(`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ZAI_API_KEY` or `GEMINI_API_KEY`, from the same provider
catalog), a note that never blocks saving says the key doesn't change the AI that answers in chat
and links to Your AI. A key Your AI does not connect, such as `ANTHROPIC_API_KEY`, gets no note.

A secret the controller refuses as a Claude sign-in (the name `CLAUDE_CODE_OAUTH_TOKEN`, or a
value that holds Claude sign-in material) stays in the Secrets list, marked "Instafy no longer
stores Claude sign-ins; remove it", instead of being hidden: the controller never delivers it to
a job, and a GitHub import never sends one stored as `GITHUB_TOKEN` or `GH_TOKEN`. A Claude API
key, such as one stored as `ANTHROPIC_API_KEY`, is not refused and keeps working.

Seven names are reserved for the proxy route, the variables that send a turn's AI requests and
its proxy grant through Instafy's proxy (`runtime_contracts::proxy_route`): `OPENAI_API_KEY`,
`CODEX_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_ENDPOINT`, `CODEX_CHATGPT_ENDPOINT`,
`CODEX_PROXY_CHATGPT_ENDPOINT` and `PROXY_BASE_URL`, in any letter case. Saving a secret under one
of them, or a new value for one stored earlier, gets a 400 (`proxy_route_name_reserved`) whose
message suggests the same name after `APP_`, such as `APP_OPENAI_API_KEY`. A secret stored under
one before stays in the list, where its description can change and it can be removed, but the
controller never delivers it and the runtime agent never sets one from a job's secrets. In a turn
these names always hold the proxy's values, so a project member cannot send the turn's AI requests
or its grant anywhere else.

`/tests/fixtures/menus-forms/index.html` mounts the production Secrets and Your AI
pages with local sample data, plus the shared Select. Its isolated browser suite covers
light/dark themes at 390, 1280 and 2560px, form drafts across viewport changes, local
save, provider Back, menu focus return and narrow error recovery. It does not connect
real provider accounts or verify native keyboards. Generate comparison screenshots
outside the source tree with `INSTAFY_REVIEW_SCREENSHOTS`; keep them as review artifacts.

`/tests/fixtures/dialogs-feedback/index.html` covers the additional dialogs, navigation
menus and member feedback with inert data. Its browser checks include short viewports,
long labels, scrolling, draft retention and keyboard focus. The Invite dialog remains
mounted beneath QR so closing each layer restores its trigger; only the active QR
dialog is exposed in the browser accessibility tree.

Keep work drawers resizable and mobile navigation thumb-reachable. Their current
280–560px work-drawer range, 16px rail-header inset, and 12px mobile-navigation body
inset serve different arrangements. Account for row hit-area padding when comparing
text alignment, and keep safe-area/keyboard handling in the owning shell. Avoid
introducing another wrapper merely to supply a gutter already owned by its parent.

Files mounts its rail header edge-to-edge. The path and filter rows own their 16px
horizontal inset, while the scrolling file body owns its own matching inset; the
toolbar no longer cancels a parent's padding with negative margins. This also applies
to the no-space and unavailable-controller views. Skills actions and the Machines
size, pin-agent and More actions menus use the shared menu preset above.

The local `/tests/fixtures/spacing-presets/index.html` review mounts these production
shells and the real skill-import form with inert callbacks. Its browser checks cover
390px touch and 1280/2560px mouse layouts in both themes, menu selection and focus
return, editor draft retention, short-viewport scrolling, and navigation-sheet
scrolling. This is component-layout coverage, not authenticated backend or device testing.

Machine menus and the Machines page share a role-based hierarchy: `bodyStrong` names
and headings with `primary` contrast, `bodyCompact` descriptions and instructions with
`secondary` contrast, and `sm` text actions (14px). Facts, IDs and timestamps stay 12px
(`caption` / `mono`). Row IDs and collapsed stats use `secondary` so they remain readable
on the selection/hover fill; supporting metadata on the plain surface uses `muted`.
Warnings keep the semantic icon and surface, with neutral readable prose; failures and
destructive actions keep the shared danger tone. Typography stays stable across widths,
and touch enlarges the hit targets rather than scaling the labels.
Details and fact labels align with
the machine name; the status dot stays in the gutter. Identifiers wrap below names
when space is tight rather than forcing a short name to truncate beside touch actions.
The Agents label follows the first chip row's text baseline, including when the group
wraps. Avoid fixed top padding or centering the label against the entire multi-row group.
An unpinned agent is listed under the machine its turns run on: the selected one, or, for an agent
on Instafy AI while a person's own computer is selected, the space's hosted one
(`resolveInstafyAiMachine`, also for the chat's people list). One whose AI is Claude Code runs only
on that person's own computer ([Local-engine turns](Local-Engine-Turns.md)), so while a hosted
machine is selected it is on no card. A pinned agent is listed under its own machine
(`resolveOwnMachine`, also for the people list and the profile card). While that one is
[off](Runtime-Machines.md#an-agents-own-machine), it is listed where an unpinned one would be, with
the reason in the chip's title and the × that ends the pin, or, when no other runs its turns, still
under its own machine while that one is listed. Whenever one of the person's agents is on Instafy AI,
the card of their own computer says in one muted line that such agents run on a hosted machine,
whether or not the computer is the selected one.
Machine selection uses a neutral fill and checkmark, independent of expansion and the
runtime status dot. Start and Stop use the shared neutral button tone; Remove uses
danger. Reserve accent treatments for primary calls to action and links.
The neutral selection surface includes the whole header, including its disclosure and
action controls; each control retains its own focus and hit area. In pickers the name
selects a machine and the separate chevron opens details. On the Machines page the name
and chevron form one disclosure control; choosing a machine requires **Use this machine**
in its details. A hosted machine that is off can be chosen too: the space's own machine
[starts on intent](Runtime-Machines.md#starting-a-machine-on-intent), any other one with the next
message. When a choice is refused, the selection stays as it was and a toast says so.
Start/Stop stay visible in the header, while More actions opens the existing Remove confirmation.
Inspecting a machine never changes the space's preferred machine.
Expanded machine details use alignment and spacing, without a divider or enclosing card.
Routine actions use the shared ghost button treatment; empty states remain plain content.
The Machines page's empty state lines up with the heading and says what a machine is for. Only to
someone who can start a machine, and only while no failure shows, it adds that Instafy starts a
hosted machine when they message an agent, with a content-width neutral **Start one now** rather
than a full-width primary bar. On the page, Start on an offline machine uses the same neutral,
label-width button. A start keeps focus while it runs (`isPending`). After a failed start the
warning's retry reads **Reconnect the hosted machine** only when the space lists a hosted
machine, and **Try again** otherwise. On a server with no hosted machine provider the warning
says the server isn't set up to start hosted machines and who can set it up, offers no retry,
and offers **Connect your own machine** where the page can open that dialog. Chat notices about
a missing, failed or busy machine tell only someone who can change the space to start,
reconnect or stop one in Machines; a viewer reads what happened, with the same Open Machines.
Machine icon actions use `size="sm"` and the shared 8px corner default: 32px on fine pointers and
44px on coarse pointers, including Close, Copy, Start/Stop, More and picker disclosure.
**Use this machine** uses the flat secondary treatment (`elevation="none"`) to stay
recognizable as an action. Once selected, it becomes plain **Selected machine** status
text and focus returns to the stable machine row. When Desktop restores the worker in use
while the saved computer is offline, the rows read **In use** and **Saved**. **Make preferred**
saves the restored worker. **Clear choice** returns the space to automatic selection.
Removal confirmation uses an explicit question and a danger-toned action, with no extra
box or shadow. Recovery keeps one semantic warning surface; subsequent errors are announced
inline within it rather than nesting more notice surfaces. The machine-size field retains
its outline, and floating menus retain elevation.

## Navigation

Settings pages use `SettingsShell` so their navigation follows the available content width,
including when Studio has another panel open.

- Wide pages show a category list beside the form.
- Compact pages with up to three flat categories show visible tabs. Credits and Your AI use
  this pattern.
- Larger or nested category sets use one anchored picker. A parent with children opens the
  next level inside that same picker. Back returns to the parent list; selecting a destination
  closes the picker and changes the route. Browsing categories does not add history entries.
- Escape and native Back return one level, then dismiss the picker. Keyboard focus returns
  to its trigger on dismissal and follows the selected category when the layout changes.
- When the compact picker or tabs already name the content section, keep the matching heading
  for screen readers without repeating it visually. Descriptions, actions and other section
  headings remain visible. Wide category lists retain the content heading beside them.

Skills has a single flat installed list without category tabs or an enclosing card. Its
heading and primary Connect a tool action share one toolbar; compact layouts shorten the
visible action to Connect. The adjacent More skill actions menu contains custom import,
refresh, and Restore defaults when the list is confirmed empty. A failed load has one
inline Retry action instead of another refresh control. External catalogs are not
advertised in this flow.

Workspace read failures share one compact status strip beneath the space header. A failed
Files, Skills or Changes/History read asks the shared availability owner to check the active
file origin; only a confirmed connection, access or unavailable-origin response replaces
the local recovery notice. Missing paths, invalid documents and operation-specific errors
stay local. A stopped compute machine alone does not mean files are unavailable.
The strip provides one Retry action, rechecks connection failures with bounded backoff,
and refreshes affected read views after recovery without replaying writes. Previously
loaded lists remain visible with a stale-data label; remote mutations pause while editor
and creation drafts remain editable. The state is scoped to the signed-in account, space
and file route, and never carries an outage into another space or Home/personal settings.

Your settings has Profile, Appearance, Notifications and Advanced categories.
Its header is account-wide on both desktop and mobile: **Your settings**, a return action,
and global search, without the previous space's breadcrumb or organization tint. Back returns
to the previous route, or Home when there is no in-app history. Team and space settings retain
their scoped context and search.
Instafy uses the device’s system font for interface text and chat prose. In **Your settings →
Appearance**, choose System, Light or Dark and set **Chat text size** to 14px (default) or
16px. Both choices apply immediately and are saved on this device. The size changes messages
and replies while menus and controls keep their usual size. Team and space colors remain in
their scoped identity settings. On mobile the four categories use the
shared anchored picker. There is no file-saving preference: every agent turn saves its files,
so the former Preferences category is gone and an old link to it opens Profile.

Advanced keeps Developer tools collapsed until opened. Its diagnostics action and Support's
diagnostics action open the same Studio-owned dialog for logs, build information, runtime
connections and layout overrides. No developer-mode preference is required. The account menu
keeps Your settings, Support, install/update actions when relevant and Sign out.

Utility pages such as Settings, Credits, AI and Machines share one temporary workspace tab.
Browsing a different utility replaces that preview; settings categories reuse the same Settings
tab. Chat and file previews each have their own slot. Italic titles identify previews. Double-click,
reorder, or choose **Keep open** from a tab's context menu or the mobile tab picker to retain it.
The keyboard context menu (Shift+F10 or the menu key) exposes the same action. Existing kept
tabs are never downgraded. Focusing, scrolling or visiting a tab again does not keep it open.

Editing a file or an explicit-save profile/identity form keeps its tab, including after saving.
Profile, team profile, space name and space appearance drafts survive panel/category changes
in account-scoped session memory. Cancel restores the saved values. Closing a tab does not
erase a retained identity draft; reopening its editor restores it. Reloading, signing out or
leaving Studio ends that memory lifetime, so save changes before doing so. Refresh and navigation
outside Studio warn while these drafts exist. No form drafts or credential values are written
to browser storage.

Complex agent, AI connection, automation, secret and skill-import dialogs keep their mounted
owner while open: navigation offers **Keep editing** or **Discard and leave**. Pending saves and
connection operations must finish before leaving. Immediate preference toggles do not create
unfinished drafts. New explicit-save editors should use `useStudioDraftState` for retained
non-secret fields or `useStudioNavigationProtection` for a guarded flow.

A kept utility tab remembers its last settings section within the current space. Back and
Forward still follow Router history and restore each visit's scroll position; the tab strip does
not introduce another history stack. Utility/file previews and retained form drafts are session
state, while chat-tab restoration continues to use its existing persistence.

On desktop, `StudioDesktopHeader` keeps the team avatar, space picker, Search icon and
workspace tabs on one 52px row (64px for coarse pointers). Search sits immediately after the
space picker within the context column. Tabs overflow horizontally rather
than wrapping or compressing their titles. New chat is a separate plus button at the right
of the Chats row in expanded navigation, or directly below Chats in the collapsed rail.
Collapse/Expand stays in the inner sidebar footer, outside the scrolling navigation, and
retains keyboard focus when toggled. The profile menu stays in the organization rail.
The header's left column shares the expanded navigation
width, including at narrow desktop sizes, so tabs never extend over that sidebar. Keep the
column when navigation collapses to preserve usable pickers; subtract native window-control
insets within it rather than shifting the tabs. In conversation workspaces, mobile tools and
Settings use one compact title/context header.
The desktop context column uses 15rem below 1280px and 17rem at wider widths. An inset
divider separates space/Search controls from pane headings or tabs; Home and Search omit
that divider. Docked pane headings use secondary text tone. Narrow History panes prioritize
the saved-version title on up to two lines with author/time metadata below; at 36rem of
available content width, the row can place metadata alongside a single-line title.
Navigation stays on the left; More actions retains Back, Forward, Home and Search. Settings
keeps its category picker below that header.
On wide browser and Desktop layouts, drag an organization icon up or down in the left
rail to change its order. Home and the footer remain fixed. A short movement threshold
keeps normal clicks selecting teams; touch dragging starts after a brief hold so swiping
can still scroll the rail. Escape cancels a drag. The icon's context menu also offers
**Move up** and **Move down**, available with Shift+F10 from the keyboard. Reordering
keeps the current team and workspace active. Order is saved per signed-in account in
that browser or Desktop installation; it does not sync between devices. Newly joined
teams appear after the saved order.

The desktop space selector fits its icon, name and chevron with 8px horizontal padding.
Unused column width stays outside its hover surface; long names truncate within the column.
The mobile workspace and navigation drawer share header padding and breadcrumb spacing, so
opening navigation keeps Home, team and space identities at the same leading positions.

The space picker uses the same compact list on desktop, mobile and inline navigation. Each row
has a small identity icon, a name, an optional unread count and a trailing current-space checkmark.
Recent spaces stay alphabetically ordered; **Browse all spaces** remains below the list, and
**New space** is the last item. New team and Create a new space end in the shared
`StudioDialogFooter` with the actions the Stop and Take over confirmations use: a quiet `ghost`
`form`-preset Cancel beside the `primary` `form`-preset action, so Cancel looks the same in every
dialog. Create a new space suggests the team on screen only where this person can add spaces.
On mobile, browsing all spaces replaces the navigation sheet’s root toolbar with one Spaces
header: Back, Search spaces, current-space settings and New space. Back restores the root
toolbar and its chat actions; the two scopes do not show competing search/plus controls.

Search expands into the same header when activated, temporarily hiding the tabs and revealing
the existing scope chips and full-page results. It starts in the team and accessible space shown
in the header, including on Home and personal settings. A retained space from another team is
excluded. Remove the space chip to search the team, then the team chip to search all teams.
Cmd/Ctrl+K opens or refocuses it; Escape returns
focus to Search. The shortcut yields to modal dialogs and already-handled editor shortcuts.
The header clears Electron's window controls once; interactive descendants are excluded from
the window drag region.

Search uses shared buttons, input typography, scope-chip surfaces and the native scope select.
Its CSS owns wrapping and result layout; shared controls own pointer sizing, focus, colors and
corners. Result metadata uses the same secondary text hierarchy as the rest of Studio.
On short phone viewports, the results title and count share a wrapping row and the heading
uses tighter vertical spacing. Scope controls retain their touch targets; the results area
scrolls to reveal recovery actions and keyboard-focused results when space is constrained.
When reading an older search result, keep **Return to latest** above the composer, reachable
without scrolling through the loaded history. It replaces the footer action and becomes
**New messages** only when messages have actually arrived. Returning moves keyboard focus to
the transcript, preserves the draft and retains the route back to the original search results.
Image attachments use the shared media dialog shell: a desktop card and an immersive
mobile surface with Close at the screen's top-right safe area. Its shared footer controls
stay outside the image transform. Mobile tools start visually hidden, overlay the bottom
edge on a single image tap, and reveal for keyboard focus or assistive activation. Keep
those controls in the accessibility order; do not use `aria-hidden` or `inert`. Image-region
Space/Enter toggles them, while a focused tool stays visible. No timer hides them, and their
visibility never resizes the image canvas. Desktop tools stay visible. Local pinch/double-tap
zoom and pan, Fit, Width, and
actual-size inspection do not move Close or the toolbar. Rotation preserves the inspected
source position within the image bounds. Text attachments keep the
editor shell with a fixed header/Close and scrollable content. Both preserve Escape/native
Back handling and restore focus to the attachment trigger.
Text files remain plain text; long files page without decoding the whole file into the DOM.

The desktop working-context header owns one continuous divider across the navigation,
open drawers and workspace. Keep it in both themes and across panel and search changes.
Active tabs meet that edge without adding a second horizontal line underneath it; tab
overflow fades affect only scrolling content, leaving the shared divider visible.

Keep account identity in the avatar menu. Personal settings should not repeat an email above
their categories. Team and space settings retain their scope because it identifies whose
configuration is being changed.

On the first `GET /me/profile`, a missing personal profile is initialized from the sign-in
provider's nonempty name, falling back to its username, plus its photo when supplied. Email
addresses are not turned into default public names. Initialization inserts without replacing an
existing row and rereads the saved result, so another tab's edit wins. Existing profiles,
including deliberately cleared fields, are never reseeded by login or provider changes.
Accounts with no supplied name keep an empty, editable Display name field.

Use `HumanAvatar` for human identities. A supplied photo takes precedence; otherwise show
initials on a muted color derived from the stable user ID. With no name, use the neutral
person icon. Color stays consistent through renaming and photo removal, and has a matching
light/dark palette. Do not derive initials from email addresses or generic labels such as
“You”. Chat, presence and member surfaces use the identity data their contracts supply;
some currently expose only a name and user ID, so those surfaces render the shared fallback
without a photo. Agent/Octo identities and shared-browser cursor colors retain their own
treatments.

Simple forms use `SettingsFormLayout`: a bounded reading width on the page surface, with
spacing between sections and outlines on individual controls. Profile, personal preferences,
team profile and space basics share this layout. Reserve cards for distinct collections, summaries,
warnings or other content that needs grouping; do not wrap an entire ordinary form in a
second rounded surface. The space name and appearance editors sit directly on this page
surface, with no enclosing `SettingsSurface`. Team and personal name/photo rows share
`SettingsIdentityRow`.

Explicit-save forms use `SettingsFormActions`: one quiet divider, a secondary Cancel action
and a primary Save action, with the same radius and touch targets. Save stays disabled for
unchanged, invalid or pending edits; Cancel restores saved values without writing. Space
name and space appearance remain separately saved sections. Enter submits the name form;
Escape resets its draft without dismissing the surrounding settings navigation. Personal
display names may be empty; team and space names remain required. Permissions remain
scope-specific: people edit their profile, owners/admins edit team identity, and writable
members edit space identity.

One-off operations use `SettingsActionRow`: one heading, one explanation and an action on
the page surface. At smaller widths the action moves below the explanation instead of
shrinking its label onto multiple lines. Managed defaults and device alert permissions use
this pattern. Notification categories use plain groups with quiet separators; invitation,
AI/voice and provider setup forms use the same field spacing as profile settings. Preserve
list cards and permission warnings where their boundary carries meaning.

Immediate on/off preferences use `Toggle`; use `layout="row"` for a full-width setting
with its label and description on the left and its switch aligned on the right. Choices
inside an explicit-save editor use checkboxes and apply only through Save. Secrets shares
the `SettingsFormActions` footer with the other editors, including mobile touch targets.

Notifications initially shows the current platform's delivery channel, four category
switches and the privacy preference. Other account-wide channels remain in a disclosure;
changing one switch updates only that category/channel. Device permission is displayed
separately from category preferences and is read without prompting on entry. Android
currently offers in-app preferences without a push-enrollment action; iPhone and browser
permission setup stays explicit. A failed setup must clear its pending status.

Use `Field` for persistent labels above controls. Connect `htmlFor` to the control's `id`;
text that only looks like a label is insufficient. Do not wrap secondary buttons inside a
label. Keep visible labels in automation, import and provider setup dialogs as well. Default labels are 13px medium-weight
secondary text; hints stay 12px muted text. A vertical layout provides an actual 8px gap
between label, control and helper text. Explicit extra-small fields keep a compact 6px gap.
The label should identify the field without relying on placeholder text; omit placeholders
that only repeat the label, such as “Add your name” under “Display name”.

`Input` and `Select` default to the medium form size: 16px text on narrow screens or coarse
pointers, and 14px on wider fine-pointer screens. Touch text stays 16px in landscape and on
tablets to avoid focus zoom. Controls have a 44px minimum height on narrow screens or coarse pointers, and
a 38px minimum height on wider fine-pointer screens. Explicit small/extra-small controls
retain their compact sizing, and unstyled inputs retain their host layout. Preserve the
existing thin outline, 12px default radius
and visible keyboard focus treatment. Profile's Save action follows the same 44px mobile
target and uses a compact 36px height on wider fine-pointer screens.

Browser tab selection also uses `Select`. Keep its native behavior when one-tap OS
selection is appropriate; `nativeTrigger` draws a compact count or icon within the
shared quiet 8px toolbar target (32px mouse, 44px touch), with a visible keyboard
focus ring. Give the select an accessible name and keep the full active page title
in its description. Wider browser panes show the small native text selector.

Use a small, consistent radius scale: 6px for compact search scope chips, 8px for utility icon controls, menu rows
and segmented options, 12px for navigation rows, form controls and profile actions, and 16px for cards, dialogs and
popovers. Human avatars remain circular; every AI's face and team identities use rounded
squares ([One rule for faces](Brand.md#one-rule-for-faces)). Do not turn every action into a pill.

Compact category navigation and single-choice settings share the same segmented selector
styles: a quiet group with 12px corners, 8px options and one filled selected option. Hover
changes text contrast without looking selected. Keyboard focus outlines the label using
React Aria’s focus-visible state; pointer clicks must not draw a second frame around the
whole option. Share these styles through `segmentedControlStyles` while preserving each
control’s meaning: category navigation uses `aria-current`, while mutually exclusive values
use a labelled radio group with one tab stop and arrow-key selection. `SegmentedControl` owns
that radio behavior; Appearance, Credits display options, Automation schedule/machine and
Invite access share it. Multi-select weekday chips keep `aria-pressed` instead.
Use checkboxes for Automation choices that remain drafts until Save, and say when they apply.
Keep category routes, immediate preference updates and explicit form saves independent.

In the personal profile form, keep the circular photo and Display name beside each other,
including on narrow screens. The photo is a labelled button with a pencil badge that opens
the image file picker; do not expose a separate image-URL editor. Show Remove photo only
when a photo exists. Uploads and removals remain previews until Save profile is pressed.

People and bots have an optional **About** field using `ProfileBioField`: a persistent label,
plain multiline text, a 500-character counter and a validation error for longer text. Count
Unicode code points consistently with the database. Save and clear it explicitly with the
profile. Bot **Style guidance** remains a separate field and keeps its existing runtime
meaning; a public bio must not become an instruction. Profile cards fetch current public
fields in the selected space and preserve saved empty values. They must not show email,
credentials or bot instructions, or reuse a previous account/person's response.

Compact category controls are at least 44 pixels tall. Shared menu items also use a 44-pixel
minimum for coarse pointers while preserving desktop density. Popovers scroll within their
available height, with a stable background and space for keyboard focus indicators.

Check settings with long labels, both themes, narrow and wide containers, and keyboard
navigation. In particular, verify nested destination selection, dismissal, and resizing
without losing focus or creating extra route visits.

## Your AI

Keep **Connections** and **Agents** as separate categories inside Your AI, using the same
responsive `SettingsShell` navigation as other settings. Connections choose what powers
new prompts; agents customize identity and instructions and may choose their own connection.
Opening an agent profile from a conversation selects Agents, so closing the editor returns
to its list. Switching categories keeps the connection and agent state mounted.

Use the shared `SettingsAddButton` for the **New agent** action, matching Connections.
Keep it visible even when no personal AI connection is saved. Agent profiles can
be created before connecting AI; the controller already accepts a null credential with an
explicit handle. Require that handle in the editor, leave the model unset, and explain whether
the profile will use managed AI or needs an AI connection before chatting. Do not present a
list of disabled providers when no personal connections exist.

On **Connections**, a newly saved hosted account comes with an agent. Select its
**@handle** to edit the Handle field and save how you mention it in chat. Choose a
unique handle for each role. Octo keeps its built-in handle. Use **New agent** on
the same account to add another role with its own handle and instructions. This
preselects that exact connection, even with multiple accounts from one provider.
Adding a second account here keeps your existing default. Choose **Make default**
on its row to change it.

### Default model

Leave the model on **Default** to follow the selected connection. Personal ChatGPT and
Codex logins default to `gpt-6.3-astra`, OpenAI API keys to `gpt-6.1-sol`, and Instafy AI
to `gpt-6-luna`. Choose a specific model to keep that choice for the agent.
Inheriting Astra leaves the usual reasoning options in place.

### Persistent reasoning

In **Your AI → Agents**, choose a personal OpenAI API key or ChatGPT login for the agent.
Select `gpt-6.3-astra` explicitly, then **Persistent** under **Reasoning**. The account must
have access to Astra. Leaving the agent on the default connection or model keeps the
usual reasoning options. Changing the connection or changing away from Astra clears the opt-in.

On a direct chat turn, Persistent asks Codex to keep working and verifying its results until
the task is complete. **Stop** ends the run. The job allows at most 50 model requests,
including routing and retries. The provider determines the price or plan usage of each
request. The limit applies separately to each job and sets no dollar ceiling. Operators
and users who need a currency limit should also set one with their provider where supported.

A backup connection never inherits the setting, even another OpenAI login. Instafy AI,
local engines, browser and device-grant turns, scheduled work and delegated jobs keep
their existing behavior. Runtime deadlines and lease loss still end work. Saving and
reopening a conversation works independently of this setting.

### Connections

After the controller confirms its capabilities, show Instafy AI as the first connection row with
the canonical Octo mark, its allowance and the same Default badge or Make default action
as saved providers. Selecting it clears the default credential without deleting any saved
connection. Keep quota exhaustion or service unavailability distinct from the chosen default:
Instafy AI is available or not whichever connection is the default, and when it cannot run turns
the row says why in plain words (today's prompts are used and when more come, the server is not
set up to run it, or it cannot be reached). Make default is offered while it can run turns or only
today's prompts are used.

Chat and Connections check the allowance again when the person returns, after a run starts
on the included plan and at the controller's next available time. If another tab used the last
prompt before Send, the chat keeps the draft and its images for the person to send again.
The text of an image send stays editable alongside its images until the controller answers.
Only an unchanged draft clears on acceptance. An uncertain delivery keeps its uploaded
images on the original message. When a full-width artifact hides chat, the composer shows
the next available time in place of the transcript notice.

When Instafy AI is available and the controller confirms there have been no personal
connections, **Use ChatGPT as my default AI** starts checked in ChatGPT setup from
Connections or chat. Uncheck it to keep Instafy AI. The choice applies to new prompts
in every space that follows the account default. An agent with its own connection keeps it.
Desktop login, importing a ChatGPT login and device sign-in all honor the choice. Device
sign-in waits for verification before switching. If the switch cannot be confirmed, check
the Default badge and choose **Make default** on the saved login if needed.

Adding an API key in Connections, creating an agent or signing in again does not opt into
this behavior. The first-login offer stays off for accounts with earlier connections, even
removed ones. Older controllers keep the previous setup behavior. Connecting explicitly
from chat can still select a personal AI when there is no personal default.

Controllers without managed AI show "Unavailable on this server" without a Default badge,
quota or switch action. An unresolved or failed capability check must not be presented as
confirmed unavailability. Reserve the separate status summary for loading, errors or a saved
account that needs to be selected as default.

Each saved, live connection has **Rename** (Rename… in its menu on a narrow screen), which turns
its name into a text field with Save and Cancel: Enter saves and Escape cancels, except while an
input method is composing, and a name the rules below refuse is not sent but says why under the
field. Instafy AI's row has none. The person's agents on that connection whose display name still
reads exactly as the old name take the new one; an agent named by hand keeps its name, and no handle
changes, since people mention agents by them (`PATCH /me/credentials/:id`).

A new ChatGPT sign-in is named "ChatGPT", or the lowest free number ("ChatGPT 2", then "ChatGPT 3")
while a live connection or an agent of the person's that is not deleted is named that, so two plans
read apart. A device sign-in takes no typed name: its name is that, or the one it replaces below.
The row of any ChatGPT or Codex login, an imported one too, has **Sign in again** (Sign in again… in
its menu), which opens the ChatGPT step to replace it with the device sign-in alone, with no
Desktop import, auth.json or name there; **Reconnect**, which uploads an auth.json in its place,
stays, as below. The sign-in says which one it replaces (`replacesCredentialId`), and the controller
settles it when the sign-in finishes, in the transaction that saves it. When both name a ChatGPT
account and it is the same (the new one's from its tokens, the old one's from its metadata or, for
one saved before sign-ins stored it, from its own saved auth.json), the new sign-in replaces it in
place: it keeps the name, whether it is the default and its agents, and the old one is retired as
a revoke retires one; Studio says "Signed in again.". Of another account, or when either account
cannot be read, it is added as a new connection with the numbered name and an agent of its own,
and the old one stays, which Studio says. One whose old sign-in was removed meanwhile, such as by a
second Sign in again of the same row, is a new sign-in like any other. Studio retires nothing on
this path, takes the default for none of these, and only reports the new sign-in's test: closing the
dialog before the sign-in finishes cancels it, and one that finishes after Studio has gone is
settled all the same. A dialog that comes back after the code has expired, as on a phone that froze
its page, asks the controller before it says the code timed out, so a sign-in approved meanwhile
still finishes there. Every device sign-in stores its ChatGPT account in its metadata, which the
row's account hint shows.

**Reconnect** is on every ChatGPT sign-in's row (Reconnect auth.json… in its menu). The upload says
which sign-in it replaces too (`replacesCredentialId` on `POST /me/credentials/codex`), and the
controller settles it in the transaction that saves it. Of the same ChatGPT account (the upload's
from its `tokens.account_id`, else from its ID token), it replaces the sign-in in place: it keeps
whether it is the default, its agents and their backups, no agent is made for it, and the old one
is retired as a revoke retires one; Studio retires nothing and says "Credential reconnected.". Of
another account, or when either account cannot be read (a file that holds an API key is of none),
the controller saves it as a new connection with an agent of its own and says which, and a
controller from before this does the same and says nothing. Studio then retires the old one itself,
as Reconnect always did, which moves the old one's agents to the default and clears their backups,
and its toast says so: "Credential reconnected. Agents pinned to the old one now use the default.
Their backups were cleared.", or "Credential reconnected with a different ChatGPT account. …" when
that is why. A row that is no longer one of the person's live ChatGPT sign-ins, such as one removed
in another tab, is none to replace: the controller saves nothing (422 `credential_replace_unknown`),
and Studio shows its sentence, retires nothing and reloads the list.

**Replace** is on every API key's row. Its dialog names the key it replaces, says what the new one
keeps and suggests the name it takes unless another is typed, and Back returns to the row. The new
key is saved beside the old one, not as the default and with no agent of its own (`makeAgent: false`
on `POST /me/credentials/codex`), until it passes its test. Studio then makes it the default if the
old one is, and removes the old one by naming the new one (`replacementId` on
`DELETE /me/credentials/:id`): in the transaction that retires the old key, the controller gives the
new one its agents, every backup entry that names it and, if it is still that, its place as the
default. Both have to be live connections of the person's, two different ones of the same kind and
provider, else it answers 400 and changes nothing. While that cannot be done the old key stays and
its agents use it, which the toast says with **Try again**: removing the old key by hand would move
them to the default. A controller from before this ignores both fields, so the new key gets an agent
of its own and the old one's agents move to the default without their backups, which the toast says.

A new key that fails its test leaves nothing behind: Studio removes the connection, and then the
agent that was made with it.

Removing a connection asks first. The question says that the agents that use it switch to the
default AI, or to Instafy AI when it is the default itself, and lose their backups, and that work
running on it will fail.

An imported or uploaded login is the one Codex goes on using on the computer it came from, and
either of the two can stop working when the other renews it. Reconnect uploads that shared login
again, while Sign in again gives Instafy a sign-in of its own, so the row of a login that no longer
works says to sign in again.

When saved connections share a name, the agent editor and the default connection
picker put a short account hint first so it stays visible on narrow screens.
If the account is missing or shared, they use a short connection id, falling back
to a number when those also match. They show the login method when it differs.
An unavailable selection stays unavailable until the person chooses a connection.

An API key that replaces a connection, and Reconnect, keep its name unless the person types another
or that name breaks the rules, and then take the name the path gives a new connection ("OpenAI",
"Browser upload"). Studio checks every name by the controller's rules before it sends one
(`utils/credentialLabelRules.ts`, which `credential_label_fixtures.json` pins to the controller's
copy), and the controller's credential routes save a name only when it is 1 to 60 characters, counted
as code points, on one line, with no control, text-direction or other invisible characters (joiners,
non-joiners, variation selectors and the tags of an emoji flag such as Scotland's excepted) and no
email address, whoever types it: the agent made for a connection goes by its name, and teammates see
that agent.

In Instafy Desktop on macOS, Connections shows **Claude Code on this computer** when
`CLAUDE_CODE_LANE_USER_IDS` covers the viewer and the space reports `claudeCodeLane`.
It appears after saved connections. Claude Code runs locally for agents whose owner chooses it
([Local-engine turns](Local-Engine-Turns.md)). It has no Make default action and stays out of
the hosted connection chooser.

Setting it up takes one press. Before anything has looked for Claude Code on this computer, the row
reads "Not set up yet. Choose Use Claude Code on this computer to find the claude program and allow
your agents to use it.", and never that Claude Code was not found. To a person who has a login it
reads "Off on this computer. Choose Use Claude Code on this computer to find the claude program and
allow your agents to use it.": they set it up once, and turned it off here, are asked for consent
again or are on another computer. **Use Claude Code on this computer** then looks for it as **Find**
does and, with a copy Desktop can use, goes straight on to Desktop's consent dialog. When that
search turns up nothing, or only a copy Desktop won't use, nothing is asked: the row gives Desktop's
reason, such as "Instafy Desktop didn't find Claude Code. Install it, or Locate the claude
program.", with "Find and Locate… are under Manage." below it.
After a search that turned up nothing, the button looks again when pressed. While Desktop names a
copy it won't use, the button waits. Under Manage, a login's **Set up on this computer** and **Add a
login** look first and wait the same way. Once a copy is found, the row reads "Claude Code found.
Allow your agents to use it here." and the button opens the dialog at once. The program in use until
Turn off, or until Desktop asks for consent again, still counts as found while Desktop can use it, so
nobody looks for it or locates it again (after Turn off, until Desktop quits).

Under **Manage**, the person can see the local program path ("Not looked for yet" before any Find
or Locate), turn Claude Code off or manage logins. **Find** searches the login shell and usual
install folders. **Locate…** opens a file picker. While Claude Code is on, Manage shows the active
path. A separate line shows
what Find or Locate… found, such as "Also found at …" with "Choose Use Claude Code on
this computer to use it instead." or why Desktop won't use that copy; "Find didn't turn up any other
copy, so this one stays in use."; or, when the settings in use no longer pass and Find read ones
that do, "Find read new settings from your login shell that Instafy Desktop can use with this copy.
Choose Use Claude Code on this computer to use them." That last line also shows for a copy the
person located because their login shell's `claude` is an alias or a function, as long as Find turns
up no other copy (a copy in the usual install folders shows as "Also found at …" instead, or with
why Desktop won't use it). It never shows after a Find whose login shell gave no answer, such as one
that timed out, and once the new settings are confirmed the second line again reads "Find didn't
turn up any other copy, so this one stays in use." **Use Claude Code on this computer** appears
for a new copy or new settings Desktop can use, and confirms them through the consent dialog.
A login-shell setting Desktop can't use is named, and Use Claude Code on this computer
refuses it without asking: "Your login shell sets CLAUDE_CONFIG_DIR to something Instafy Desktop
can't use. It must be the full path of a folder that only you can change. Fix it, then choose
Find." (for `NODE_EXTRA_CA_CERTS`, "of a file"). Turning it off leaves the agents' choice of Claude
Code as it is: their turns wait for a computer where it is on. After an action Desktop refused, such
as a change the person kept from being made with **Keep working** while a turn ran, the row reads
the status again, so it never shows that change as made. Its sign-in line says "Runs on your own Claude plan, under
Anthropic's current terms." only when this computer's Claude Code reports a Claude plan sign-in, and
otherwise "Uses your own Claude Code sign-in, under Anthropic's current terms."; nothing on the row
says included, free or unlimited, or mentions credits.

The collapsed row reports a single status. Once Claude Code is on and this computer runs no space,
it reads "Start this space on this computer to check it here." with **Start**, which starts the
space open in Studio on this computer as a waiting turn's Start does and reports how that went the
same way. With no space open, the sentence shows without the action. A working program with a
signed-out login shows how
to sign in. With multiple local logins, it shows the number ready. **Manage** gives each login's
status and actions. Until this computer has checked a login, a one-time note reads "If you've never
run claude on this computer, run it in a terminal once and sign in." with **Got it**. It is a tip
for a person who has never run Claude Code, and never says they are not signed in.
The web, phones and Desktop on other systems omit this local management row.

When Claude Code is enabled, a single login shows its agent handles and **New agent**
on the connection row. With several logins, open **Manage** and use those actions
under the login you want. Creating an agent there preselects that login.

**Manage** lists the person's **Claude Code logins**
([Local-engine turns](Local-Engine-Turns.md) 11.19): each a Claude Code folder they signed in to
themselves with Claude Code's own `/login`, one subscription each. **Use Claude Code on this
computer** sets up the login the person has, as after Turn off, when Desktop asks for consent again
or on another computer. With several, a **Login** choice above it says which one, since each
computer may have its own. It starts from the one in use here until Turn off, or from their first.
The button makes a login, named "Claude Code", only for a person who has none; when Studio can't
load their logins it says so and asks nothing. The first login set up on a computer gets the folder
the login shell's `CLAUDE_CONFIG_DIR` names or Claude Code's usual folder, and one that was set up
here until Turn off, or until Desktop asked for consent again, the folder it had. Each login shows
its name, its folder on this computer ("Claude Code's usual folder" for the usual one) and what this
computer's runtime says of it: "Ready.", "Not signed in yet. In a terminal, run claude with
CLAUDE_CONFIG_DIR set to this folder and sign in with /login." ("run claude and sign in with /login"
for the usual folder), "Reached its Claude plan's limit. Ready again at {time}.", or the row's own
sentence for the program. The limit shows also while only the controller holds the login for it, as
after Instafy Desktop restarted, since no turn runs on it before then on any computer. Beside it,
**Try now** is for a plan that has room again before that, as after an upgrade or once the folder is
signed in to another account: it reads "If this login works again, such as after an upgrade, try it
now. Its waiting turns will run, and any that still reach the limit will stop and have to be sent
again." The button reads "Trying…" until this computer, which can hold the login itself, has let go
of it, a few seconds. When a turn reaches the limit again in the first 30 s or so, the row says "It
was still at its limit when tried. Any other waiting turns run once it resets." Where this computer
has not let go by then, it says "This computer hasn't tried it yet. It does once its current work
ends, or when Instafy Desktop restarts." With one login set up here, the connection row says the
limit and offers Try now too. A login the person added on another computer shows "Not set up on this
computer" with **Set up on this computer**. **Add a login** opens a small form, a name (1-60
characters, unique among the person's logins) and the folder (Claude Code's usual folder, or **Choose
a folder…**, Desktop's native picker), and then Desktop's consent dialog for that login, which names
it, its folder, the program and the login-shell values. Desktop refuses a folder another login on
this computer already uses. While Claude Code is off here, a person who has a login can still add a
new one for this computer: the form then asks for its name alone. Each login has **Rename**, **Remove
from this computer**, which removes its consent here and leaves it on other computers, and
**Delete**, which removes it everywhere after "Agents that use it switch to your first login." A
person has at most 10 logins; the row says so in place of Add a login once they have them. Removing
the last login on this computer turns Claude Code off here, as **Turn off** does. The row never shows
a login's folder anywhere but on its own computer, and never shows another person's logins.

Show the supported sign-in methods under **Connect an account**. After the first saved login,
collapse the list under **Connect another account**. The page and connection chooser share
`CredentialsConnectionChoices`. Selecting a row opens its setup directly. Back or Close returns
to the same page.

On computers, the ChatGPT or Codex step offers **Import auth.json** alongside login and explains
that Instafy stores the imported login with the person's account on this server for hosted runs,
and that Codex keeps using the same login, so either one may need signing in again.
For a first import, find the optional label in **Advanced options**. When adding another
ChatGPT login, the label appears beside the import action so you can distinguish the accounts.
Choose a name you can share, as teammates may see it on the new agent.
Desktop can also import the detected local login
through its native bridge. Phones offer device-code login and **Set up on your computer**.
**Sign in again** offers device-code login alone, on the row of an imported login too.
Both the link and device code have a **Copy** button. If the browser blocks copying, the card
selects the value when possible and shows how to copy it by keyboard or touch. **Selected** means
you still need to copy it. **Copied** means the browser reported a successful copy.

Provider selection alone never creates a credential or changes the default. Existing connection
verification, default selection and replacement behavior remain owned by `useCredentialsConnectFlow`.

## Team identity

The space segment of the organization/space breadcrumb uses `SpaceIdentity`, including
the saved picture, icon and color, on both desktop and mobile. It follows confirmed appearance saves
and falls back to the chosen emoji, then initials, when a picture is removed or unavailable. Draft choices remain confined to the editor until
saved; a missing current space shows the Choose space prompt without a stale identity.

People, bots, teams and spaces share `IdentityPhotoButton`: a labeled photo button with a pencil
badge opens the native file picker. Its `shape` follows the picture it wraps: people stay circular
(`circle`), bots, like every AI, wear the AI tile (`aiTile`), and team/space pictures use rounded
squares (`square`), so the hover fill and focus ring never show past the picture's corners.
Removing a space picture preserves its fallback icon and color. Space uploads are
previewed locally until Save appearance; Cancel discards the draft. Team uploads follow the
same draft behavior: name, picture and color save together through Save profile. Cancel
restores the latest saved identity, including updates received while editing. Uploads are
validated before preview, and a failed metadata save can retry its uploaded URL.

Team and space uploads accept PNG, JPEG and WebP up to 2 MB. They use the public
`identity-images` Supabase Storage bucket with immutable random filenames; these pictures
are public display assets, not private workspace files. Only owners/admins upload team
pictures. Space owners, builders and inherited writable team members can upload space
pictures. The controller rechecks metadata write access, validates picture URLs and returns
`projectAvatarUrl` in space summaries; omission preserves it and null removes it. Network
URLs are persisted, while local preview blobs never enter workspace metadata.

Apply `20260915100000_identity_images.sql` before enabling picture writes. It adds the space
image field and provisions the bucket's size/MIME limits and upload/delete policies. For a
controller-only database without Supabase Storage, metadata migration still succeeds with
an explicit notice; install Storage and rerun that migration to enable uploads. HTTPS
image URLs remain supported. HTTP image URLs are allowed only under the configured Supabase
public identity-image storage origin, so local/self-hosted previews work without relaxing
external image URL validation.

Right-click a team icon in the desktop organization rail for Team overview, Team settings
and Members. Shift+F10 or the keyboard menu key opens the same anchored menu; Escape
dismisses it and returns focus to the icon. Actions target the clicked team, including
teams with no spaces, without first switching the active space. The mobile header's team
menu remains the visible touch entry point.

Team profile settings and new-team onboarding offer a shared color alongside the name and
picture. Use `OrgIdentity` for team avatars and `TeamAccentPicker` for the fixed palette:
neutral, blue, violet, pink, red, orange, green and teal. A picture takes precedence over
initials. In the header,
keep color on the identity itself, without a second tinted tile around the avatar. Search
scope chips use the same neutral surface for teams and spaces. These colors adapt to light
and dark mode. The mobile context and navigation rows share one neutral surface,
separated from the page by a single divider. Keep workspace surfaces, primary actions
and notification counts on their existing semantic colors.

In linked desktop navigation, the selected Home or team icon, inner sidebar and header
form one flat neutral surface. Keep the outer organization rail a distinct darker shade
in both themes so the curved connection stays visible. Keep identity color on the avatar. Surface
values belong to `StudioContextLayout.css`, and notification badge rings inherit the
surface beneath them. When the rail stands alone, a subtle background indicates selection.
Forced colors use a system outline. Keep keyboard focus distinct in both layouts.
All views retain the same desktop content frame with a 1px divider and 14px top-left
corner, with the vertical divider beginning below the curve. Its horizontal location
follows the visible navigation width (15rem expanded, 17rem at viewports of at least 1280px;
64px collapsed, 0px hidden) after
the 64px organization rail. Mobile does not use this desktop frame.

Content and toolbar boundaries have one owner:

- The shell owns the content frame, including its curved corner. Pages and
  unavailable/empty states inside it remain flat, without a second outline.
- Page content, docked panes and Search use the same working-surface fill.
  Navigation uses its separate neutral surface; do not use a page fill to
  communicate selection or loading state.
- A toolbar can own one bottom divider above the content it controls, especially
  when that content scrolls independently. The content below must not also add
  a top border at that same boundary.
- Rows of controls belonging to one toolbar use spacing and alignment instead
  of an internal rule. Separate panes, repeated list rows, diff-file headers and
  diff hunks can retain meaningful dividers.
- The controls at the foot of the organization rail and the expanded sidebar have
  no rule above them: the team list and **Recent chats** fade out there instead.
  On desktop the sidebar's space tools share the composer's bottom edge, 8px from
  the bottom of the window.
- In the desktop sidebar, **Recent chats** and **Space chats** show a lock for
  private chats loaded in the current space. Open chats also show unsent drafts
  and replies in progress. These cues stay with the current account and space.
- A Browser or site preview that fills the desktop view ends 8px above the
  composer. In dark mode the canvas color surrounds the composer there, so an
  empty page ends without an edge.
- Embedded diff previews are flat. Standalone previews can own a single frame;
  nested preview components must use their embedded presentation.
- Inline content surfaces do not need elevation shadows. Reserve surface
  shadows for overlapping menus, popovers and dialogs. Selection uses a fill,
  text/icon treatment and an accessible focus indicator.

Use the neutral divider and panel helpers in `theme/darkSurfaces.ts`; do not
substitute slate-ramp borders or unrelated dark fills on one page. These rules
describe container boundaries, not input outlines or semantic warning borders.

Browser connection feedback follows the same rules. `BrowserSessionRecovery` owns
the shared surface, typography and inline actions for expanded and compact recovery;
the browser modal still owns connection state, permissions and retry/takeover callbacks.
Compact recovery sizes to its content so long workspace names and touch-sized actions
remain visible. Expanded recovery scrolls within the available browser pane on short
screens. Keep normal Off states neutral and show technical failure details only when
runtime debugging is enabled. The reconnect indicator uses the shared surface and
loading status above the retained page. It must not clear the page or add another
connection sentence.

`/tests/fixtures/browser-recovery/index.html` mounts the real browser modal with inert
controller and viewer boundaries. It covers reconnecting, disconnected and runtime-limit
states, compact/expanded layouts, long blocker names and busy actions in both themes.
The fixture verifies presentation and callback wiring, not a live remote browser.

The touch-only remote keyboard uses `Input` with 12px corners, an 8px quiet
`IconButton` to close, and an 8px gap inside a 16px floating `Surface`. Keep its
native input ref and synchronous opening-tap focus: styling must not defer focus
or replace the input during composition. Mouse users keep the hardware-keyboard
path. Compact opening cards and Personal Browser status use `Surface`,
`LoadingStatus` and `InlineNotice`; the central card owns detailed feedback while
the toolbar keeps a terse state. Retry uses the shared pending button state.
`/tests/fixtures/browser-keyboard-status/index.html` covers these production
controls with inert service boundaries, including narrow layouts, long errors,
retrying, input composition and touch-tablet text size in both themes. Viewport
resize checks simulate available space; they do not prove a physical OS keyboard.

On macOS Desktop, the outer organization rail reaches the top of the window and
widens from 64px to a 92px cap around the native window controls. The cap's shoulder
and its inward turn at the window's top edge use the workspace's shared 14px corner
radius. The shoulder returns to the rail's normal width beside the first navigation
row. Center the traffic lights in the 52px desktop header and leave 16px between the
cap's straight edge and the first interactive header control, beyond the shell's
80px drag corner.

Mobile breadcrumb pickers keep a 48px tap target, but hover, open-menu and keyboard-focus
feedback follows a compact 32px shape around the content. Give text pickers 8px horizontal
padding so the highlight has breathing room beside the label as well as above and below it.

Color choices have 44px targets, native radio keyboard behavior and a selected border, so
selection does not depend on hue alone. The selector preview reflects unsaved name and color
edits. Save profile persists those changes together with the picture.
Only owners and admins can update team identity. Personal and existing teams without a
chosen accent use neutral styling.

The controller accepts optional `accentColor` on organization creation and profile updates,
and returns it in organization summaries. Omitted updates preserve the value; explicit
`null` clears it. Idempotent creation preserves an existing organization's saved color.
Apply the additive `20260914180000_org_accent.sql` migration before enabling color writes.
Older clients remain compatible and organization reads tolerate an unmigrated database;
the database and controller both reject values outside the palette.

## Bot profiles

Bot creation and editing use the same `SettingsIdentityRow`, persistent fields and
`SettingsFormActions` as personal profiles: picture beside Display name, the **Face** row
for a bot without a picture, then Handle and About. Keep provider, credential, model and
Style guidance in a separate Bot behavior section. Changing a public profile must not pin or
change inherited runtime defaults. While an agent follows the default connection, show
**Use this connection for Octo** or **Use this connection for this agent** next to its credential.
Choosing it pins the displayed login in the draft and reveals Backups. The pin takes effect on Save.
While Instafy AI is the default and a connection is saved, an agent with no AI of its own follows
Instafy AI, not the connection its picker shows: the hint reads "Following Instafy AI, your
default.", Octo's header "Powered by Instafy AI." and Model shows Instafy AI's model. The same
button gives the agent that connection.

For a person `CLAUDE_CODE_LANE_USER_IDS` covers (the open space's runtime status carries
`claudeCodeLane`), the Provider choice of every agent, @octo included, also offers **Claude Code**
after the providers of their connections ([Local-engine turns](Local-Engine-Turns.md)), and
Instafy AI when the server offers it and they have no connection. When Claude Code is the only
option, show **No AI selected** until the person chooses it and explain how to choose it.
An agent that already uses Claude Code shows it whatever the status says. With Claude Code chosen,
the editor hides the credential and model. It says
"Runs on your own Claude Code, on your computer. Its turns wait while your computer is off.", and,
in Instafy Desktop on a computer where Claude Code isn't set up, "Claude Code isn't set up on this
computer yet. Set it up in Connections, under Claude Code on this computer." Saving sends
`provider: "claude-code"` and nothing about a credential or model; going back sends the chosen
connection, or no credential for Instafy AI. The agents list names the AI after the agent's name
("Reviewer · Claude Code"), and so does the chat's participants drawer, in place of the model and
reasoning.

The agent can be saved before Claude Code is ready. With no logins, **Show setup steps** explains
how to enable Claude Code and start the space on Desktop. If the selected login is signed out,
show the name of the user's computer only when the controller reports it for that login: "this
computer" in Instafy Desktop on that computer, and never "Instafy Desktop", which names the app. A
ready login on another computer takes precedence. When no Mac is running the space with the saved
login, a phone, the web and Instafy Desktop on Windows or Linux, which can't run Claude Code, say to
start it in Instafy Desktop on the Mac. To add the existing login to that Mac, open
**Your AI → Connections → Claude Code on this computer → Manage → Set up on this computer**.
A pending list is distinct from an empty one.

With Claude Code chosen and more than one Claude Code login, the editor also shows a **Login**
choice: the person's logins by name, the oldest marked "(first login)", which an agent that names
none uses. Saving sends `claudeCodeLoginId`. The agents list then reads "Reviewer · Claude Code
(Work)".

**Backups** ([Local-engine turns](Local-Engine-Turns.md) 11.20). Under the AI choice, an agent whose
AI is one of the person's connections or Claude Code shows a Backups list: more of the person's own
connections and Claude Code logins, in order, up to 8. Once the AI an agent uses reaches its plan's
limit, its next turns use the first backup with room, and they go back to the first AI once its
limit resets. **Add a backup** offers the person's connections and logins that are not the agent's
AI or already listed, each by its label (a connection's as Connections shows it, a login's by its
name), and each row has Move up, Move down and Remove. The list hides for Instafy AI and for an
agent left on the person's default, since those have no AI of their own to back up, and switching
to either clears it. Saving sends `backupAis` with the whole list in order. The agents list adds the
count after the AI ("Reviewer · ChatGPT · 2 backups"). A turn's reply shows its owner which sign-in
ran it once they have more than one ("Ran on Work ChatGPT", "Ran on Personal, a backup"), and a
turn that stopped at a plan's limit says which one the agent's next turns use and offers Try again.
Nobody else sees which sign-in ran a turn.

The private composer preview uses the owner's agent list and the draft's attachments.
For a missing or limited primary it shows the eligible backup, if any. An image skips
local login backups. An agent whose healthy primary cannot accept the attachment
needs a change of AI or the attachment removed. With several limited accounts, the
time shown is when to check again. Dispatch checks the current limits and the turn's
permissions at send time. Account labels in this preview stay out of the message.

Bot pictures use the shared PNG/JPEG/WebP validation and 2 MB limit. Native file selection
creates a local preview; Save profile uploads and then saves the URL. Cancel discards the
draft, removing a picture gives the bot a hatchling again (the face in the **Face** row,
which comes back once the picture is gone), and failed metadata saves reuse the uploaded
picture on retry. Removing Octo's picture resets its seed to its id, so Octo keeps its own
tile. Disable editing and dismissal during a save. Reset drafts on account changes and do not
save a completed upload into a different account's bot. `AgentAvatar` renders the same saved
or draft identity in the editor and bot list as the AI tile
([One rule for faces](Brand.md#one-rule-for-faces)): Octo's own tile, the bot's picture, or
its hatchling, which also stands in for a picture that fails to load.

A bot without a picture wears one of Octo's eight hatchlings
([Octo's hatchlings](Brand.md#octos-hatchlings)), chosen in the **Face** row: eight native
radios named for their poses (Hooray to Swim), each a 44px target around a 32px face, with a
selected border on the tile's corners and arrow keys between them; eight in a row from `sm`,
two rows of four on phones. The row is hidden while the bot has a picture and never shown for
Octo. A new bot starts on the face its owner's picture-less bots wear least, counting down
from 8, and Create agent (Save profile when editing) sends the face as the `avatarSeed`
`hatchling:<n>`. An edit sends it only when it changed, so an existing bot keeps its seed, and
the face that seed hashes to, until its owner picks a different one. Removing a picture moves
focus to the face the bot now wears in the **Face** row, or for Octo to its picture button.
The controller ignores `avatarSeed` when it creates a bot from a connection without a handle,
so the editor then saves the picture or face in a follow-up update; if that update fails, the
bot still exists and the status says its picture or face did not save.

Apply `20260915110000_agent_identity_images.sql` after the identity-image migration. Bot
uploads use `agents/<owner-user-id>/<random-uuid>.<extension>` in the public `identity-images`
bucket, which also permits uploading before a new bot has an ID. Only that user can upload
or delete objects in their directory; overwrite is not allowed. The existing controller
checks bot ownership when saving `avatarSeed`. On a create with a handle, or an update, it
accepts only a picture (an `http(s)` URL,
a `/` path or a `data:image/` URI) or exactly `hatchling:1` to `hatchling:8`, which Octo
never takes; an update may also send the bot's own id or its unchanged saved seed, and any
other value is rejected with a 400. A missing or blank seed keeps the saved one (on create,
the bot's id).
Existing saved image URLs remain readable, but the editor uses the native file picker rather
than an image-URL field.


Docked side panels use `DrawerHeader frame="rail"`: a 48px row with 16px horizontal
insets and a 16px semibold title. Keep path details and filters below that row so the
heading starts immediately below the shared desktop header. Loading fallbacks use the same frame.
Files keeps New file visible and groups New folder, Refresh and Collapse all under More;
the path has its own row. On desktop, folder rows expand in place and a separate
**Open folder** arrow enters the folder. On mobile the folder row itself enters it;
there is no second folder action. Back from a file keeps the list mounted so its folder,
filter and scroll position survive. File navigation retains unfinished edits (including
empty drafts); only an explicit reload requests replacement.
Opening a file shows the viewer immediately, including on mobile. Failed reads keep
Back and Retry available in the viewer instead of leaving the error behind the file list.

The file viewer uses a pencil for **Edit**, an eye for **Preview**, and **Source** for
read-only Markdown. These are content-sized shared controls, with no fixed-width override.
Preview and non-text viewers omit editor history actions. On mobile, Undo/Redo and the
legacy **Save draft** action live in **File editing actions**, keeping the filename and
main save action visible. Desktop editing exposes the labelled save actions directly.
Save draft writes to the workspace without creating a version; Save version also commits
and syncs that file. Versioned origins keep their single Save action. The footer reports
unsaved changes, saving and saved state; read-only viewers offer no save actions.
Viewer toolbar actions use the shared button tones and flat elevation.
The viewer footer keeps save status and size on one compact row. A quiet inline
**Details** action opens the full size, modified timestamp and MIME type in a shared
popover; unknown values are omitted. Status stays visible and can wrap when needed.
Use shared caption text and pointer-aware buttons, with the same 16px horizontal
inset as the header. The footer owns one top divider, without a separate surface
or shadow; only the floating details popover has elevation.

File viewers, diff-file headers and the All changes summary use `ContentHeader`.
These are content headings below the page navigation: 14px medium primary text,
12px regular muted supporting text, and a 16px muted decorative icon. They share
16px horizontal insets and 8px between the title, controls and individual actions.
This leaves 4px of clearance beyond the shared focus ring, which extends 4px outside
the focused button. Composed controls such as Undo/Redo participate directly in the
header's action layout instead of adding a tighter internal gap.
File toolbar controls use the shared Button/IconButton 8px corner radius. Back,
Edit/Preview and More are quiet actions, with no permanent fill or border. Save is
quiet when clean and primary blue for unsaved edits or known changes awaiting a
version, retaining its primary treatment while saving. Unknown legacy version
status stays quiet but actionable. A clean Save remains focusable and aria-disabled
so completing a keyboard save does not drop focus. Keep these states in the shared
button variants rather than local color, shape or padding overrides.
Default headers use 8px vertical padding; repeated diff-file headers use the compact
6px preset without changing their typography. Both retain the shared pointer-aware
button targets. Compact diff headers can use the subtle surface preset to distinguish
each file from its code; the header owns one bottom divider and no enclosing shadow.
Long filenames truncate while controls remain visible. Crowded controls wrap onto a
second row instead of squeezing the filename and supporting text; this follows the
available panel width, independently of the viewport or pointer. These content headings
use a plain container, not a page-banner landmark. File code remains monospace
with semantic diff colors. Keep titles, icon colors and padding out of consumer overrides.
In the mobile selected-diff sheet, Previous/Next use shared icon buttons with explicit
accessible names so navigation, Close, Open file and Refresh fit in one action row even
at 320px. Desktop keeps the labelled inline actions.

The path row and header use the shared spacing described above. Desktop layout follows Studio's 900px breakpoint; touch targets
grow independently for coarse pointers. Navigation selection uses a flat fill with a
separate keyboard-focus ring. Changes uses the shared segmented selector for Files/All
changes. Participants is an overlay, so it keeps its shadow while model/reasoning actions
have 44px targets on narrow screens and coarse pointers.
