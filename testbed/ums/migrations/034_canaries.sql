-- Canary records and keys (GDPR design rule 17, Leroy, Dec 20 2026;
-- src/canary.js). The tables have plain names on purpose, so a copy of the
-- database doesn't say which rows are bait. Rows are planted by
-- scripts/plant-canaries.js, not here.

-- Keys UMS must refuse. Using one raises an alert.
create table revoked_key (
  key_hash     text primary key,          -- sha256 hex of the key
  label        text not null,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz,
  seen_count   integer not null default 0
);

-- Sign-ins UMS must refuse. Using one raises an alert.
create table blocked_login (
  keycloak_sub uuid primary key,
  label        text not null,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz,
  seen_count   integer not null default 0
);

-- Nothing in UMS reads this table.
create table api_key (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  key        text not null,
  created_at timestamptz not null default now()
);
