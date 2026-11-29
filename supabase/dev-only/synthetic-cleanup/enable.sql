-- SYNTHETIC DEV ONLY (see install.sql). Switches the cleanup ON for the cleanup window. Run disable.sql as soon as the window closes.
-- It changes one row of one table and nothing else. If install.sql was never run, this fails (the table does not exist).
update private.synthetic_environment set enabled = true, changed_at = now() where singleton and kind = 'synthetic_dev';
