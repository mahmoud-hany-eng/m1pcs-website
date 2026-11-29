-- SYNTHETIC DEV ONLY (see install.sql). Switches the cleanup OFF. Every cleanup function then refuses ("not enabled in this database").
update private.synthetic_environment set enabled = false, changed_at = now() where singleton and kind = 'synthetic_dev';
