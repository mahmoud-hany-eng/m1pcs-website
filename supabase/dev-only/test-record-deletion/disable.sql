-- TEST-RECORD DELETION, DEV ONLY (see install.sql). Switches it OFF: orders with payments are protected again.
update private.test_data_environment set enabled = false, changed_at = now() where singleton;
