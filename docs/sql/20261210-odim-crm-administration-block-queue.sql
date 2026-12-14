-- G23 queue proposal for Odim. Keep separate from the G22 audit ledger.
-- Mirrors the legacy queue without backfill, parameter activation or trigger changes.
CREATE TABLE cliente_bloqueado (
  CODIGO INT NOT NULL AUTO_INCREMENT,
  CODIGO_CAMPANHA_CLIENTE INT NOT NULL,
  DATA_HORA_CRIACAO TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  BLOQUEADO ENUM('S','N') NULL DEFAULT 'N',
  PRIMARY KEY (CODIGO),
  KEY FK_CAMP_CLIENTE_CB (CODIGO_CAMPANHA_CLIENTE)
) ENGINE=InnoDB DEFAULT CHARSET=latin1 COLLATE=latin1_swedish_ci;
