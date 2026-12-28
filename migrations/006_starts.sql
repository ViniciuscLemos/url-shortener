-- A link can wait for a date: printed on the poster today, open on launch day. Until then it
-- answers with a page that says when, and nothing is counted.
ALTER TABLE links ADD COLUMN starts_at TIMESTAMPTZ;
