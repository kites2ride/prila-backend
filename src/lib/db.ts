import mongoose from 'mongoose';
import { env } from '../config/env.js';

/** Server-side time limit for heavy admin / list queries, so a slow one is stopped instead of holding a pool connection. */
export const HEAVY_QUERY_MAX_MS = 10_000;

export async function connectDb(uri = env().MONGODB_URI): Promise<typeof mongoose> {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5_000,
    connectTimeoutMS: 10_000,
    socketTimeoutMS: 30_000,
  });
  return mongoose;
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}

/** True when MongoDB answers a ping within `timeoutMs`. `readyState` alone stays 1 for a while after the server stops answering. */
export async function pingDb(timeoutMs = 2_000): Promise<boolean> {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      mongoose.connection.db.command({ ping: 1 }).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
