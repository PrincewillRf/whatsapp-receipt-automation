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
  instance =
    getDbMode() === 'postgres'
      ? new PostgresRepository(config.databaseUrl)
      : new SqliteRepository();
  await instance.init();
  return instance;
}

export type { DatabaseRepository } from './repository.js';
