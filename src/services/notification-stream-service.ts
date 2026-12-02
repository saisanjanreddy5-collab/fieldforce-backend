import type { Response } from "express";

// Live delivery of alerts to open browser tabs (Server-Sent Events). Each
// signed-in tab keeps one GET /api/notifications/stream open; when an alert
// is created for that person it is written straight down every one of their
// open streams, so the bell updates without a page refresh.
//
// This file only holds the open streams of THIS process. Which events to
// send comes through Postgres LISTEN/NOTIFY (notification-service.ts), so an
// alert created anywhere - another server process, a script, a job -
// still reaches every open tab.
//
// The mobile app does not use this: it gets phone push alerts instead and
// reads the same list/count APIs when it opens.

const streams = new Map<string, Set<Response>>();

// nginx closes a proxied connection after 60 s of silence; a comment line
// every 25 s keeps every open stream alive (and lets a dead one be noticed).
const HEARTBEAT_MS = 25_000;
let heartbeat: NodeJS.Timeout | null = null;

function write(res: Response, chunk: string): void {
  try {
    res.write(chunk);
  } catch {
    // The socket is gone - its "close" handler removes it.
  }
}

export function addStream(userId: string, res: Response): void {
  let set = streams.get(userId);
  if (!set) {
    set = new Set();
    streams.set(userId, set);
  }
  set.add(res);
  if (!heartbeat) {
    heartbeat = setInterval(() => {
      for (const userStreams of streams.values()) {
        for (const stream of userStreams) write(stream, ": ping\n\n");
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
  }
}

export function removeStream(userId: string, res: Response): void {
  const set = streams.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) streams.delete(userId);
  if (streams.size === 0 && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

export function hasStream(userId: string): boolean {
  return streams.has(userId);
}

export function connectedUserIds(): string[] {
  return [...streams.keys()];
}

/** Sends one named event to every open tab of this person (no-op if none). */
export function publishToUser(userId: string, event: string, data: unknown): void {
  const set = streams.get(userId);
  if (!set) return;
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) write(res, chunk);
}

/** Sends one event to every open tab of everyone on this process. */
export function publishToAll(event: string, data: unknown): void {
  if (streams.size === 0) return;
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const set of streams.values()) for (const res of set) write(res, chunk);
}

/** Starts an event stream on this response (headers + first message). */
export function openEventStream(res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  // no-transform: the compression middleware skips this response (gzip
  // would hold events back until a buffer fills). X-Accel-Buffering: nginx
  // passes each event on immediately instead of buffering it.
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  // How long the browser waits before reconnecting after a drop.
  write(res, "retry: 5000\n\n");
}

export function writeEvent(res: Response, event: string, data: unknown): void {
  write(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
