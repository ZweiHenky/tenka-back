BEGIN;
LOCK TABLE "jugadores", "jugadores_identidades" IN ACCESS EXCLUSIVE MODE;

DELETE FROM "jugadores_identidades";
UPDATE "jugadores" SET "curpRegistradaEn" = NULL WHERE "curpRegistradaEn" IS NOT NULL;

DROP TABLE "jugadores_identidades";
ALTER TABLE "jugadores" DROP COLUMN "curpRegistradaEn";

-- Keep profile numbers independent of User. Abort on a normalized collision.
WITH phones AS (
  SELECT id, regexp_replace(telefono, '[[:space:]().-]', '', 'g') AS digits
  FROM jugadores WHERE telefono IS NOT NULL
)
UPDATE jugadores j SET telefono = CASE
  WHEN digits ~ '^[0-9]{10}$' THEN '+52' || digits
  WHEN digits ~ '^52[0-9]{10}$' THEN '+' || digits
  WHEN digits ~ '^\+52[0-9]{10}$' THEN digits
  WHEN digits ~ '^\+[1-9][0-9]{7,14}$' AND digits NOT LIKE '+52%' THEN digits
  ELSE j.telefono
END FROM phones WHERE j.id = phones.id;
COMMIT;
