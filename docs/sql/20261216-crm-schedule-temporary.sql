-- Apply manually to the reviewed homolog CRM database after deploying the queue guard.
-- Apply the existing batch receipts migration first when the table is absent.
ALTER TABLE crm_schedule_batch_receipts MODIFY result_json MEDIUMTEXT NOT NULL;

CREATE TABLE IF NOT EXISTS crm_schedule_temporary (
  schedule_id INT NOT NULL,
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id INT NOT NULL,
  status VARCHAR(12) CHARACTER SET ascii NOT NULL,
  reason VARCHAR(32) CHARACTER SET ascii NULL,
  expires_on DATE NOT NULL,
  next_check_at DATETIME NOT NULL,
  original_state TEXT NOT NULL,
  applied_state TEXT NOT NULL,
  created_at DATETIME NOT NULL,
  processed_at DATETIME NULL,
  resolved_by INT NULL,
  PRIMARY KEY (schedule_id, operation_id),
  KEY temporary_schedule_due (status, next_check_at, schedule_id),
  KEY temporary_schedule_receipt (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
