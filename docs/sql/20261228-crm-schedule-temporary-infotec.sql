-- Infotec homologation uses the shared test CRM. Prepare the reviewed schema only.
-- The operator must verify the physical database and existing tables before execution.
SET SESSION lock_wait_timeout = 5;

CREATE TABLE IF NOT EXISTS homolog_p03_crm_schedule_temporary (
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

ALTER TABLE crm_schedule_batch_receipts MODIFY result_json MEDIUMTEXT NOT NULL;
