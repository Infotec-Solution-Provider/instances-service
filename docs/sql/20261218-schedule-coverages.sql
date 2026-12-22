-- Apply once per reviewed CRM schema before enabling schedule coverage.
-- MySQL 5.5+ / InnoDB. Calendar times are in the CRM civil timezone.
CREATE TABLE IF NOT EXISTS crm_schedule_coverage_settings (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  rule VARCHAR(12) NOT NULL DEFAULT 'preserve',
  revision INT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO crm_schedule_coverage_settings (id) VALUES (1) ON DUPLICATE KEY UPDATE id=id;

CREATE TABLE IF NOT EXISTS crm_schedule_coverages (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operation_id CHAR(36) NOT NULL,
  actor_id INT NOT NULL,
  actor_name VARCHAR(255) NOT NULL,
  source_id INT NOT NULL,
  source_name VARCHAR(255) NOT NULL,
  created_at DATETIME NOT NULL,
  rule VARCHAR(12) NOT NULL,
  settings_revision INT UNSIGNED NOT NULL,
  strategy VARCHAR(12) NOT NULL,
  return_at DATETIME NULL,
  include_rescheduled TINYINT NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  changed_at DATETIME NULL,
  changed_by VARCHAR(255) NULL,
  UNIQUE KEY operation_key (operation_id),
  KEY due (return_at,id),
  KEY source_key (source_id,id),
  KEY date_key (created_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_schedule_coverage_items (
  coverage_id INT UNSIGNED NOT NULL,
  schedule_id INT NOT NULL,
  active_schedule_id INT NULL,
  customer_id INT NOT NULL,
  customer_name VARCHAR(255) NOT NULL,
  campaign_id INT NOT NULL,
  campaign_name VARCHAR(255) NOT NULL,
  destination_id INT NOT NULL,
  destination_name VARCHAR(255) NOT NULL,
  scheduled_at DATETIME NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  reason VARCHAR(255) NULL,
  next_check_at DATETIME NULL,
  ended_at DATETIME NULL,
  returned_by VARCHAR(255) NULL,
  PRIMARY KEY (coverage_id,schedule_id),
  UNIQUE KEY active_schedule (active_schedule_id),
  KEY destination_key (destination_id,coverage_id),
  KEY continuity (schedule_id,coverage_id),
  KEY due_key (coverage_id,status,next_check_at),
  CONSTRAINT fk_schedule_coverage FOREIGN KEY(coverage_id) REFERENCES crm_schedule_coverages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_schedule_coverage_receipts (
  operation_id CHAR(36) NOT NULL PRIMARY KEY,
  actor_id INT NOT NULL,
  sector_id INT NULL,
  kind VARCHAR(16) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  result_json MEDIUMTEXT NOT NULL,
  created_at DATETIME NOT NULL,
  KEY purge_preview (kind,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_schedule_coverage_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  coverage_id INT UNSIGNED NULL,
  operation_id CHAR(36) NULL,
  actor_id INT NULL,
  actor_name VARCHAR(255) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  occurred_at DATETIME NOT NULL,
  before_value VARCHAR(40) NULL,
  after_value VARCHAR(40) NULL,
  KEY coverage_changes (coverage_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
