// ─── Game type identifiers ───────────────────────────────────────────────────

export type GameType =
  | 'adivina-la-pelicula'   // umbrella: 3 modalities
  | 'tres-pistas-una-palabra'
  | 'pictionary'
  | 'respuesta-incorrecta-gana';

/** Sub-modalities of "Adivina la Película" */
export type MovieModality = 'actua' | 'dialogo' | 'personaje';

// ─── Data shapes from JSON files ────────────────────────────────────────────

export interface MovieEntry {
  movie: string;
  characters: string[];
  dialogs: string[];
  image: string;
}

export interface ThreeCluesEntry {
  word: string;
  clues: string[];
}

export interface PictionaryEntry {
  word: string;
}

export interface AnswerWrongEntry {
  question: string;
}

// ─── Round content (what the active player sees) ─────────────────────────────

export interface MovieRoundContent {
  type: 'movie';
  modality: MovieModality;
  movie: string;
  /** Only populated for the relevant modality */
  reveal: string; // dialog line | character name | movie title (for act)
  image: string;
}

export interface ThreeCluesRoundContent {
  type: 'three-clues';
  word: string;
  clues: string[];
}

export interface PictionaryRoundContent {
  type: 'pictionary';
  word: string;
}

export interface AnswerWrongRoundContent {
  type: 'answer-wrong';
  question: string;
}

export type RoundContent =
  | MovieRoundContent
  | ThreeCluesRoundContent
  | PictionaryRoundContent
  | AnswerWrongRoundContent;

// ─── Players & Teams ─────────────────────────────────────────────────────────

export interface Player {
  id: string;
  name: string;
  avatar: string;
  teamId: string | null;
  socketId: string;
  deviceId: string;
  /** True while the socket is disconnected but within the grace window */
  disconnected?: boolean;
}

export interface Team {
  id: string;
  name: string;
  avatar: string;
  points: number;
  players: Player[];
  /** Index into players[] for the next round-robin turn */
  roundRobinIndex: number;
}

// ─── Round ───────────────────────────────────────────────────────────────────

export type RoundStatus = 'waiting' | 'playing' | 'finished';

export interface Round {
  gameType: GameType;
  /** Full content object – only sent to the active player */
  content: RoundContent;
  activePlayerId: string;
  teamId: string;
  status: RoundStatus;
  /** Countdown in seconds (server-side live value) */
  timer: number;
  /** Starting value – fixed at round creation */
  timerMax: number;
}

// ─── Session queue entry ──────────────────────────────────────────────────────

export interface QueuedGame {
  gameType: GameType;
  /** Which team plays this slot (round-robin across teams) */
  teamIndex: number;
}

// ─── Game (session) ───────────────────────────────────────────────────────────

export interface SessionConfig {
  /** Minimum 3 */
  totalGames: number;
  /** Selected game types (at least 1) */
  gameTypes: GameType[];
}

export interface Game {
  id: string;
  hostId: string;
  players: Player[];
  teams: Team[];
  currentRound: Round | null;
  status: 'lobby' | 'playing' | 'finished';
  /** Config chosen by host before starting */
  sessionConfig: SessionConfig | null;
  /** Shuffled queue of upcoming games */
  queue: QueuedGame[];
  /** How many rounds have been completed */
  roundsCompleted: number;
}
