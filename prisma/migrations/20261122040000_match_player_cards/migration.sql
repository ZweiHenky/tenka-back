ALTER TABLE "participaciones_partido"
  ADD COLUMN "amarillas" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "rojaDirecta" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "suspensionAutorizada" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "participaciones_partido"
  ADD CONSTRAINT "participaciones_amarillas_range" CHECK ("amarillas" BETWEEN 0 AND 2),
  ADD CONSTRAINT "participaciones_expulsion_unica" CHECK (NOT ("amarillas" = 2 AND "rojaDirecta"));
