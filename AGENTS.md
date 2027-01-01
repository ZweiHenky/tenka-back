# Tenka · backend

API Express y TypeScript, PostgreSQL con Prisma y Better Auth. Usa **pnpm** desde `backend/`.
Respeta los cambios locales. No instales dependencias sin autorización.

## Comandos habituales

| Tarea | Comando |
| --- | --- |
| Desarrollo local | `pnpm dev` |
| Tipos sin emitir archivos | `pnpm exec tsc --noEmit` |
| Compilar, incluida generación Prisma | `pnpm build` |
| Pruebas unitarias | `pnpm test` o `pnpm test src/modules/jugador` |
| Seguridad de scripts de base de datos | `pnpm test:db-safety` |
| Integración con PostgreSQL aislado | `pnpm test:integration src/modules/jugador` |
| Validar esquema y generar cliente | `pnpm db:validate` y `pnpm db:generate` |
| Estado de migraciones de desarrollo | `pnpm db:status:dev` |
| Auditoría de vínculos e índices (solo lectura) | `pnpm db:audit:dev` o `pnpm db:audit:preview` en Railway staging |

Para otros scripts consulta `package.json`. No ejecutes seeds, mantenimiento, migraciones
ni tareas de cobro como comprobación rutinaria.

## Base de datos y producción

Lee [DATABASE-SAFETY.md](../DATABASE-SAFETY.md) antes de acceder a una base o tocar sus scripts.
Si falta la guía compartida, conserva estas restricciones y solicita la guía antes de una operación destructiva.

- Usa exclusivamente los comandos `pnpm db:*` documentados. Está prohibido invocar Prisma CLI
  directamente. Los seeds y scripts de desarrollo pasan por `scripts/development-script.mjs`.
  Usa los controles específicos de cada ambiente para promoción de catálogo y migraciones.
- En local exige `APP_ENV=local` y `DB_TARGET=development`. El servidor usa `DEV_DATABASE_URL`
  pooled; migraciones usan `DEV_DIRECT_DATABASE_URL` directa del mismo destino.
  `SHADOW_DATABASE_URL` debe ser independiente. No sustituyas una URL faltante por otra.
- No ejecutes producción automáticamente. Requiere autorización explícita, entorno Railway
  correcto, controles del script y snapshot confirmado. No imprimas URLs con credenciales,
  archivos `.env`, tokens ni claves. Consulta [recuperación](../DATABASE-RECOVERY.md) ante bloqueos.
- No alteres migraciones aplicadas. Crea una migración nueva y revisa los datos existentes,
  índices, claves foráneas y compatibilidad con versiones desplegadas antes de aplicarla.
- `prisma/schema.prisma` define los modelos. El cliente se genera en `src/generated/prisma/`.
  Usa la instancia compartida de `src/config/database.ts` con el adaptador PostgreSQL.
  No edites archivos generados ni abras conexiones paralelas para saltarte las guardas.

### Pruebas de integración

- El runner recrea `tenka_integration`. Exige `TEST_DATABASE_URL` directa y `btree_gist`.
  Puede compartir la base de desarrollo descartable con aislamiento de esquema.
  Nunca compartas destino con preview, producción, shadow o los destinos efímeros protegidos.
- Mantén las comprobaciones de `schema`, `search_path` y `current_schema()` antes del DDL.
  Para SQL crudo usa `configureRawQuerySchema` dentro de la transacción. Rechaza `public`.
  El SQL destructivo se centraliza en `src/test/integration/`; queda prohibido en
  `*.integration.test.ts`, incluido `$executeRawUnsafe`.
- Conserva la excepción de migración histórica en `vitest.integration.global-setup.ts`.
  Si falla el arranque, informa el bloqueo. No desactives las guardas.
- Aísla registros por prueba. Usa el reloj de PostgreSQL para límites temporales de la base
  y `pg_locks` para verificar contención real. Un temporizador fijo no demuestra que haya espera.

## Arquitectura y contratos

- `src/app.ts` monta middleware, autenticación, rutas y errores. `src/index.ts` inicia el servidor,
  controla tiempos de espera y coordina el cierre. `src/maintenance.ts` procesa tareas pendientes.
- Sigue la estructura del módulo en `src/modules/`: rutas, controlador, validación, servicio
  y repositorio cuando corresponda. Reutiliza utilidades de `src/utils/` y el cliente transaccional.
- Valida entradas con Zod. Usa `firstIssueMessage` para identificar el campo, `AppError` y sus
  subclases para errores previstos, y `ok`, `created` o `noContent` para respuestas.
  Conserva el contrato `{ success, data?, message?, error? }` y los códigos HTTP del endpoint.
- Las respuestas públicas deben proyectar solo los campos necesarios. Comprueba relaciones
  anidadas, listas, búsquedas, exportaciones y consultas por ID. App y landing pueden desplegarse
  con versiones distintas del servidor.
- Better Auth en `src/auth.ts` usa acceso social Google y Apple cuando está configurado.
  Mantén los orígenes confiables, CORS y cookies seguros. Las rutas privadas exigen sesión,
  rol y comprobación de propiedad según el recurso. El panel privado tiene autorización propia.
- Preserva límites por ruta, trazabilidad por petición y redacción en Pino y Sentry.
  Nunca registres cuerpos sensibles, coordenadas, secretos, números de teléfono o datos de pagos.
  Consulta [límites](../REQUEST-LIMITS.md) y [observabilidad](../OBSERVABILITY.md).

## Escrituras y reglas deportivas

- Mantén autorizaciones, límites del plan, validaciones y escrituras relacionadas dentro de
  la misma transacción. Respeta el orden de bloqueos del módulo y relee datos tras adquirirlos.
  Conserva claves de idempotencia y restricciones de PostgreSQL al gestionar reintentos.
- El calendario se bloquea por liga mediante `acquireLeagueScheduleLock`. Antes de cambiar
  canchas, partidos o duración, considera conflictos entre divisiones. Toma el bloqueo de
  calendario antes del bloqueo de fila de medios. Consulta [Programación](../docs/SCHEDULING.md).
- `Jugador.userId` vincula la cuenta. `Jugador.telefono` es privado y único entre perfiles.
  Solo se valida el formato, sin OTP ni vinculación automática. Devuelve `telefonoRegistrado`
  y usa código público o QR para buscar. El perfil sin cuenta pertenece al equipo de origen.
  Correcciones y vinculación requieren soporte y auditoría. Ver [Identidad](../docs/PLAYER-IDENTITY.md).
- El dorsal pertenece a `EquipoJugador`. Sincroniza `DivisionJugador` cuando corresponda
  y preserva las instantáneas de participaciones y anotaciones históricas.
- Usa códigos estables de estado y competencia. Respeta visibilidad de borradores, restricciones
  de escritura, elegibilidad y archivo de títulos. Ver [Competencia](../docs/COMPETITION.md).
- Comparte las validaciones de resultados entre sesión y enlace arbitral. Una excepción del
  administrador no debe quedar disponible por token. Preserva el historial al desactivar opciones.
  Consulta [Registro](../docs/MATCH-REGISTRATION.md) y [Tarjetas](../docs/MATCH-CARDS.md).
- Ligas cercanas: conserva filtros de visibilidad en la misma consulta de distancia,
  paginación determinista y orden al hidratar resultados. Sin coordenadas conserva el listado normal.

## Servicios y operaciones

- Para cuotas usa `src/utils/managementLimits.ts` y `src/modules/billing/leaguePlan.ts`.
  Solo Gratis y Plan 1 forman el catálogo de lanzamiento. No reactives productos históricos.
  Revisa [política comercial](../docs/MONETIZATION-ADS.md) y [operaciones](../docs/billing/OPERATIONS.md).
- Al adjuntar o sustituir imágenes, valida propietario y tipo de recurso, bloquea el destino
  y programa la limpieza de archivos anteriores con el servicio de medios.
- Encola trabajos durables en la transacción y señala al procesador después del commit.
  Conserva idempotencia, reintentos y recuperación al arrancar. Ver [procesos](BACKGROUND-JOBS.md)
  y [notificaciones](../docs/NOTIFICATIONS.md).
- Para cambios en el panel o medición de plataforma consulta [Panel privado](../landing/ADMIN-DASHBOARD.md).

## Antes de entregar

Ejecuta pruebas del módulo y tipos. Añade pruebas de autorización y errores cuando cambie
una ruta, y de integración cuando dependas de restricciones o concurrencia reales.
Documenta verificaciones pendientes. Actualiza la regla vigente o la guía temática;
`CLAUDE.md` únicamente importa este archivo.
