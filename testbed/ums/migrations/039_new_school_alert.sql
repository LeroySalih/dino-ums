-- A new school signing up is sent as an alert too, though it is not a warning
-- sign (Leroy, Dec 22 2026; src/alerts.js). Schools that signed up before this
-- count as already told, so turning it on doesn't send old ones.
update audit_log set alerted_at = now() where action = 'signup.school' and alerted_at is null;

-- The alert sender looks for these every 30 seconds.
drop index audit_log_unalerted;
create index audit_log_unalerted on audit_log (id) where alerted_at is null and (flag = 'high' or action = 'signup.school');
