-- Apply to each tenant CRM that will accept ERP purchase files.
-- The existing compras records remain eligible for their existing CRM operations.
-- The ERP importer does not infer historical provenance from an invoice type or number.
CREATE TABLE IF NOT EXISTS crm_erp_purchase_sources (
    purchase_id INT NOT NULL,
    customer_id INT NOT NULL,
    note VARCHAR(60) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    PRIMARY KEY (purchase_id),
    UNIQUE KEY erp_purchase_sources_note (note)
) ENGINE=InnoDB;
