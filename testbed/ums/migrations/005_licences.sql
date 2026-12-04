-- Teacher plans and school licences (Leroy, Dec 4, 2026). See docs/design/07-billing.md.
-- A teacher's personal plan lives on their solo_teacher group. A paid school
-- licence covers the school's teachers; while it does, each covered teacher's
-- personal Paddle subscription is paused, and resumes when the licence ends.

-- Which paid plan is "better", when a person could get more than one.
alter table plan add column rank integer not null default 0;
update plan set rank = case code when 'free' then 0 when 'starter' then 10 when 'pro' then 20 when 'advanced' then 30 when 'school' then 30 else 15 end;

-- One row per pause UMS asked Paddle for.
create table licence_pause (
  id                     uuid primary key default gen_random_uuid(),
  account_id             uuid not null references account(id),
  teacher_group_id       uuid not null references "group"(id),
  paddle_subscription_id text not null,
  covering_group_id      uuid references "group"(id),
  state                  text not null check (state in ('pause_scheduled','paused','cancelled','resumed','ended')),
  plan_code              text references plan(code),
  requested_at           timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  last_error             text
);
create unique index licence_pause_live on licence_pause (paddle_subscription_id) where state in ('pause_scheduled','paused');
