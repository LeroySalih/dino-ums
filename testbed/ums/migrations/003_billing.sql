-- Billing: 7-day trials run in UMS; Paddle only sees groups that pay.
-- See docs/design/07-billing.md.

-- Where a subscription came from, and its Paddle link when it is paid.
alter table subscription
  add column source text not null default 'admin'
    check (source in ('default','admin','trial','paddle')),
  add column is_trial boolean not null default false,
  add column ended_reason text,
  add column paddle_subscription_id text,
  add column paddle_customer_id text,
  add column paddle_status text,
  add column paddle_price_id text,
  add column paddle_updated_at timestamptz;
create unique index subscription_paddle_live on subscription (paddle_subscription_id)
  where paddle_subscription_id is not null and status = 'active';
create index subscription_due on subscription (ends_at) where status = 'active' and ends_at is not null;
update subscription s set source = 'default' from plan p where p.code = s.plan_code and p.is_default;

-- Which Paddle prices buy which plan. Set by the platform admin per Paddle
-- environment (sandbox and live price ids differ).
create table plan_price (
  paddle_price_id text primary key,
  plan_code       text not null references plan(code),
  label           text,
  active          boolean not null default true,
  created_at      timestamptz not null default now()
);

-- One trial per group, per verified school email domain, and (for
-- self-serve groups) per account. A claim is never deleted.
create table trial_claim (
  key_type   text not null check (key_type in ('group','domain','account')),
  key_value  text not null,
  group_id   uuid not null references "group"(id),
  subscription_id uuid references subscription(id),
  claimed_at timestamptz not null default now(),
  primary key (key_type, key_value)
);

-- Every Paddle webhook UMS accepted (signature checked), once each.
-- Only ids and statuses are kept: no names, emails or addresses.
create table paddle_event (
  event_id      text primary key,
  event_type    text not null,
  occurred_at   timestamptz,
  received_at   timestamptz not null default now(),
  group_id      uuid,
  paddle_subscription_id text,
  outcome       text not null check (outcome in ('applied','ignored','stale','unmatched','error')),
  note          text
);
create index paddle_event_received on paddle_event (received_at desc);
