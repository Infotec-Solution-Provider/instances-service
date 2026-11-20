-- Apply to a reviewed tenant CRM before enabling G26.
-- The result allowlist starts empty and must be populated for the pilot.
CREATE TABLE IF NOT EXISTS crm_manual_attendance_results (
  result_id INT NOT NULL PRIMARY KEY
) ENGINE=InnoDB;

-- The receipt identifies the manual origin and makes retries idempotent.
CREATE TABLE IF NOT EXISTS crm_manual_attendance_operations (
  operation_id CHAR(36) NOT NULL PRIMARY KEY,
  actor_id INT NOT NULL,
  customer_id INT NOT NULL,
  request_hash CHAR(64) NOT NULL,
  schedule_id INT NOT NULL,
  history_id INT NOT NULL,
  result_json LONGTEXT NOT NULL,
  created_at DATETIME NOT NULL,
  UNIQUE KEY manual_attendance_schedule (schedule_id),
  UNIQUE KEY manual_attendance_history (history_id),
  KEY manual_attendance_customer (customer_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
