ALTER TABLE telephony_calls ADD COLUMN dialed_number VARCHAR(32)
  CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL;
