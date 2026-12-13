ALTER TABLE "jugadores"
  ADD COLUMN "codigoPublico" TEXT NOT NULL DEFAULT upper(replace(gen_random_uuid()::text, '-', '')),
  ADD COLUMN "curpRegistradaEn" TIMESTAMP(3),
  ADD COLUMN "identityUpdatedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "jugadores_codigoPublico_key" ON "jugadores"("codigoPublico");
CREATE TABLE "jugadores_identidades" (
  "jugadorId" TEXT NOT NULL PRIMARY KEY,
  "curpFingerprint" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "jugadores_identidades_jugadorId_fkey" FOREIGN KEY ("jugadorId") REFERENCES "jugadores"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "jugadores_identidades_curpFingerprint_key" ON "jugadores_identidades"("curpFingerprint");
CREATE TABLE "jugador_identity_audit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "jugadorIdSnapshot" TEXT NOT NULL,
  "actorIdSnapshot" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "jugador_identity_audit_jugadorIdSnapshot_createdAt_idx" ON "jugador_identity_audit"("jugadorIdSnapshot", "createdAt");
