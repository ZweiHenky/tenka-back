// Fictional, deterministic design fixtures. Never query production metrics here.
const snapshotAt = '2026-11-25T18:00:00.000Z';
const day = 86_400_000;
const names = ['Alejandro Ruiz', 'Mariana Torres', 'Diego Hernández', 'Valeria López', 'Carlos Mendoza', 'Sofía Ramírez', 'Luis García', 'Camila Flores', 'Andrés Castillo', 'Daniela Reyes', 'Miguel Santos', 'Paula Navarro'];
const cities = ['Ciudad de México', 'Monterrey', 'Guadalajara', 'Puebla'];
const leagueNames = ['Liga Nocturna', 'Premier Norte', 'Copa del Pacífico', 'Liga Metropolitana', 'Fútbol de Barrio', 'Liga Universitaria', 'Copa Independencia', 'Liga del Valle', 'Premier Femenil', 'Liga Dominical', 'Copa Juvenil', 'Liga del Sur'];
const states = ['En curso', 'Abierta', 'En curso', 'Finalizada', 'Borrador', 'En curso'];
const users = Array.from({ length: 48 }, (_, i) => ({
  id: `demo-user-${i + 1}`,
  name: `${names[i % names.length]}${i >= names.length ? ` ${['Ortega', 'Vega', 'Luna'][Math.floor(i / names.length) - 1]}` : ''}`,
  email: `usuario${i + 1}@example.com`,
  role: i < 12 ? 'LIGA' : 'CAPITAN',
  city: cities[i % cities.length]!,
  createdAt: new Date(Date.parse(snapshotAt) - (89 - Math.floor(i * 89 / 47)) * day).toISOString(),
  lastActiveAt: new Date(Date.parse(snapshotAt) - (i < 28 ? 0 : i < 44 ? 1 + i % 6 : 8 + i % 7) * day).toISOString(),
}));
const leagues = leagueNames.map((name, i) => ({
  id: `demo-league-${i + 1}`, name, ownerId: users[i]!.id,
  city: cities[i % cities.length]!, state: states[i % states.length]!,
  divisions: 1 + i % 4, teams: 8 + i % 5 * 2, players: (8 + i % 5 * 2) * 12,
  matches: i === 4 || i === 10 ? 0 : 24 + i * 8,
  plan: i % 3 === 0 ? 'Plan 1' : 'Gratis',
  createdAt: users[i]!.createdAt,
}));
const subscriptions = leagues.map((league, i) => ({
  id: `demo-sub-${i + 1}`, userId: league.ownerId, leagueId: league.id,
  plan: league.plan, status: league.plan === 'Gratis' ? 'Sin suscripción' : i === 9 ? 'No renueva' : 'Activa',
  monthlyAmount: league.plan === 'Gratis' ? 0 : 500,
  renewsAt: league.plan === 'Gratis' ? null : new Date(Date.parse(snapshotAt) + (3 + i * 2) * day).toISOString(),
}));
const trend = Array.from({ length: 90 }, (_, i) => {
  const date = new Date(Date.parse(snapshotAt) - (89 - i) * day).toISOString();
  const registered = users.filter(user => user.createdAt <= date).length;
  return { date, registered, active: Math.min(registered, 6 + Math.floor(i / 5) + i % 7), matches: i % 7 > 3 ? 8 + i % 12 : 2 + i % 5 };
});

export const dashboardExample = {
  mode: 'example' as const, snapshotAt, users, leagues, subscriptions, trend,
  usage: { daily: 28, weekly: 44, monthly: 48, retention: [100, 79, 67, 58], platforms: [{ name: 'Android', value: 36 }, { name: 'iOS', value: 12 }] },
  services: [
    { name: 'API · Railway', status: 'Operativo', latency: '124 ms', detail: 'Servicio HTTP disponible' },
    { name: 'PostgreSQL · Neon', status: 'Operativo', latency: '38 ms', detail: 'Conexión y consultas disponibles' },
    { name: 'OneSignal', status: 'Atención', latency: '420 ms', detail: '2 notificaciones requieren revisión' },
    { name: 'Cloudinary', status: 'Operativo', latency: '186 ms', detail: 'Entrega de imágenes disponible' },
  ],
  queues: [
    { name: 'Notificaciones', pending: 6, failed: 2 },
    { name: 'Limpieza de imágenes', pending: 3, failed: 0 },
    { name: 'Eventos de pagos', pending: 0, failed: 0 },
  ],
  catalogs: [
    { id: 'cat-1', group: 'Categorías', name: 'Libre', code: 'LIBRE', description: 'Sin restricción de edad' },
    { id: 'cat-2', group: 'Categorías', name: 'Femenil', code: 'FEMENIL', description: 'Competencia femenil' },
    { id: 'cat-3', group: 'Categorías', name: 'Juvenil', code: 'JUVENIL', description: 'Competencia juvenil' },
    { id: 'type-1', group: 'Modalidades', name: 'Fútbol 7', code: 'FUTBOL_7', description: 'Siete jugadores por equipo' },
    { id: 'type-2', group: 'Modalidades', name: 'Soccer', code: 'SOCCER', description: 'Once jugadores por equipo' },
    ...['BORRADOR', 'ABIERTA', 'EN_CURSO', 'FINALIZADA', 'CANCELADA'].map((code, i) => ({ id: `state-${i}`, group: 'Estados', name: ['Borrador', 'Abierta', 'En curso', 'Finalizada', 'Cancelada'][i]!, code, description: code === 'BORRADOR' ? 'División no pública' : 'División visible públicamente' })),
  ],
};
