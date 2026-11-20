-- Apply only after reviewing engines, indexes and triggers in the target CRM schema.
CREATE TABLE IF NOT EXISTS crm_no_action_inactivations (
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id INT NOT NULL,
  sector_id INT NULL,
  reason VARCHAR(500) NOT NULL,
  customer_ids TEXT NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
