'use strict';

const { Pool, types } = require('pg');

// NUMERIC (1700) -> number; DATE (1082) -> 'YYYY-MM-DD' sin conversión de zona horaria
types.setTypeParser(1700, (v) => parseFloat(v));
types.setTypeParser(1082, (v) => v);

const config = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.PGPORT) || 5432,
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD || 'postgres',
      database: process.env.PGDATABASE || 'jornada_lft',
    };

config.max = Number(process.env.PG_POOL_MAX) || 10;
config.idleTimeoutMillis = 30000;
config.connectionTimeoutMillis = 5000;
if (process.env.PGSSL === 'true') config.ssl = { rejectUnauthorized: false };

const pool = new Pool(config);

pool.on('error', (err) => {
  console.error('Error inesperado en el pool de PostgreSQL:', err.message);
});

/** Consulta simple usando el pool. */
function query(text, params) {
  return pool.query(text, params);
}

/**
 * Ejecuta fn(client) dentro de una transacción.
 * COMMIT si fn termina bien; ROLLBACK si lanza cualquier error (que se relanza).
 */
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const resultado = await fn(client);
    await client.query('COMMIT');
    return resultado;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('Error al hacer ROLLBACK:', rollbackErr.message);
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, tx };
