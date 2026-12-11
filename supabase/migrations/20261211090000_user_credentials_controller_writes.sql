set local lock_timeout = '5s';

-- Only the controller writes credential rows, through its own connection
-- (create, rename, set default, revoke). No client writes this table. The
-- signed-in owner keeps reading their own rows; anon reads nothing. The
-- controller needs no change first: its connection is neither role.
revoke all on public.user_credentials from anon, authenticated;
grant select on public.user_credentials to authenticated;

drop policy if exists "user credentials self" on public.user_credentials;
create policy "user credentials self" on public.user_credentials
  for select using (auth.uid() = user_id);
