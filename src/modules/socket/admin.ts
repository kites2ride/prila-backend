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

/** Drop this process's admin sockets opened with a just-revoked token (logout). Reconnects are refused by the handshake. */
export function disconnectAdminToken(app: FastifyInstance, jti: string): void {
  try {
    const nsp = (app as { io?: FastifyInstance['io'] }).io?.of('/admin');
    if (!nsp) return;
    for (const socket of nsp.sockets.values()) {
      if ((socket.data?.user as { jti?: string } | undefined)?.jti === jti) socket.disconnect(true);
    }
  } catch (err) {
    app.log.warn({ err }, 'admin socket disconnect failed');
  }
}
