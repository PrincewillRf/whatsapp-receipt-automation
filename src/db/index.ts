import { config } from '../config.js';
import { PostgresRepository } from './postgres.js';
import type { DatabaseRepository } from './repository.js';
import { SqliteRepository } from './sqlite.js';

let instance: DatabaseRepository | null = null;

export function getDbMode(): 'postgres' | 'sqlite' {
  return config.databaseUrl.startsWith('postgres://') || config.databaseUrl.startsWith('postgresql://')
    ? 'postgres'
    : 'sqlite';
}

export async function getDb(): Promise<DatabaseRepository> {
  if (instance) return instance;
  // Enforce the project's own production data-safety rule: never silently fall
  // back to ephemeral local SQLite when NODE_ENV=production.
  if (config.isProduction && getDbMode() !== 'postgres') {
    throw new Error(
      'DATABASE_URL must point to a PostgreSQL database in production (SQLite fallback is disabled).'
    );
  }
  instance =
    getDbMode() === 'postgres'
      ? new PostgresRepository(config.databaseUrl)
      : new SqliteRepository();
  await instance.init();
  return instance;
}

export type { DatabaseRepository } from './repository.js';
