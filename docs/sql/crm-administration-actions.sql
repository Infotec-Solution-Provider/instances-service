CREATE TABLE IF NOT EXISTS crm_administration_actions (
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_id INT NOT NULL,
  sector_id INT NULL,
  operation_kind ENUM('release','block') NOT NULL,
  decision ENUM('approve','reject') NULL,
  affected INT UNSIGNED NOT NULL,
  review_json MEDIUMTEXT NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
