-- Apply to the environment's dedicated access-policy database, outside the CRM grants.
CREATE TABLE IF NOT EXISTS operational_log_access_policy (
  tenant VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  host VARCHAR(255) NOT NULL,
  port INT NOT NULL,
  database_name VARCHAR(64) NOT NULL,
  time_zone VARCHAR(100) NOT NULL,
  allowed_operators JSON NOT NULL,
  PRIMARY KEY (tenant)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS admin_operation_receipts (
  operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  result_json LONGTEXT NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (operation_id)
) ENGINE=InnoDB;
