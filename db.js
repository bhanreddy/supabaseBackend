import dns from 'node:dns';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import config from './config/env.js';
import { assertIsolatedTestDatabase } from './utils/testDatabaseGuard.js';

assertIsolatedTestDatabase(config.databaseUrl);

// Prefer IPv4 for every outbound connection in this process (main pool,
// pg-boss, supabase-js). The Supabase poolers are IPv4-reachable, but some
// networks resolve/route the AAAA (NAT64 `64:ff9b::`) path unreliably, which
// surfaced as periodic "Connection terminated unexpectedly" / read ETIMEDOUT
// drops on idle connections. setDefaultResultOrder is process-global and runs
// before any client actually dials (postgres.js and supabase-js connect lazily).
dns.setDefaultResultOrder('ipv4first');

// 1. Core Postgres Client (for sql`...` template literals)
const sql = postgres(config.databaseUrl, {
    ssl: config.nodeEnv === 'production' ? 'require' : { rejectUnauthorized: false },
    // Increase idle timeout for server-less environments or long-running queries
    idle_timeout: 20,
    connect_timeout: config.database.connectTimeoutSeconds,
    max_lifetime: 60 * 30,
    max: config.database.poolMax,
    // Supavisor transaction mode needs unnamed statements and one query in flight.
    prepare: false,
    max_pipeline: 1,
    // Keep existing date and parameter typing behavior on Postgres.js v4.
    infer: true,
    // Recover stalled connections before the public gateway times out.
    queue_timeout: 8,
    query_timeout: 15,
    cancel_timeout: 2
});

// 2. Supabase Clients
export function createRequestAuthClient() {
  return createClient(config.supabase.url, config.supabase.anonKey, {
    auth: {
        persistSession: false,
        autoRefreshToken: false
    }
  });
}

export const supabase = createRequestAuthClient();

export const supabaseAdmin = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
    auth: {
        persistSession: false,
        autoRefreshToken: false
    }
});

// 3. Export for different usage patterns
// Used via: import sql from './db.js';
export default sql;

/**
 * Execute queries within a transaction scoped to a specific school tenant.
 * Uses PostgreSQL transaction-local set_config (via set_school_context),
 * ensuring the connection pool never leaks tenant context across requests.
 *
 * @template T
 * @param {string|number} schoolId
 * @param {(tx: import('postgres').Sql) => Promise<T>} callback
 * @returns {Promise<T>}
 */
export async function withTenantContext(schoolId, callback) {
    if (!schoolId) {
        throw new Error('withTenantContext requires a valid schoolId');
    }
    const numericId = Number(schoolId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
        throw new Error(`Invalid schoolId for withTenantContext: ${schoolId}`);
    }
    return sql.begin(async (tx) => {
        await tx`SELECT set_school_context(${numericId})`;
        return callback(tx);
    });
}

// Used via: import { query } from './db.js'; (legacy bridge if needed)
export const query = async (text, params) => {
    // Basic bridge to maintain compatibility with some pg-style code if necessary
    // Note: postgres library uses different interpolation, so this is just a dummy bridge for now
    return sql.unsafe(text, params);
};
