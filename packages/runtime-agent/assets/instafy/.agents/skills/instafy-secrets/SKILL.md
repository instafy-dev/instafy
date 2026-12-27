---
name: instafy-secrets
description: Safe secret handling policy using project secret manager actions.
---

# Secrets (project secret manager) — agent guidance

Goal: let users provide third-party tokens safely and let the runtime use them as env vars.

## Rules

- Never ask the user to paste secret values in chat.
- Secrets live in **Studio → Settings → Project → Secrets**.
- Secrets are injected into the runtime as environment variables for the allowed agent handle(s).
- Never print secret values (in logs, command output, or summaries).

## When you need a secret

If a task requires a token and it is missing (env var not set), do **not** proceed. Instead, return an action so the UI can guide the user:

```json
{
  "summary": "I need a token to continue. Click the button to add it, then reply here when you’re ready and I’ll retry.",
  "files": [],
  "actions": [
    {
      "type": "request_secret",
      "name": "GITHUB_TOKEN",
      "description": "GitHub personal access token used to create pull requests for this repo.",
      "agentHandles": ["octo"]
    }
  ]
}
```

Guidelines:
- `name` should be an env var name (examples: `GITHUB_TOKEN`, `CLOUDFLARE_API_TOKEN`).
- `agentHandles` should include the current agent handle (so the UI can preselect access).
- Start a name with the product it belongs to, never `TOKEN` alone: a space keeps one value per name. For a plugin, use the exact name in its table.
- Never ask for a name Instafy keeps for its proxy: `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_ENDPOINT`, `CODEX_CHATGPT_ENDPOINT`, `CODEX_PROXY_CHATGPT_ENDPOINT` or `PROXY_BASE_URL`. Every turn sets them to send your AI requests through Instafy, so a secret can't be saved under one. For an app's own key, ask for another name, such as `APP_OPENAI_API_KEY`, and have the app read that name.
- Never ask for `SUPABASE_ACCESS_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, `HCLOUD_TOKEN` or `HETZNER_TOKEN` either. A value can be saved there, but no command ever gets it. Put `APP_` in front of the name.

## Common secret names

- GitHub: `GITHUB_TOKEN` (or `GH_TOKEN` if using GitHub CLI)
- Cloudflare: `CLOUDFLARE_API_TOKEN`
- Stripe: `STRIPE_SECRET_KEY`

## Using secrets (safely)

- Read secrets only from env vars.
- For auth/integration tasks, inspect project secret metadata on demand before requesting a new secret:
  - `instafy secrets list --project <project-id> --json`
- To check presence, only check existence (never echo values), e.g.:
  - `python -c "import os; print('set' if os.getenv('GITHUB_TOKEN') else 'missing')"`

## After the user adds the secret

Tell the user to reply when they’re ready (any short confirmation works; do **not** require an exact phrase). When the user replies:
- Assume the secret has been added and retry the step that required it, even if the user message is vague (e.g. “ok”, “go”, “done”, “try again”).
- If the message clearly changes the task, follow the new instruction, but still use the newly available secret if relevant.
- If you’re unsure whether the secret was actually saved, check presence via env var existence (never print values). If still missing, re-request the secret.

Secrets refresh at job start and periodically during long-running runs; no runtime restart should be required.
