-- Signing out of UMS's own pages also ends the Keycloak sign-in session
-- (Leroy, Dec 5 2026: after "Sign out", going back to /account must ask for
-- the password again; school computers are shared). The Keycloak session id
-- (the id token's sid) is kept with the UMS web session for that.
alter table web_session add column kc_sid text;
