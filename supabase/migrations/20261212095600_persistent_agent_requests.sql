set local lock_timeout = '5s';

-- Only dispatch can opt a job into Persistent. An ordinary job has NULL.
-- Renewals and requeues keep the same count, including failed attempts.
alter table public.agent_jobs add column persistent_model_requests integer;
