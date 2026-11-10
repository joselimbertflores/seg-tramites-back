import { INestApplicationContext, UnauthorizedException } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { Server, ServerOptions } from 'socket.io';
import { AuthHttpService } from './services/auth-http.service';
import { AuthSessionService } from './services/auth-session.service';

export class SessionIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly sessions: AuthSessionService,
    private readonly authHttp: AuthHttpService,
  ) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions): Server {
    const server: Server = super.createIOServer(port, {
      ...options,
      ...(this.authHttp.uiOrigin ? { cors: { origin: this.authHttp.uiOrigin, credentials: true } } : {}),
      allowRequest: (request, callback) =>
        callback(null, !request.headers.origin || this.authHttp.trustedOrigins.includes(request.headers.origin)),
    });
    server.use(async (socket, next) => {
      try {
        const { user, session } = await this.sessions.resolve(this.authHttp.read(socket.handshake.headers.cookie));
        socket.data.user = user;
        socket.data.session = session;
        next();
      } catch (error) {
        const failure = new Error(error instanceof UnauthorizedException ? 'session_expired' : 'session_unavailable');
        next(failure);
      }
    });
    server.on('connection', (socket) => {
      const timer = setTimeout(() => {
        socket.emit('sessionExpired');
        socket.disconnect(true);
      }, Math.max(0, socket.data.session.expiresAt.getTime() - Date.now()));
      timer.unref();
      socket.once('disconnect', () => clearTimeout(timer));
    });
    const onDeleted = (id: string) => {
      for (const socket of server.sockets.sockets.values()) {
        if (socket.data.session?._id === id) socket.disconnect(true);
      }
    };
    this.sessions.events.on('deleted', onDeleted);
    server.httpServer.once('close', () => this.sessions.events.off('deleted', onDeleted));
    return server;
  }
}
