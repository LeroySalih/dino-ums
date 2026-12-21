-- Platform admin sign-in (GDPR design rule 24, Leroy, Dec 20 2026): a UMS
-- web session remembers whether its Keycloak sign-in used a second step (a
-- one-time code: the token's amr has "otp"), so the site admin pages can ask
-- for it (UMS_ADMIN_TWO_STEP, src/adminlogin.js).
alter table web_session add column two_step boolean not null default false;
