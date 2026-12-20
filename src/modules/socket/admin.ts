import type { FastifyInstance } from 'fastify';

/** Room every connected admin-panel socket (namespace `/admin`) joins. */
export const ADMIN_ROOM = 'admins';

/** Fire-and-forget broadcast to connected admin clients. Never throws: REST stays the source of truth. */
export function emitToAdmins(app: FastifyInstance, event: string, payload: unknown): void {
  try {
    (app as { io?: FastifyInstance['io'] }).io?.of('/admin').to(ADMIN_ROOM).emit(event, payload);
  } catch (err) {
    app.log.warn({ err, event }, 'admin socket emit failed');
  }
}
