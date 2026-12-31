import { ForbiddenError } from '../../utils/errors';

type PlayerOwnership = { userId?: string | null; equipoRegistroId?: string | null };

export function managedTeamId(player: PlayerOwnership): string | null {
  return !player.userId ? player.equipoRegistroId ?? null : null;
}

export function assertPlayerCanJoinTeam(player: PlayerOwnership, equipoId: string) {
  const teamId = managedTeamId(player);
  if (teamId && teamId !== equipoId) {
    throw new ForbiddenError('Este jugador pertenece exclusivamente a su equipo de registro. Para jugar en otros equipos debe crear una cuenta y solicitar a soporte la vinculación de su perfil');
  }
}
