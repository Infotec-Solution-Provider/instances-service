-- Apply on the reviewed CRM database of each enabled homolog tenant.
CREATE TABLE IF NOT EXISTS crm_schedule_batch_receipts (
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id INT NOT NULL,
  sector_id INT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  result_json TEXT NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_schedule_batch_public_items (
  schedule_id INT NOT NULL,
  customer_id INT NOT NULL,
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (schedule_id, customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
