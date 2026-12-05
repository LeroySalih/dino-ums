-- Which classes an app's school licence covers (Leroy, Dec 5 2026). A plan
-- can cap the classes an app serves across a school (features max_classes +
-- max_classes_scope = "school", e.g. the Materials Shop's 20). A school admin
-- picks those classes on the UMS school page. Apps read the choice from
-- /v1/me/classes (`licensed`) and /v1/me/licensed-classes.
--
-- A school_app_class_choice row means the school has chosen for that app; the
-- classes are in class_app_licence. No row = not chosen yet: the app uses its
-- own default.
create table school_app_class_choice (
  school_id          uuid not null references school(id) on delete cascade,
  app_code           text not null references app(code),
  changed_by_account uuid references account(id) on delete set null,
  changed_at         timestamptz not null default now(),
  primary key (school_id, app_code)
);

create table class_app_licence (
  class_id  uuid not null references class(id) on delete cascade,
  app_code  text not null references app(code),
  primary key (class_id, app_code)
);
create index class_app_licence_app on class_app_licence (app_code);
