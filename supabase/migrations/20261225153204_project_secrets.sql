-- A space's secrets, encrypted by the controller (CREDENTIAL_ENCRYPTION_KEY).
-- Controller-only: no client reads it. Controllers before this migration made
-- the table at run time, so one that already exists has this shape and is kept.
set local lock_timeout = '5s';

create table if not exists public.project_secrets (
  id uuid primary key,
  project_id uuid not null,
  user_id uuid not null,
  name text not null,
  description text,
  nonce_b64 text not null,
  ciphertext_b64 text not null,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Before the indexes: this takes the strongest lock first, so that a reader
-- that goes on to write does not wait for this migration while it waits for
-- the reader.
alter table public.project_secrets enable row level security;
revoke all privileges on table public.project_secrets from public, anon, authenticated;

create unique index if not exists project_secrets_unique
  on public.project_secrets (project_id, user_id, name)
  where revoked_at is null;
create unique index if not exists project_secrets_unique_project
  on public.project_secrets (project_id, name)
  where revoked_at is null;
