-- G22 audit ledger for crm_sgr in Odim only. Confirm this table is still absent.
-- MySQL 5.5.0-m2 supports utf8 and ascii, without utf8mb4.
CREATE TABLE crm_administration_actions (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8 COLLATE=utf8_general_ci;
