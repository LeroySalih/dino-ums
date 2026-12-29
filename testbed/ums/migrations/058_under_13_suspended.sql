-- An account a pupil made alone, suspended by a site admin because the pupil is
-- under 13 (Leroy, Dec 29 2026; src/underthirteen.js). closed_at and
-- delete_after (048) are set too: the same sweep deletes it 90 days later,
-- unless a site admin unsuspends it, which clears all three.
alter table account add column under_13_suspended_at timestamptz;
