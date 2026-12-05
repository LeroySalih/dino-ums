-- Pilot is a school setting with an end date (Leroy, Dec 5 2026: BISAK
-- (Senior) until 30 June 2027). While a school's pilot runs, the school works
-- normally (all classes and pupils), before verification and before a data
-- agreement. After the date the usual rules apply. Pilot classes (014) are
-- dropped: the pilot is not per class.
alter table school add column pilot_until date;
alter table class drop column pilot;
