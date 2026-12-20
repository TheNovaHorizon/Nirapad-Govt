// Native PostgreSQL persistence (node-postgres). Used for every PostgreSQL URL that is not a Neon host, so the
// single-host topologies (Docker Compose, systemd) can start with their own database (defect C1).
// It implements the same two methods as NeonHttpClient (query, transaction), so NeonStore runs unchanged on it.
// Transactions use one pooled connection, BEGIN and COMMIT, and roll back the whole batch on any failure.
import pg from 'pg';
import { NeonStore, migratePg } from './store-neon.js';

export class PgClient {
  constructor(pool) {
    this.pool = pool;
    this.requests = 0;
  }

  static connect(connectionString, { max = 5, connectionTimeoutMillis = 10000 } = {}) {
    if (!/^postgres(ql)?:\/\//.test(connectionString || '')) throw new Error('a postgres:// connection string is required');
    const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis, idleTimeoutMillis: 30000 });
    // An idle connection the server drops emits 'error'. Without a listener Node would treat it as uncaught.
    // The failing query reports the error to the caller, which is how a flush failure is surfaced.
    pool.on('error', () => {});
    return new PgClient(pool);
  }

  async query(text, params = []) {
    this.requests += 1;
    const r = await this.pool.query(text, params);
    return r.rows;
  }

  async transaction(statements) {
    if (!statements.length) return [];
    this.requests += 1;
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = [];
      for (const s of statements) out.push({ rows: (await c.query(s.text, s.params ?? [])).rows });
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

/** Opens the store on a PostgreSQL database: runs migrations, loads state, and returns a NeonStore-shaped store. */
export async function openPgStore(connectionString, { migrate = true, ...options } = {}) {
  const client = PgClient.connect(connectionString, options);
  try {
    return await NeonStore.open(client, { migrate });
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

/**
 * Creates (or re-keys) the least-privilege login role the server runs as, the same as db/provision-runtime-role.sql.
 * The role is a member of nirapad_app, which has no BYPASSRLS and no ownership of the tables. Run on the owner connection.
 */
export async function provisionRuntimeRole(client, { role, password }) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('runtime role name is not a valid identifier');
  if (!password) throw new Error('a runtime role password is required');
  const literal = `'${String(password).replace(/'/g, "''")}'`;
  const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).length > 0;
  if (exists) await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${literal}`);
  else await client.query(`CREATE ROLE ${role} LOGIN PASSWORD ${literal}`);
  await client.query(`GRANT nirapad_app TO ${role}`);
}

export { migratePg };
