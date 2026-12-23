-- limit_cleared_at: when the person a Claude Code login belongs to last had
-- its recorded limit cleared before the reset it gave, with Try now in Your AI
-- (docs/Local-Engine-Turns.md 11.20), because they upgraded or signed that
-- login's folder in to another account, say. The same statement clears
-- limit_resets_at and limit_recorded_at. Null: nobody asked, or a turn on the
-- login has reached the limit since, which completion records and which clears
-- this.
-- The computer whose turn reached the limit holds the login in memory too
-- (11.11), where clearing the controller's record changes nothing. While this
-- is set, the answer to its idle lease poll tells a runtime of the person's
-- that still holds the login to try it again, for an hour after it was set.
-- Its own file: adding a nullable column with no default holds ACCESS
-- EXCLUSIVE on claude_code_logins alone, briefly, and rewrites nothing.
set local lock_timeout = '5s';

alter table public.claude_code_logins
  add column limit_cleared_at timestamptz;
