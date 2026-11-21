BEGIN;

ALTER TABLE "premios" ADD COLUMN "tipo" TEXT NOT NULL DEFAULT 'POSICION';

-- Existing rows are preserved. Inconsistent legacy prizes must be corrected before deployment.
ALTER TABLE "premios" ADD CONSTRAINT "premios_tipo_posicion_check" CHECK (
  ("tipo" = 'POSICION' AND "posicion" BETWEEN 1 AND 3)
  OR ("tipo" = 'GOLEADOR' AND "posicion" = 0)
);
ALTER TABLE "premios" ADD CONSTRAINT "premios_monto_check" CHECK ("monto" IS NULL OR "monto" >= 0);
CREATE UNIQUE INDEX "premios_divisionId_tipo_posicion_key" ON "premios"("divisionId", "tipo", "posicion");

COMMIT;
