// Test-only adapter: exposes a node-postgres client through the same query/transaction shape as NeonHttpClient,
// so the store and geo-scope code run unchanged against a real PostgreSQL/PostGIS server.
import pg from 'pg';

export async function connectPg(connectionString) {
  const client = new pg.Client({ connectionString });
  // A connection the server drops while idle emits 'error'. Without a listener Node treats that as uncaught.
  // The store sees the failure as a rejected query, which is the behaviour production needs to handle.
  client.on('error', () => {});
  await client.connect();
  return {
    async query(text, params = []) {
      return (await client.query(text, params)).rows;
    },
    async transaction(statements) {
      await client.query('BEGIN');
      try {
        const out = [];
        for (const s of statements) {
          const r = await client.query(s.text, s.params ?? []);
          out.push({ rows: r.rows });
        }
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    },
    close: () => client.end(),
  };
}
