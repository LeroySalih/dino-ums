-- An account a child under 13 made alone, closed by a site admin (Leroy, Dec 29
-- 2026; src/underthirteen.js). It uses closed_at and delete_after like other
-- closed accounts. close_reason says which rules hold; move_asked_at is when a
-- parent asked for the work to be moved: nothing is deleted while it is set.
alter table account add column close_reason text check (close_reason in ('under_13'));
alter table account add column move_asked_at timestamptz;
