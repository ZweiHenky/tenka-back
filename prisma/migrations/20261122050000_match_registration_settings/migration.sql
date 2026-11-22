ALTER TABLE "divisiones" ADD COLUMN "registrarTarjetas" BOOLEAN NOT NULL DEFAULT false;
-- Preserve the former implicit card setting without inventing attendance or altering history.
UPDATE "divisiones" SET "registrarTarjetas" = "registrarParticipaciones";
ALTER TABLE "divisiones" ALTER COLUMN "registrarGoleo" SET DEFAULT false;
