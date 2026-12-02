import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';

const { Pool } = pg;

/**
 * Create a PostgreSQL connection pool and Drizzle ORM instance.
 * Automatically enables TLS without strict CA verification for Neon or sslmode=require URLs.
 * @param {string} databaseUrl
 */
export function createDb(databaseUrl) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error('DATABASE_URL is required to create a database connection');
  }

  const requiresSsl =
    databaseUrl.includes('sslmode=require') ||
    databaseUrl.includes('neon.tech');

  const pool = new Pool({
    connectionString: databaseUrl,
    ...(requiresSsl ? { ssl: { rejectUnauthorized: false } } : {})
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}
