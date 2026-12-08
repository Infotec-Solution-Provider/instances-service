-- Apply once to the explicitly approved CRM database after reviewing its DDL.
-- The grant registry is a separate administrative database migration.
ALTER TABLE `_log` ADD INDEX `crm_operational_log_date` (`DATA_HORA`, `CODIGO`);
ALTER TABLE `_logmovimento` MODIFY COLUMN `IP` VARCHAR(45) NOT NULL;

CREATE TABLE `crm_operational_log_archives` (
  `operation_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `actor_id` INT NOT NULL,
  `request_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `movement_id` INT NOT NULL,
  `archived_at_utc` DATETIME NOT NULL,
  `expires_at_utc` DATETIME NOT NULL,
  `archive_payload` MEDIUMBLOB NULL,
  `restored_at_utc` DATETIME NULL,
  `restored_by` INT NULL,
  PRIMARY KEY (`operation_id`),
  UNIQUE KEY `crm_operational_log_movement` (`movement_id`),
  INDEX `crm_operational_log_expiry` (`expires_at_utc`)
) ENGINE=InnoDB;
