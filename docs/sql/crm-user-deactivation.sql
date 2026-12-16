CREATE TABLE IF NOT EXISTS crm_user_deactivations (
  operation_id CHAR(36) CHARACTER SET ascii NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  operator_id INT NOT NULL,
  actor_id INT NOT NULL,
  created_at DATETIME NOT NULL,
  erp_confirmed_at DATETIME DEFAULT NULL,
  erp_confirmed_by INT DEFAULT NULL,
  receipt MEDIUMTEXT NOT NULL,
  PRIMARY KEY (operation_id),
  KEY by_operator (operator_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_user_deactivation_reviews (
  operation_id CHAR(36) CHARACTER SET ascii NOT NULL,
  schedule_id INT NOT NULL,
  customer_id INT NOT NULL,
  campaign_id INT NOT NULL,
  actor_id INT DEFAULT NULL,
  destination INT DEFAULT NULL,
  resolved_at DATETIME DEFAULT NULL,
  PRIMARY KEY (operation_id, schedule_id),
  KEY by_schedule (schedule_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
