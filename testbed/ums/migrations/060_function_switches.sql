-- Function switches (company design rule 38, Leroy, Dec 30 2026; docs/integration/08-functions.md).
-- Each release of an app sends its list of functions; a site admin switches each one on
-- per sign-in flow. A flow counts only while it is in all three: `flows` (what the app
-- and the design rules allow), `on_flows` (the app's switch), and not in off_flows (all apps).
create table app_function (
  app_code    text not null references app(code) on delete cascade,
  code        text not null check (code ~ '^[a-z][a-z0-9_]{1,39}$'),
  name        text not null,
  description text not null,
  flows       text[] not null,
  on_flows    text[] not null default '{}',   -- every new function starts off
  position    int not null default 0,         -- its place in the app's list
  listed      boolean not null default true,  -- in the list of the latest release; if not, it counts as off
  added_at    timestamptz not null default now(),
  primary key (app_code, code)
);
create index app_function_code on app_function (code);

-- The All apps switch of a function that several apps list. It only takes away, so
-- another app's release can never switch off a function that is in use.
create table function_all_apps (
  code        text primary key,
  off_flows   text[] not null default '{}',
  updated_at  timestamptz not null default now()
);

alter table app
  add column functions_release text,
  add column functions_sent_at timestamptz;
