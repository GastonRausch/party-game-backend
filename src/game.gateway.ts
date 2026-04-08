import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { GameService } from './game.service';
import { SessionConfig, Round } from './types';

/** Strip content from a round copy so non-active players cannot see it */
function redactRound(round: Round) {
  if (!round) return null;
  return { ...round, content: null };
}

@WebSocketGateway({
  cors: { origin: '*' },
  // Give phones in background more time before the server considers them gone.
  // pingInterval: how often the server pings connected clients (ms)
  // pingTimeout:  how long to wait for a pong before declaring disconnect (ms)
  pingInterval: 10_000,
  pingTimeout: 60_000,
})
export class GameGateway implements OnGatewayDisconnect {
  @WebSocketServer() server: Server;

  constructor(private readonly gameService: GameService) {}

  // ─── Disconnect ─────────────────────────────────────────────────────────────

  handleDisconnect(client: Socket) {
    this.gameService.markDisconnected(client.id, (game, playerId) => {
      this.server.to(game.id).emit('playersUpdated', { players: game.players });
    });
  }

  // ─── createGame ─────────────────────────────────────────────────────────────

  @SubscribeMessage('createGame')
  handleCreateGame(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { name: string; avatar?: string; deviceId: string },
  ) {
    const game = this.gameService.createGame(client.id, data.name, data.avatar ?? '', data.deviceId);
    void client.join(game.id);
    client.emit('gameCreated', { game, playerId: game.players[0].id });
  }

  // ─── joinGame ───────────────────────────────────────────────────────────────

  @SubscribeMessage('joinGame')
  handleJoinGame(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string; name: string; avatar?: string; deviceId: string },
  ) {
    const result = this.gameService.joinGame(data.gameId, client.id, data.name, data.avatar ?? '', data.deviceId);
    if (!result) {
      client.emit('error', { message: 'Partida no encontrada' });
      return;
    }
    void client.join(data.gameId);
    client.emit('joinedGame', { game: result.game, playerId: result.player.id });
    this.server.to(data.gameId).emit('playersUpdated', { players: result.game.players });
  }

  // ─── reconnect ──────────────────────────────────────────────────────────────
  /**
   * Called by a client on connect if they have a stored deviceId.
   * Re-associates the new socket with the existing player and re-joins the room.
   */
  @SubscribeMessage('reconnectPlayer')
  handleReconnectPlayer(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { deviceId: string },
  ) {
    const result = this.gameService.reconnectPlayer(data.deviceId, client.id);
    if (!result) {
      // No matching player found — nothing to restore
      client.emit('reconnectFailed', {});
      return;
    }
    const { game, player } = result;
    void client.join(game.id);

    // Determine what screen the player should be on
    const isActivePlayer =
      game.currentRound?.status === 'playing' &&
      game.currentRound.activePlayerId === player.id;

    const round = game.currentRound
      ? isActivePlayer
        ? game.currentRound
        : redactRound(game.currentRound)
      : null;

    const screen: string =
      game.status === 'lobby'
        ? 'lobby'
        : game.currentRound?.status === 'playing'
        ? 'game'
        : 'result';

    client.emit('reconnected', {
      game: { ...game, currentRound: round },
      playerId: player.id,
      screen,
    });

    // Let others know the player is back (clears the "disconnected" look if we add that later)
    this.server.to(game.id).emit('playersUpdated', { players: game.players });
  }

  // ─── generateTeams ──────────────────────────────────────────────────────────

  @SubscribeMessage('generateTeams')
  handleGenerateTeams(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede generar equipos' });
      return;
    }
    const teams = this.gameService.generateTeams(data.gameId);
    if (!teams) { client.emit('error', { message: 'Error al generar equipos' }); return; }
    this.server.to(data.gameId).emit('teamsUpdated', { teams, players: game.players });
  }

  // ─── configureSession ───────────────────────────────────────────────────────
  /**
   * Host picks:
   *   - totalGames  (≥ 3)
   *   - gameTypes   (array of GameType identifiers)
   * The backend builds and shuffles the queue automatically.
   */
  @SubscribeMessage('configureSession')
  handleConfigureSession(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string; config: SessionConfig },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede configurar la sesión' });
      return;
    }
    if (!game.teams.length) {
      client.emit('error', { message: 'Genera los equipos primero' });
      return;
    }
    if (data.config.totalGames < 3) {
      client.emit('error', { message: 'Mínimo 3 juegos por sesión' });
      return;
    }
    const updated = this.gameService.configureSession(data.gameId, data.config);
    if (!updated) { client.emit('error', { message: 'Error al configurar la sesión' }); return; }
    this.server.to(data.gameId).emit('sessionConfigured', {
      config: updated.sessionConfig,
      queueLength: updated.queue.length,
    });
  }

  // ─── startNextRound ─────────────────────────────────────────────────────────
  /**
   * Host triggers the next round. The system picks the game from the queue,
   * selects the player via round-robin and builds the content automatically.
   */
  @SubscribeMessage('startNextRound')
  handleStartNextRound(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string; timerSeconds?: number },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede iniciar una ronda' });
      return;
    }
    if (!game.sessionConfig) {
      client.emit('error', { message: 'Configura la sesión primero' });
      return;
    }
    if (game.queue.length === 0) {
      client.emit('error', { message: 'No quedan más rondas en la cola' });
      return;
    }

    const result = this.gameService.advanceToNextRound(data.gameId, data.timerSeconds ?? 60);
    if (!result) { client.emit('error', { message: 'Error al iniciar la ronda' }); return; }

    const { round, activeSocketId } = result;

    // Send full content only to the active player
    const activeSocket = this.server.sockets.sockets.get(activeSocketId);
    activeSocket?.emit('roundStarted', {
      round,
      roundsLeft: game.queue.length,
    });

    // Everyone else (including host) gets a redacted copy (no content)
    const redacted = redactRound(round);
    this.server.to(data.gameId).except(activeSocketId).emit('roundStarted', {
      round: redacted,
      roundsLeft: game.queue.length,
    });
  }

  // ─── addPoints ──────────────────────────────────────────────────────────────

  @SubscribeMessage('addPoints')
  handleAddPoints(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string; teamId: string; points: number },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede asignar puntos' });
      return;
    }
    const team = this.gameService.addPoints(data.gameId, data.teamId, data.points);
    if (!team) { client.emit('error', { message: 'Equipo no encontrado' }); return; }
    this.server.to(data.gameId).emit('scoreUpdated', { teams: game.teams });
  }

  // ─── startTimer ─────────────────────────────────────────────────────────────

  @SubscribeMessage('startTimer')
  handleStartTimer(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede iniciar el cronómetro' });
      return;
    }

    this.gameService.startTimer(
      data.gameId,
      (remaining) => {
        this.server.to(data.gameId).emit('timerUpdate', { remaining });
      },
      () => {
        // Timer ran out → round ends automatically
        this.server.to(data.gameId).emit('roundEnded', {
          round: game.currentRound,
          teams: game.teams,
          sessionFinished: this.gameService.isSessionFinished(game),
          roundsLeft: game.queue.length,
        });
      },
    );
  }

  // ─── endRound ───────────────────────────────────────────────────────────────

  @SubscribeMessage('endRound')
  handleEndRound(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede terminar la ronda' });
      return;
    }
    const round = this.gameService.endRound(data.gameId);
    if (!round) { client.emit('error', { message: 'No hay ronda activa' }); return; }

    this.server.to(data.gameId).emit('roundEnded', {
      round,
      teams: game.teams,
      sessionFinished: this.gameService.isSessionFinished(game),
      roundsLeft: game.queue.length,
    });
  }

  // ─── leaveGame ──────────────────────────────────────────────────────────────

  @SubscribeMessage('leaveGame')
  handleLeaveGame(@ConnectedSocket() client: Socket) {
    const result = this.gameService.leaveGame(client.id);
    if (!result) return;

    const { game, playerId, gameDeleted } = result;

    // Tell the leaving client they're cleared
    client.emit('leftGame', {});

    if (gameDeleted) {
      // Host left → notify everyone that the game is gone
      this.server.to(game.id).emit('gameEnded', { reason: 'El anfitrión abandonó la partida' });
    } else {
      // Regular player left → update the room
      this.server.to(game.id).emit('playersUpdated', { players: game.players });
    }

    void client.leave(game.id);
  }

  // ─── resetSession ───────────────────────────────────────────────────────────

  @SubscribeMessage('resetSession')
  handleResetSession(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { gameId: string },
  ) {
    const game = this.gameService.getGame(data.gameId);
    if (!game) { client.emit('error', { message: 'Partida no encontrada' }); return; }
    if (!this.gameService.isHost(game, client.id)) {
      client.emit('error', { message: 'Solo el anfitrión puede reiniciar la sesión' });
      return;
    }
    const updated = this.gameService.resetSession(data.gameId);
    if (!updated) { client.emit('error', { message: 'Error al reiniciar la sesión' }); return; }
    this.server.to(data.gameId).emit('sessionReset', { game: updated });
  }
}
