import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { Prisma } from '../../generated/prisma/client';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';
import { PAGE_SIZE, type DashboardQuery } from './validator';
import { adFreeIsActive } from '../billing/adFreePolicy';

const environment = () => env.APP_ENV === 'production' ? 'PRODUCTION' as const : 'PREVIEW' as const;
const ownerSelect = {
  id: true, name: true, email: true, rol: true,
  managementSelection: { select: { leagueId: true } },
  _count: { select: { ligas: true } },
  billingAccount: { select: { detachedAt: true, adFreeCoverage: { select: {
    environment: true, planCode: true, activeUntil: true, blockedReason: true, willRenew: true, verifiedAt: true,
  } } } },
} satisfies Prisma.UserSelect;

export function coverageFor(owner: Prisma.UserGetPayload<{ select: typeof ownerSelect }>, now: Date) {
  const coverage = owner.billingAccount?.adFreeCoverage.find(c => c.environment === environment());
  const paid = !!env.BILLING_AD_FREE_ENABLED && owner.rol !== 'CAPITAN' && !owner.billingAccount?.detachedAt
    && coverage?.planCode === 'PLAN_1' && adFreeIsActive(coverage, now);
  return { coverage, paid };
}

const pageArgs = (query: DashboardQuery) => ({ skip: (query.page - 1) * PAGE_SIZE, take: PAGE_SIZE });
const pageResult = <T>(items: T[], total: number, query: DashboardQuery) => ({ items, total, page: query.page, pageSize: PAGE_SIZE });
const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });

export const dashboardRepository = {
  findViewer(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true, name: true, email: true, emailVerified: true,
        accounts: { where: { providerId: 'google' }, select: { id: true }, take: 1 },
      },
    });
  },

  async users(query: DashboardQuery) {
    const where: Prisma.UserWhereInput = {
      ...(query.search && { OR: [{ name: contains(query.search) }, { email: contains(query.search) }] }),
      ...(query.category !== 'Todas' && { rol: query.category as 'LIGA' | 'CAPITAN' | 'ADMINISTRADOR' }),
    };
    return prisma.$transaction(async tx => {
      const total = await tx.user.count({ where });
      const users = await tx.user.findMany({ where, ...pageArgs(query), orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: {
        id: true, name: true, email: true, rol: true, createdAt: true,
        _count: { select: { ligas: true, equipos: true } },
      } });
      return pageResult(users.map(u => ({ id: u.id, name: u.name || 'Sin nombre', email: u.email, role: u.rol,
        createdAt: u.createdAt.toISOString(), leagues: u._count.ligas, teams: u._count.equipos })), total, query);
    }, { isolationLevel: 'RepeatableRead' });
  },

  async leagues(query: DashboardQuery) {
    const where: Prisma.LigaWhereInput = {
      ...(query.search && { OR: [{ nombre: contains(query.search) }, { user: { name: contains(query.search) } },
        { ubicacion: { nombreCompleto: contains(query.search) } }] }),
      ...(query.category !== 'Todas' && { divisiones: { some: { estadoLiga: { codigo: query.category } } } }),
    };
    return prisma.$transaction(async tx => {
      await configureRawQuerySchema(tx);
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      const total = await tx.liga.count({ where });
      const leagues = await tx.liga.findMany({ where, ...pageArgs(query), orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: {
        id: true, nombre: true, createdAt: true, ubicacion: { select: { nombreCompleto: true } }, user: { select: ownerSelect },
        divisiones: { select: { id: true, nombre: true, estadoLiga: { select: { nombre: true, codigo: true } } } },
      } });
      // Count each team/player/match once per league, including playoff matches also attached to a jornada.
      const ids = leagues.map(l => l.id);
      const counts = ids.length ? await tx.$queryRaw<Array<{ id: string; teams: number; players: number; matches: number }>>(Prisma.sql`
        SELECT l.id,
          (SELECT COUNT(DISTINCT de."equipoId")::int FROM divisiones d JOIN divisiones_equipos de ON de."divisionId" = d.id WHERE d."ligaId" = l.id) AS teams,
          (SELECT COUNT(DISTINCT dj."jugadorId")::int FROM divisiones d JOIN divisiones_jugadores dj ON dj."divisionId" = d.id WHERE d."ligaId" = l.id) AS players,
          (SELECT COUNT(*)::int FROM partidos p LEFT JOIN jornadas j ON j.id = p."jornadaId" LEFT JOIN rondas_playoff r ON r.id = p."rondaPlayoffId"
            WHERE EXISTS (SELECT 1 FROM divisiones d WHERE d."ligaId" = l.id AND (d.id = j."divisionId" OR d.id = r."divisionId"))) AS matches
        FROM ligas l WHERE l.id IN (${Prisma.join(ids)})`) : [];
      return pageResult(leagues.map(l => {
        const selected = l.user.managementSelection ? l.user.managementSelection.leagueId === l.id : l.user._count.ligas === 1;
        return { id: l.id, name: l.nombre, ownerId: l.user.id, ownerName: l.user.name || 'Sin nombre', city: l.ubicacion.nombreCompleto,
          divisions: l.divisiones.length, divisionDetails: l.divisiones.map(d => ({ id: d.id, name: d.nombre, state: d.estadoLiga.nombre, code: d.estadoLiga.codigo })),
          states: [...new Set(l.divisiones.map(d => d.estadoLiga.nombre))],
          plan: selected && coverageFor(l.user, now).paid ? 'Plan 1' : 'Gratis', createdAt: l.createdAt.toISOString(),
          teams: 0, players: 0, matches: 0, ...counts.find(c => c.id === l.id),
        };
      }), total, query);
    }, { isolationLevel: 'RepeatableRead' });
  },

  async subscriptions(query: DashboardQuery) {
    return prisma.$transaction(async tx => {
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      const active: Prisma.UserWhereInput = env.BILLING_AD_FREE_ENABLED ? { billingAccount: { detachedAt: null, adFreeCoverage: { some: {
        environment: environment(), planCode: 'PLAN_1', blockedReason: null, activeUntil: { gt: now },
      } } } } : { id: { in: [] } };
      const where: Prisma.UserWhereInput = { rol: 'LIGA',
        ...(query.search && { OR: [{ name: contains(query.search) }, { email: contains(query.search) }] }),
        ...(query.category === 'Plan 1' ? active : query.category === 'Gratis' ? { NOT: active } : {}),
      };
      const total = await tx.user.count({ where });
      const users = await tx.user.findMany({ where, ...pageArgs(query), orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: ownerSelect });
      return pageResult(users.map(u => {
        const { coverage, paid } = coverageFor(u, now);
        return { id: u.id, name: u.name || 'Sin nombre', email: u.email, plan: paid ? 'Plan 1' : 'Gratis',
          status: paid ? coverage?.willRenew === false ? 'No renueva' : coverage?.willRenew === true ? 'Activa' : 'Renovación sin confirmar'
            : coverage?.blockedReason ? 'Requiere revisión' : 'Sin cobertura activa',
          activeUntil: paid ? coverage!.activeUntil!.toISOString() : null,
          verifiedAt: coverage?.verifiedAt.toISOString() ?? null,
        };
      }), total, query);
    }, { isolationLevel: 'RepeatableRead' });
  },

  async snapshot() {
    return prisma.$transaction(async tx => {
      await configureRawQuerySchema(tx);
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      const [users, leagues, divisions, teams, players, matches, organizers, captains, inProgress, cities, paid, categories, types, states, formats, media, tags, notifications] = await Promise.all([
        tx.user.count(), tx.liga.count(), tx.division.count(), tx.equipo.count(), tx.jugador.count(), tx.partido.count(),
        tx.user.count({ where: { rol: 'LIGA' } }), tx.user.count({ where: { rol: 'CAPITAN' } }),
        tx.liga.count({ where: { divisiones: { some: { estadoLiga: { codigo: 'EN_CURSO' } } } } }),
        tx.ubicacion.count({ where: { ligas: { some: {} } } }),
        env.BILLING_AD_FREE_ENABLED ? tx.billingAdFreeCoverage.count({ where: { environment: environment(), planCode: 'PLAN_1', blockedReason: null,
          activeUntil: { gt: now }, billingAccount: { detachedAt: null, user: { rol: 'LIGA' } } } }) : Promise.resolve(0),
        tx.categoria.findMany({ select: { id: true, nombre: true }, orderBy: { nombre: 'asc' } }),
        tx.tipo.findMany({ select: { id: true, nombre: true }, orderBy: { nombre: 'asc' } }),
        tx.estadoLiga.findMany({ select: { id: true, nombre: true, codigo: true }, orderBy: { nombre: 'asc' } }),
        tx.tipoCompetencia.findMany({ select: { id: true, nombre: true, codigo: true }, orderBy: { nombre: 'asc' } }),
        tx.mediaDeletionJob.groupBy({ by: ['status'], _count: true }),
        tx.oneSignalTagCleanupJob.groupBy({ by: ['status'], _count: true }),
        tx.notificationOutbox.groupBy({ by: ['status'], _count: true }),
      ]);
      // UTC calendar buckets; current users only (deleted accounts are not reconstructed).
      const daily = await tx.$queryRaw<Array<{ date: string; registered: number; matches: number }>>`
        WITH days AS (SELECT generate_series(date_trunc('day', ${now}::timestamp) - INTERVAL '89 days', date_trunc('day', ${now}::timestamp), INTERVAL '1 day') AS day),
        registrations AS (SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS n FROM "User" WHERE "createdAt" >= date_trunc('day', ${now}::timestamp) - INTERVAL '89 days' GROUP BY 1),
        games AS (SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS n FROM partidos WHERE "createdAt" >= date_trunc('day', ${now}::timestamp) - INTERVAL '89 days' GROUP BY 1)
        SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COALESCE(registrations.n, 0)::int AS registered, COALESCE(games.n, 0)::int AS matches
        FROM days LEFT JOIN registrations USING (day) LEFT JOIN games USING (day) ORDER BY days.day`;
      const [platforms] = await tx.$queryRaw<Array<{ androidOnly: number; iosOnly: number; both: number; unknown: number }>>`
        WITH observed AS (
          SELECT "userId", bool_or(platform = 'ANDROID') AS android, bool_or(platform = 'IOS') AS ios
          FROM user_platform_observations GROUP BY "userId"
        )
        SELECT COUNT(*) FILTER (WHERE o.android AND NOT o.ios)::int AS "androidOnly",
          COUNT(*) FILTER (WHERE o.ios AND NOT o.android)::int AS "iosOnly",
          COUNT(*) FILTER (WHERE o.android AND o.ios)::int AS both,
          COUNT(*) FILTER (WHERE o."userId" IS NULL)::int AS unknown
        FROM "User" u LEFT JOIN observed o ON o."userId" = u.id`;
      let accumulated = users - daily.reduce((sum, d) => sum + d.registered, 0);
      const queue = (name: string, rows: Array<{ status: string; _count: number }>) => ({ name,
        pending: rows.filter(r => ['PENDING', 'LEASED', 'PROCESSING'].includes(r.status)).reduce((s, r) => s + r._count, 0),
        failed: rows.filter(r => r.status === 'DEAD').reduce((s, r) => s + r._count, 0),
      });
      const catalog = (group: string, rows: Array<{ id: string; nombre: string; codigo?: string }>) => rows.map(c => ({ id: `${group}:${c.id}`, group, name: c.nombre, code: c.codigo ?? '', description: c.codigo ? 'Código estable de la aplicación' : '' }));
      return { mode: 'live' as const, snapshotAt: now.toISOString(), environment: environment(),
        totals: { users, leagues, divisions, teams, players, matches, organizers, captains, inProgress, locations: cities, paid },
        platforms,
        trend: daily.map(d => ({ date: d.date, registered: accumulated += d.registered, newUsers: d.registered, matches: d.matches })),
        queues: [queue('Notificaciones', notifications), queue('Limpieza de imágenes', media), queue('Sincronización de etiquetas', tags)],
        catalogs: [...catalog('Categorías', categories), ...catalog('Modalidades', types), ...catalog('Estados', states), ...catalog('Formatos', formats)],
      };
    }, { isolationLevel: 'RepeatableRead', timeout: 15000 });
  },
};
