-- The public half of the key that each controller signs origin tokens with.
-- Every controller serves all of them at /.well-known/jwks.json, so that
-- origins and the git service accept a token whichever controller signed it.
-- Controller-only: no client reads the table.
--
-- Controllers before this migration made this table at run time, as they did
-- those of the next four, so a table that already exists has this shape and is
-- kept. One table a file, so that none blocks one of these tables while it
-- waits for another.
set local lock_timeout = '5s';

create table if not exists public.runtime_signing_keys (
  key_id text primary key,
  x text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.runtime_signing_keys enable row level security;
revoke all privileges on table public.runtime_signing_keys from public, anon, authenticated;
