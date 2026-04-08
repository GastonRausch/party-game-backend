import { Injectable } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  Game,
  Player,
  Team,
  Round,
  GameType,
  MovieModality,
  MovieEntry,
  ThreeCluesEntry,
  PictionaryEntry,
  AnswerWrongEntry,
  RoundContent,
  SessionConfig,
  QueuedGame,
} from './types';

// ─── Static datasets ──────────────────────────────────────────────────────────
import movieData from './data/guess-the-movie-data.json';
import threeCluesData from './data/three-clues-data.json';
import pictionaryData from './data/pictionary-data.json';
import answerWrongData from './data/answer-wrong-data.json';

const MOVIES = movieData as MovieEntry[];
const THREE_CLUES = threeCluesData as ThreeCluesEntry[];
const PICTIONARY = pictionaryData as PictionaryEntry[];
const ANSWER_WRONG = answerWrongData as AnswerWrongEntry[];

// ─── Team name/avatar pool ────────────────────────────────────────────────────
const TEAM_NAMES = [
  'Los Indomables',
  'Águilas Neon',
  'Pandas Trueno',
  'Búhos Cósmicos',
  'Nutrias en Llamas',
  'Lobos Sombra',
  'Perezosos Cohete',
  'Tigres Eléctricos',
];

const TEAM_AVATARS = ['🦅', '🐼', '🦉', '🦦', '🐺', '🦥', '🐯', '🃏'];

const PLAYER_AVATARS = [
  '🐸', '🦊', '🐻', '🐙', '🦁', '🐷', '🐨', '🦄', '🐵', '🦋', '🐬', '🦚',
];

// ─── Movie modality cycle ─────────────────────────────────────────────────────
const MOVIE_MODALITIES: MovieModality[] = ['actua', 'dialogo', 'personaje'];

// ─── Helpers ──────────────────────────────────────────────────────────────────
function shuffle<T>(arr: T[]): T[] {
  return [...arr].sort(() => Math.random() - 0.5);
}

function pickRandom<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ─── Service ──────────────────────────────────────────────────────────────────
@Injectable()
export class GameService {
  private games = new Map<string, Game>();
  private timerIntervals = new Map<string, NodeJS.Timeout>();
  /** Grace-period timers: deviceId → timeout handle */
  private disconnectTimers = new Map<string, NodeJS.Timeout>();
  /** Grace window before a disconnected player is removed (ms) */
  private readonly GRACE_MS = 15 * 60_000; // 15 minutes

  /** Tracks which movie modality comes next per game (cycles through 3) */
  private movieModalityIndex = new Map<string, number>();

  /** Tracks used content indices per game to avoid repetition */
  private usedMovies = new Map<string, Set<number>>();
  private usedThreeClues = new Map<string, Set<number>>();
  private usedPictionary = new Map<string, Set<number>>();
  private usedAnswerWrong = new Map<string, Set<number>>();

  // ─── Identity helpers ───────────────────────────────────────────────────────

  getRandomAvatar(): string {
    return pickRandom(PLAYER_AVATARS);
  }

  // ─── Game lifecycle ─────────────────────────────────────────────────────────

  createGame(hostSocketId: string, hostName: string, hostAvatar: string, hostDeviceId: string): Game {
    const hostId = uuidv4();
    const host: Player = {
      id: hostId,
      name: hostName,
      avatar: hostAvatar || this.getRandomAvatar(),
      teamId: null,
      socketId: hostSocketId,
      deviceId: hostDeviceId,
    };

    const game: Game = {
      id: uuidv4(),
      hostId,
      players: [host],
      teams: [],
      currentRound: null,
      status: 'lobby',
      sessionConfig: null,
      queue: [],
      roundsCompleted: 0,
    };

    this.games.set(game.id, game);
    return game;
  }

  joinGame(
    gameId: string,
    socketId: string,
    name: string,
    avatar: string,
    deviceId: string,
  ): { game: Game; player: Player } | null {
    const game = this.games.get(gameId);
    if (!game) return null;

    const player: Player = {
      id: uuidv4(),
      name,
      avatar: avatar || this.getRandomAvatar(),
      teamId: null,
      socketId,
      deviceId,
    };

    game.players.push(player);
    return { game, player };
  }

  /**
   * Called on socket disconnect. Marks the player as disconnected and starts a
   * grace-period timer. If they don't reconnect within GRACE_MS the player is
   * permanently removed and `onRemove` is called so the gateway can notify peers.
   */
  markDisconnected(
    socketId: string,
    onRemove: (game: Game, playerId: string) => void,
  ): void {
    for (const game of this.games.values()) {
      const player = game.players.find((p) => p.socketId === socketId);
      if (!player) continue;

      // Cancel any existing grace timer for this device
      this.cancelGraceTimer(player.deviceId);

      player.disconnected = true;

      const timer = setTimeout(() => {
        this.disconnectTimers.delete(player.deviceId);
        // Re-find and remove permanently
        const g = this.games.get(game.id);
        if (!g) return;
        const idx = g.players.findIndex((p) => p.id === player.id);
        if (idx !== -1) {
          const [removed] = g.players.splice(idx, 1);
          for (const team of g.teams) {
            team.players = team.players.filter((p) => p.id !== removed.id);
          }
          onRemove(g, removed.id);
        }
      }, this.GRACE_MS);

      this.disconnectTimers.set(player.deviceId, timer);
      return;
    }
  }

  private cancelGraceTimer(deviceId: string): void {
    const t = this.disconnectTimers.get(deviceId);
    if (t) {
      clearTimeout(t);
      this.disconnectTimers.delete(deviceId);
    }
  }

  /**
   * Called when a client sends a `reconnect` event with their deviceId.
   * If the player exists and is marked disconnected, update their socketId,
   * clear the grace timer, and return the game + player so the gateway can
   * restore the session.
   */
  reconnectPlayer(
    deviceId: string,
    newSocketId: string,
  ): { game: Game; player: Player } | null {
    for (const game of this.games.values()) {
      const player = game.players.find((p) => p.deviceId === deviceId);
      if (!player) continue;

      this.cancelGraceTimer(deviceId);
      player.socketId = newSocketId;
      player.disconnected = false;
      return { game, player };
    }
    return null;
  }

  removePlayer(socketId: string): { game: Game; playerId: string } | null {
    for (const game of this.games.values()) {
      const idx = game.players.findIndex((p) => p.socketId === socketId);
      if (idx !== -1) {
        const [removed] = game.players.splice(idx, 1);
        for (const team of game.teams) {
          team.players = team.players.filter((p) => p.id !== removed.id);
        }
        return { game, playerId: removed.id };
      }
    }
    return null;
  }

  /**
   * Explicit leave: remove the player (or destroy the game if they are the host).
   * Returns the affected game (after removal) and whether it was deleted entirely.
   */
  leaveGame(socketId: string): { game: Game; playerId: string; gameDeleted: boolean } | null {
    for (const game of this.games.values()) {
      const player = game.players.find((p) => p.socketId === socketId);
      if (!player) continue;

      this.cancelGraceTimer(player.deviceId);

      const isHost = player.id === game.hostId;
      if (isHost) {
        // Host leaves → destroy the whole game
        this.deleteGame(game.id);
        return { game, playerId: player.id, gameDeleted: true };
      }

      // Regular player leaves
      const idx = game.players.indexOf(player);
      game.players.splice(idx, 1);
      for (const team of game.teams) {
        team.players = team.players.filter((p) => p.id !== player.id);
      }
      return { game, playerId: player.id, gameDeleted: false };
    }
    return null;
  }

  /**
   * Resets a finished session so the host can configure and start a new one
   * without everyone having to re-join.
   */
  resetSession(gameId: string): Game | null {
    const game = this.games.get(gameId);
    if (!game) return null;
    game.status = 'lobby';
    game.currentRound = null;
    game.sessionConfig = null;
    game.queue = [];
    game.roundsCompleted = 0;
    // Reset team points and round-robin indices
    for (const team of game.teams) {
      team.points = 0;
      team.roundRobinIndex = 0;
    }
    this.stopTimer(gameId);
    this.movieModalityIndex.delete(gameId);
    this.usedMovies.delete(gameId);
    this.usedThreeClues.delete(gameId);
    this.usedPictionary.delete(gameId);
    this.usedAnswerWrong.delete(gameId);
    return game;
  }

  getGame(gameId: string): Game | null {
    return this.games.get(gameId) ?? null;
  }

  getGameBySocketId(socketId: string): Game | null {
    for (const game of this.games.values()) {
      if (game.players.some((p) => p.socketId === socketId)) return game;
    }
    return null;
  }

  isHost(game: Game, socketId: string): boolean {
    const host = game.players.find((p) => p.id === game.hostId);
    return host?.socketId === socketId;
  }

  deleteGame(gameId: string): void {
    this.stopTimer(gameId);
    this.games.delete(gameId);
    this.movieModalityIndex.delete(gameId);
    this.usedMovies.delete(gameId);
    this.usedThreeClues.delete(gameId);
    this.usedPictionary.delete(gameId);
    this.usedAnswerWrong.delete(gameId);
  }

  // ─── Team generation ────────────────────────────────────────────────────────

  generateTeams(gameId: string, teamSize = 3): Team[] | null {
    const game = this.games.get(gameId);
    if (!game) return null;

    const shuffled = shuffle(game.players);
    const teams: Team[] = [];
    const usedNames = new Set<string>();

    let i = 0;
    while (i < shuffled.length) {
      const chunk = shuffled.slice(i, i + teamSize);
      i += teamSize;

      let nameIdx = Math.floor(Math.random() * TEAM_NAMES.length);
      while (usedNames.has(TEAM_NAMES[nameIdx])) {
        nameIdx = (nameIdx + 1) % TEAM_NAMES.length;
      }

      const teamName = TEAM_NAMES[nameIdx];
      usedNames.add(teamName);

      const team: Team = {
        id: uuidv4(),
        name: teamName,
        avatar: TEAM_AVATARS[nameIdx % TEAM_AVATARS.length],
        points: 0,
        players: chunk,
        roundRobinIndex: 0,
      };

      for (const player of chunk) {
        player.teamId = team.id;
      }

      teams.push(team);
    }

    game.teams = teams;
    return teams;
  }

  // ─── Session configuration & queue building ─────────────────────────────────

  /**
   * Host configures the session: how many games and which types.
   * The system builds a shuffled queue assigning teams in round-robin order.
   */
  configureSession(gameId: string, config: SessionConfig): Game | null {
    const game = this.games.get(gameId);
    if (!game) return null;

    game.sessionConfig = config;

    // Build queue: repeat selected game types until we reach totalGames, then shuffle
    const types = config.gameTypes;
    const raw: GameType[] = [];
    for (let i = 0; i < config.totalGames; i++) {
      raw.push(types[i % types.length]);
    }
    const shuffledTypes = shuffle(raw);

    // Assign teams in round-robin
    const queue: QueuedGame[] = shuffledTypes.map((gameType, i) => ({
      gameType,
      teamIndex: i % game.teams.length,
    }));

    game.queue = queue;
    game.roundsCompleted = 0;

    // Reset per-game used-content tracking
    this.movieModalityIndex.set(gameId, 0);
    this.usedMovies.set(gameId, new Set());
    this.usedThreeClues.set(gameId, new Set());
    this.usedPictionary.set(gameId, new Set());
    this.usedAnswerWrong.set(gameId, new Set());

    return game;
  }

  // ─── Content selection (no repetition until pool exhausted) ─────────────────

  private pickUnused<T>(
    pool: T[],
    usedSet: Set<number>,
  ): { item: T; index: number } {
    if (usedSet.size >= pool.length) usedSet.clear(); // reset if exhausted
    let idx: number;
    do {
      idx = Math.floor(Math.random() * pool.length);
    } while (usedSet.has(idx));
    usedSet.add(idx);
    return { item: pool[idx], index: idx };
  }

  private buildContent(gameId: string, gameType: GameType): RoundContent {
    switch (gameType) {
      case 'adivina-la-pelicula': {
        const used = this.usedMovies.get(gameId) ?? new Set<number>();
        this.usedMovies.set(gameId, used);
        const { item } = this.pickUnused(MOVIES, used);

        // Cycle through modalities: act → dialog → character → act …
        const modIdx = this.movieModalityIndex.get(gameId) ?? 0;
        const modality = MOVIE_MODALITIES[modIdx % MOVIE_MODALITIES.length];
        this.movieModalityIndex.set(gameId, modIdx + 1);

        let reveal: string;
        if (modality === 'actua') reveal = item.movie;
        else if (modality === 'dialogo') reveal = pickRandom(item.dialogs);
        else reveal = pickRandom(item.characters);

        return {
          type: 'movie',
          modality,
          movie: item.movie,
          reveal,
          image: item.image,
        };
      }

      case 'tres-pistas-una-palabra': {
        const used = this.usedThreeClues.get(gameId) ?? new Set<number>();
        this.usedThreeClues.set(gameId, used);
        const { item } = this.pickUnused(THREE_CLUES, used);
        return { type: 'three-clues', word: item.word, clues: item.clues };
      }

      case 'pictionary': {
        const used = this.usedPictionary.get(gameId) ?? new Set<number>();
        this.usedPictionary.set(gameId, used);
        const { item } = this.pickUnused(PICTIONARY, used);
        return { type: 'pictionary', word: item.word };
      }

      case 'respuesta-incorrecta-gana': {
        const used = this.usedAnswerWrong.get(gameId) ?? new Set<number>();
        this.usedAnswerWrong.set(gameId, used);
        const { item } = this.pickUnused(ANSWER_WRONG, used);
        return { type: 'answer-wrong', question: item.question };
      }
    }
  }

  // ─── Round management ───────────────────────────────────────────────────────

  /**
   * Advances to the next queued game.
   * Selects the next player via round-robin within the assigned team.
   * Returns the new round (with full content) and the active player's socketId.
   */
  advanceToNextRound(
    gameId: string,
    timerSeconds = 60,
  ): { round: Round; activeSocketId: string } | null {
    const game = this.games.get(gameId);
    if (!game || game.queue.length === 0) return null;

    const next = game.queue.shift()!;
    const team = game.teams[next.teamIndex];
    if (!team || team.players.length === 0) return null;

    // Round-robin player selection
    const playerIdx = team.roundRobinIndex % team.players.length;
    team.roundRobinIndex++;
    const activePlayer = team.players[playerIdx];

    const content = this.buildContent(gameId, next.gameType);

    const round: Round = {
      gameType: next.gameType,
      content,
      activePlayerId: activePlayer.id,
      teamId: team.id,
      status: 'playing',
      timer: timerSeconds,
      timerMax: timerSeconds,
    };

    game.currentRound = round;
    game.status = 'playing';

    return { round, activeSocketId: activePlayer.socketId };
  }

  addPoints(gameId: string, teamId: string, points: number): Team | null {
    const game = this.games.get(gameId);
    if (!game) return null;
    const team = game.teams.find((t) => t.id === teamId);
    if (!team) return null;
    team.points += points;
    return team;
  }

  endRound(gameId: string): Round | null {
    const game = this.games.get(gameId);
    if (!game?.currentRound) return null;
    game.currentRound.status = 'finished';
    game.roundsCompleted++;
    this.stopTimer(gameId);
    return game.currentRound;
  }

  isSessionFinished(game: Game): boolean {
    return (
      game.queue.length === 0 &&
      game.currentRound?.status === 'finished'
    );
  }

  // ─── Timer ──────────────────────────────────────────────────────────────────

  startTimer(
    gameId: string,
    onTick: (remaining: number) => void,
    onEnd: () => void,
  ): void {
    this.stopTimer(gameId);
    const game = this.games.get(gameId);
    if (!game?.currentRound) return;

    const interval = setInterval(() => {
      const g = this.games.get(gameId);
      if (!g?.currentRound || g.currentRound.timer <= 0) {
        this.stopTimer(gameId);
        if (g?.currentRound) {
          g.currentRound.status = 'finished';
          g.roundsCompleted++;
        }
        onEnd();
        return;
      }
      g.currentRound.timer -= 1;
      onTick(g.currentRound.timer);
    }, 1000);

    this.timerIntervals.set(gameId, interval);
  }

  stopTimer(gameId: string): void {
    const interval = this.timerIntervals.get(gameId);
    if (interval) {
      clearInterval(interval);
      this.timerIntervals.delete(gameId);
    }
  }
}
