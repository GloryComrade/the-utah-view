-- December 2026 backend fixes, part 2 of 2: carry existing data over.
-- Run right before deploying the new Worker (after 0007), and not again later.

-- Apple vouched for these addresses.
UPDATE accounts SET email_verified = 1 WHERE provider = 'apple';

-- Email accounts keep the stories they have now, in a list of their own until
-- the address is confirmed.
INSERT OR IGNORE INTO saved_stories (email, story_id, saved_at)
  SELECT 'acct:' || a.id, s.story_id, s.saved_at
  FROM accounts a JOIN saved_stories s ON s.email = a.email
  WHERE a.email_verified = 0;

-- Stories that are already out never trigger an alert or an Instagram post
-- when someone edits them.
INSERT OR IGNORE INTO fcm_sent (story_id) SELECT id FROM stories WHERE status = 'published';
INSERT OR IGNORE INTO ig_posted (story_id) SELECT id FROM stories WHERE status = 'published';
