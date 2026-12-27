-- What the public migrations and the controller's database tests take from Supabase, for a
-- PostgreSQL server that has none of it: three roles, the auth schema with its users, and the
-- grants every new object in public starts with. It is a stand-in for tests, not a way to run
-- without Supabase: nobody can sign in with it, and it has no Storage and no Realtime.
--
-- Run it with psql as a superuser, on an empty server and before the migrations, as the workflow
-- controller-plain-postgres-tests.yml and scripts/test-durable-notifications.py do. It stops at
-- the first thing that already exists, so in one transaction it changes nothing on a server that
-- has any of this, such as a Supabase one.
--
-- owner is the role that runs the migrations after it and so owns their tables. Name it with
-- psql's --set owner=<role>; otherwise it is the role that is connected.
\if :{?owner}
\else
  \set owner :USER
\endif

-- The two browser roles, which row-level security holds, and the server's, which it does not.
create role anon;
create role authenticated;
create role service_role bypassrls;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role, :"owner";

-- Supabase Auth owns the real table, which has more columns. These are the ones the migrations,
-- the controller and its tests name. When one of them needs another, add it here.
create table auth.users (
  id uuid primary key,
  instance_id uuid,
  aud text,
  role text,
  email text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  last_sign_in_at timestamptz,
  confirmation_token text,
  recovery_token text,
  email_change_token_new text,
  email_change text,
  raw_app_meta_data jsonb,
  raw_user_meta_data jsonb,
  is_super_admin boolean,
  created_at timestamptz,
  updated_at timestamptz,
  deleted_at timestamptz
);
-- The table stays with whoever runs this file, so a migration cannot alter it here either.
grant select, insert, update, delete, references on auth.users to :"owner";

-- The signed-in user of a request, from the claims that PostgREST sets for it.
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid;
$$;

-- Supabase gives all three roles every right on what the migrations create in public, and the
-- migrations take back what a role must not have. Without these grants, a test that a browser role
-- cannot touch a table would pass even if its migration forgot to take the rights back, and
-- service_role could use only the tables that a migration grants to it by name.
alter default privileges for role :"owner" in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges for role :"owner" in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges for role :"owner" in schema public
  grant all on functions to anon, authenticated, service_role;
