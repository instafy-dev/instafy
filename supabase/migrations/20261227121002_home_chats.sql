set local lock_timeout = '5s';

-- Home pins one ordinary private conversation per account. The conversation
-- owns its project association, history, lifecycle and access rules.
create table public.home_chats (
    user_id uuid primary key references auth.users(id) on delete cascade,
    conversation_id uuid not null unique references public.conversations(id) on delete cascade
);

alter table public.home_chats enable row level security;
revoke all on public.home_chats from public, anon, authenticated, service_role;
