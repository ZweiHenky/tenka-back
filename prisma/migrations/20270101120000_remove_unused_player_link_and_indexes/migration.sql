BEGIN;
SET LOCAL lock_timeout = '5s';

-- Evita una escritura entre la comprobación y la retirada de la columna.
LOCK TABLE "User" IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM "User" WHERE "jugadorId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Hay vínculos antiguos en User.jugadorId que requieren revisión manual';
  END IF;

  -- Los índices únicos que quedan deben cubrir el mismo prefijo, sin filtros.
  IF EXISTS (
    SELECT FROM (VALUES
      ('jugadores', 'jugadores_userId_key', '"userId"'),
      ('partidos_referee_access', 'partidos_referee_access_partidoId_key', '"partidoId"'),
      ('ligas_canchas', 'ligas_canchas_ligaId_nombreNormalizado_key', '"ligaId"'),
      ('ligas_arbitros', 'ligas_arbitros_ligaId_nombre_key', '"ligaId"')
    ) AS required(tbl, idx, first_key)
    WHERE NOT EXISTS (
      SELECT FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am am ON am.oid = c.relam
      WHERE i.indrelid = to_regclass(format('%I.%I', current_schema(), required.tbl))
        AND c.relname = required.idx AND am.amname = 'btree'
        AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL
        AND pg_get_indexdef(i.indexrelid, 1, true) = required.first_key
    )
  ) THEN
    RAISE EXCEPTION 'Falta un índice único válido para conservar la cobertura de consultas';
  END IF;
END $$;

ALTER TABLE "User" DROP COLUMN "jugadorId";
DROP INDEX "partidos_referee_access_partidoId_idx";
DROP INDEX "ligas_canchas_ligaId_idx";
DROP INDEX "ligas_arbitros_ligaId_idx";
COMMIT;
