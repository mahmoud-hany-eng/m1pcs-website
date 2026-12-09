-- TEST-RECORD DELETION, DEV ONLY (see install.sql). Switches the permission to delete test orders that carry financial history ON. Run disable.sql to switch it off again.
-- It changes one row of one table and nothing else. If install.sql was never run, this fails (the table does not exist).
update private.test_data_environment set enabled = true, changed_at = now() where singleton;
