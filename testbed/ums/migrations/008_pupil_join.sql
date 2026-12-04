-- Pupils join a class by link or join code and make their own account there
-- (Leroy, Dec 4 2026): a username or an email, unique across UMS, and a
-- password. No email check for pupils. See docs/design/08-sign-up.md.

-- "Sign in" from a join page: the class to join once the person is signed in.
alter table signup_session add column join_code text;

-- Every pupil who joins by link or code waits for the teacher (Leroy, Dec 4);
-- class.join_policy now only matters when it is 'closed'.
