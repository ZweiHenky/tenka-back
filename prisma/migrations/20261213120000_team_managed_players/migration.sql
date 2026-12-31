-- Keep the originating team as a snapshot, even after its deletion. Losing a
-- membership must never turn a team-managed player into a transferable profile.
ALTER TABLE "jugadores" ADD COLUMN "equipoRegistroId" TEXT;
