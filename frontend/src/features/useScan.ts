import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MapGame } from '../services/gameService';
import { matchesGenre } from './genreFilter';

/** SC 1: time between scan picks. */
export const SCAN_INTERVAL_MS = 5000;

export interface ScanState {
  running: boolean;
  /** The genre filter the scan follows; '' means every game (GV 1). */
  genre: string;
  /** Games the scan can pick from with the current genre. */
  poolSize: number;
  /** The game the scan picked last, or null before the first pick. */
  current: MapGame | null;
  /** Goes up by one on every pick; restarts the countdown bar. */
  step: number;
  start(): void;
  stop(): void;
  /** Pick the next game now and restart the 5 s timer. */
  skip(): void;
}

/**
 * SC 1: picks a random game every 5 seconds and hands it to `onPick`
 * until stopped. With the genre filter (GV 1) on, it only picks games in
 * that genre. It never picks the same game twice in a row. It stops when
 * `games` becomes a different array, such as when another map comes on screen.
 */
export function useScan(
  games: MapGame[] | null,
  genre: string,
  onPick: (game: MapGame) => void,
): ScanState {
  const [running, setRunning] = useState(false);
  const [current, setCurrent] = useState<MapGame | null>(null);
  const [step, setStep] = useState(0);
  const [scannedGames, setScannedGames] = useState(games);
  const onPickRef = useRef(onPick);

  if (scannedGames !== games) {
    setScannedGames(games);
    setRunning(false);
  }

  useEffect(() => {
    onPickRef.current = onPick;
  }, [onPick]);

  // The same rule the map uses to fade games, so scan never lands on a faded one.
  const pool = useMemo(
    () => (games ?? []).filter((game) => matchesGenre(game, genre)),
    [games, genre],
  );

  const pickNext = useCallback(() => {
    if (pool.length === 0) {
      setRunning(false);
      return;
    }
    let index = Math.floor(Math.random() * pool.length);
    if (pool.length > 1 && pool[index].id === current?.id) index = (index + 1) % pool.length;
    const game = pool[index];
    setCurrent(game);
    setStep((value) => value + 1);
    onPickRef.current(game);
  }, [pool, current]);

  // If the genre changes mid-scan, pick from the new genre at once instead of
  // staying up to 5 s on a game that is now faded out.
  const pickNextRef = useRef(pickNext);
  useEffect(() => {
    pickNextRef.current = pickNext;
  }, [pickNext]);
  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  const lastGenre = useRef(genre);
  useEffect(() => {
    if (lastGenre.current === genre) return;
    lastGenre.current = genre;
    if (runningRef.current) pickNextRef.current();
  }, [genre]);

  // One timeout per pick: a new pick (step) restarts the 5 s wait.
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(pickNext, SCAN_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [running, step, pickNext]);

  const start = useCallback(() => {
    if (pool.length === 0) return;
    setRunning(true);
    pickNext();
  }, [pool, pickNext]);

  const stop = useCallback(() => setRunning(false), []);

  return {
    running,
    genre,
    poolSize: pool.length,
    current,
    step,
    start,
    stop,
    skip: pickNext,
  };
}
