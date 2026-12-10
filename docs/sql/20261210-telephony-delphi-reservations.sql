-- Apply on a reviewed CRM. In the shared Infotec CRM, the homolog version must
-- use homolog_p03_telephony_queue_reservations and homolog_p03_telephony_queue_operations.
CREATE TABLE IF NOT EXISTS telephony_queue_reservations (
  schedule_id INT NOT NULL PRIMARY KEY,
  operator_id INT NOT NULL UNIQUE,
  reservation_id CHAR(36) NOT NULL UNIQUE,
  call_id CHAR(36) NULL UNIQUE,
  history_id INT NOT NULL,
  created_history TINYINT NOT NULL DEFAULT 1,
  original_owner INT NULL,
  original_concluded VARCHAR(3) NOT NULL,
  original_operator_call INT NULL,
  original_result INT NULL,
  branch VARCHAR(10) NOT NULL,
  legacy_state VARCHAR(12) NULL,
  legacy_error VARCHAR(255) NULL,
  reserved_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS telephony_queue_operations (
  operation_id CHAR(36) NOT NULL PRIMARY KEY,
  actor_id INT NOT NULL,
  request_hash CHAR(64) NOT NULL,
  result_json LONGTEXT NOT NULL,
  created_at DATETIME NOT NULL,
  KEY actor_time (actor_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
