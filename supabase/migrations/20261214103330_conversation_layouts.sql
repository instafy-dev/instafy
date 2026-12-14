set local lock_timeout = '5s';

-- A layout belongs to one person. The controller checks current chat access
-- at each read and write. A cleared layout keeps its concurrency token.
create table public.conversation_layouts (
    conversation_id uuid not null references public.conversations(id) on delete cascade,
    owner_user_id uuid not null references auth.users(id) on delete cascade,
    revision uuid not null default gen_random_uuid(),
    layout jsonb check (jsonb_typeof(layout) = 'object' and octet_length(layout::text) <= 128000),
    updated_at timestamptz not null default now(),
    primary key (conversation_id, owner_user_id)
);

create index conversation_layouts_user on public.conversation_layouts(owner_user_id);
alter table public.conversation_layouts enable row level security;
revoke all on public.conversation_layouts from public, anon, authenticated;
grant select, insert, update, delete on public.conversation_layouts to service_role;
