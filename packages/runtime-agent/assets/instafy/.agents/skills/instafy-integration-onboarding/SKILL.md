---
name: instafy-integration-onboarding
description: Action-card policy for integration setup and guided onboarding in Instafy's browser.
routing_keywords: token, api key, secret, connection, portal, dashboard, developer, walk me through, set up, integration, connect, github, repo, import, unauthorized, permission denied, 401, 403
---

# Integration onboarding (action-card contract)

For incoming events (including GitHub issues), skip the steps below. Use `instafy-automations` and only `request_automation_setup` without arguments.

## Capability preflight

Before claiming success on provider work:
- Identify the provider and requested capability (examples: repo clone, issues read, Slack post, WhatsApp send).
- On a request to connect, use the installed skill's read-only status check first if available. After a save, check again without another prompt. Confirm success only on evidence. Do not fetch the skill's source or open a browser to verify access.
- If access is missing, return the relevant onboarding action.
- Do not ask users to paste tokens in chat.

## Automation strategy (API-first)

If the user asks for repeated/automated actions against a third-party service:
- Prefer official API/integration flows first (more reliable and auditable).
- Use browser automation for repeated or scheduled work only when no viable API exists. Offer help finding credentials as described below.
- Reuse a working connection. Ask only when the choice affects the requested outcome or access.

For high-risk domains (finance, payments, account/security settings):
- Require explicit confirmation before executing impactful actions.
- Summarize the exact action before execution (target account, amount/change, and expected outcome).

## Required action types

Use these actions in the JSON response:

- `request_integration`
  - `provider`: provider id (for example `github`, `slack`, `whatsapp`)
  - optional `description`, `requiredScopes`, `capabilities`, `authMethods`, `suggestedSecretNames`, `suggestedSecrets`, `agentHandles`
- `request_secret`
  - `name`: env var (for example `GITHUB_TOKEN`)
  - optional `valueLabel`, `description`, `whereToGet`, `sensitive`, `skill`, `agentHandles`; a skill setup says how to fill each
- `request_browser`
  - `task`: the user's browsing request, written as their own message
  - optional `browserLocation`: `auto` unless the user named this device or the Workspace

Use `request_integration` for account connection/scope onboarding.
Use `request_secret` for project runtime tokens/webhooks.
Use `request_browser` to open Instafy's browser when no browser tools are on this turn.

### Keep cards small

- Treat action-card `description` fields as one-line hints (not documentation).
- Give the next step once. Skip instructions the card already shows.
- Keep `requiredScopes`/`capabilities` short; only include items you are confident are needed.
- If the provider address is unknown, give a short manual route or ask for the missing destination. Never guess.

## Scope model

Keep these scopes distinct:
- User credential scope: user-owned identity/session used to connect providers.
- Project integration scope: per-project provider connection state + scopes/capabilities.
- Project secret scope: per-project runtime env vars for agent execution.

Do not collapse OAuth credentials into project secrets by default.

## Failure recovery rule

- Request a missing or rejected credential. A permission error on one resource or a temporary outage is not evidence that the credential is wrong. Explain the specific blocker and keep the saved connection.
- Resume the original task after the card confirms the save.

## GitHub repo onboarding

Treat requests like these as direct repo-onboarding intents:
- "continue working on my project https://github.com/org/repo"
- "import this repo"
- "open this GitHub project"

Default behavior:
1. Treat the current space as the target workspace.
2. Continue with repo import instead of sending the user through a separate onboarding script.
3. Keep follow-up questions to a minimum. Only ask about branch or subfolder when the repo is clearly large/ambiguous or the user asked for a specific slice.

For private or access-restricted repos:
- If auth is missing or uncertain, emit `request_integration` for `github`.
- Include only the scopes/capabilities you are confident are needed for the next step (for repo import this is usually `repo` / `repo.read`).
- After connection completes, provide exactly one retry phrase that resumes the same repo request.

Avoid product bloat:
- Do not invent a bespoke multi-step onboarding checklist when the user already gave the repo intent in chat.
- Prefer one direct retry phrase over multiple variants.
- Use the dedicated onboarding UI only as a shortcut surface; the real contract is that the chat intent should work.
- Do not silently redirect the user into a different space just because the same repo might exist elsewhere. Spaces are isolation boundaries.

## Follow-up UX

When a card saves and continues, do not request an extra reply. Otherwise suggest one concrete retry prompt.
- Provide exactly one retry phrase. Don’t add an alternate “then reply …” phrase.

## Showing the way in Instafy's browser

When provider setup needs dashboard/login interaction:
- Use a working saved connection first. Prefer a supported sign-in flow over a manual token. If a missing key requires the provider's screens, offer browser help once per setup. In the same response, emit one `request_browser` action after the `request_secret` or `request_integration` cards. Use only `Open <address>` as its task. Studio supplies the walkthrough. Studio asks whether to open the browser or provide the value manually. Do not ask a second time in prose. Even if browser tools are attached, wait for the person's choice.
- Open only an address a skill declares or the user gave you, and walk the screens the declaration names, in order. Never guess a provider address. When a skill declares more than one (such as live and demo) and the user has not chosen, open it only after they have.
- Guide step-by-step and pause for user-only actions (login, MFA, consent) with `request_human_input` on their fields, so the user completes them on the page and chooses Let Octo continue. Never type a password, a one-time code or another credential, and never ask for one in chat.
- Stop on the screen that lists a secret value (an API secret, token or key), such as the list whose row opens it. In Instafy's browser, never open a screen that shows the value and never ask the user to open one: others watching that browser can see it, it often cannot be copied out, and it reaches you with the next look at the page. Tell the user to open that same page in a tab of their own browser, open the value there and copy it into its `request_secret` card.
- If the user declines, closes or pauses the browser, give manual steps and do not open it again for this setup unless they ask.
