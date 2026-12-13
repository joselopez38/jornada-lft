'use strict';

require('dotenv').config();
const path = require('path');
const express = require('express');
const db = require('./db');
const calc = require('./servicios/calculadoraJornada');

const PORT = Number(process.env.PORT) || 3000;
const OPCIONES = {
  bloquear12h: String(process.env.BLOQUEAR_12H_DIARIAS ?? 'true').toLowerCase() === 'true',
  bloquearExcesoSemanal: String(process.env.BLOQUEAR_EXCESO_SEMANAL ?? 'true').toLowerCase() === 'true',
};

/* ------------------------------- utilidades ------------------------------- */

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const RE_HORA = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

function entero(v, nombre, { requerido = true, min = 1 } = {}) {
  if (v === undefined || v === null || v === '') {
    if (requerido) throw new HttpError(400, `Falta el parámetro ${nombre}.`);
    return null;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new HttpError(400, `El parámetro ${nombre} no es válido.`);
  return n;
}

function fechaValida(v, nombre, requerido = true) {
  if (v === undefined || v === null || v === '') {
    if (requerido) throw new HttpError(400, `Falta el parámetro ${nombre} (formato AAAA-MM-DD).`);
    return null;
  }
  if (!calc.parseFecha(v)) throw new HttpError(400, `El parámetro ${nombre} debe ser una fecha real AAAA-MM-DD.`);
  return v;
}

function parseAnio(v, defecto) {
  if (v === undefined || v === null || v === '') return defecto;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 2000 || n > 2100) throw new HttpError(400, 'El año debe estar entre 2000 y 2100.');
  return n;
}

function booleano(v) {
  return v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
}

async function obtenerParametros(q, anio) {
  const { rows } = await q.query(
    'SELECT * FROM parametros_anuales WHERE anio_desde <= $1 ORDER BY anio_desde DESC LIMIT 1',
    [anio]
  );
  if (rows[0]) return rows[0];
  // Años anteriores a 2026: se usa la primera fila disponible
  const primera = await q.query('SELECT * FROM parametros_anuales ORDER BY anio_desde ASC LIMIT 1');
  if (!primera.rows[0]) throw new HttpError(500, 'La tabla parametros_anuales está vacía; ejecute schema.sql.');
  return primera.rows[0];
}

const SELECT_JORNADA = `
  SELECT j.id, j.trabajador_id, t.nombre AS trabajador, t.acuerdo_registrado AS trabajador_acuerdo_registrado,
         to_char(j.fecha, 'YYYY-MM-DD') AS fecha,
         to_char(j.hora_inicio, 'HH24:MI') AS hora_inicio,
         to_char(j.hora_fin, 'HH24:MI') AS hora_fin,
         j.pausa_minutos, j.es_descanso, j.acuerdo_partes, j.notas, j.creado_en
  FROM registros_jornada j
  JOIN trabajadores t ON t.id = j.trabajador_id`;

async function obtenerRegistros(q, { trabajadorId, desde, hasta }) {
  const cond = [];
  const vals = [];
  if (trabajadorId) { vals.push(trabajadorId); cond.push(`j.trabajador_id = $${vals.length}`); }
  if (desde) { vals.push(desde); cond.push(`j.fecha >= $${vals.length}`); }
  if (hasta) { vals.push(hasta); cond.push(`j.fecha <= $${vals.length}`); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  const { rows } = await q.query(`${SELECT_JORNADA} ${where} ORDER BY j.fecha, j.hora_inicio NULLS FIRST, j.id`, vals);
  return rows;
}

function csvEscape(v) {
  return `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
}

/* --------------------------------- app --------------------------------- */

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---- Parámetros graduales ---- */
app.get('/api/parametros', wrap(async (req, res) => {
  if (req.query.anio === undefined || req.query.anio === '') {
    const { rows } = await db.query('SELECT * FROM parametros_anuales ORDER BY anio_desde');
    return res.json({ parametros: rows });
  }
  const anio = parseAnio(req.query.anio);
  const p = await obtenerParametros(db, anio);
  res.json({
    anio_solicitado: anio,
    ...p,
    jornada_diaria_referencia: calc.JORNADA_DIARIA,
    prima_dominical_minima: 0.25,
    descanso_minimo: '1 día con goce de salario íntegro por cada 6 trabajados (Art. 69)',
  });
}));

/* ---- Trabajadores ---- */
app.get('/api/trabajadores', wrap(async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, nombre, salario_diario, tipo_jornada, acuerdo_registrado, creado_en FROM trabajadores ORDER BY nombre, id'
  );
  res.json(rows);
}));

// Crea un trabajador; si el cuerpo incluye "id", actualiza el existente.
app.post('/api/trabajadores', wrap(async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim();
  const salario = Number(b.salario_diario);
  if (!nombre) throw new HttpError(400, 'El nombre es obligatorio.');
  if (!(salario > 0)) throw new HttpError(400, 'El salario diario debe ser mayor a 0.');
  if (!calc.JORNADA_DIARIA[b.tipo_jornada]) throw new HttpError(400, "tipo_jornada debe ser 'diurna', 'nocturna' o 'mixta'.");
  const acuerdo = booleano(b.acuerdo_registrado);

  const trabajador = await db.tx(async (client) => {
    if (b.id !== undefined && b.id !== null && b.id !== '') {
      const id = entero(b.id, 'id');
      const { rows } = await client.query(
        `UPDATE trabajadores SET nombre=$1, salario_diario=$2, tipo_jornada=$3, acuerdo_registrado=$4
         WHERE id=$5 RETURNING *`,
        [nombre, salario, b.tipo_jornada, acuerdo, id]
      );
      if (!rows[0]) throw new HttpError(404, 'Trabajador no encontrado.');
      return rows[0];
    }
    const { rows } = await client.query(
      `INSERT INTO trabajadores (nombre, salario_diario, tipo_jornada, acuerdo_registrado)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [nombre, salario, b.tipo_jornada, acuerdo]
    );
    return rows[0];
  });
  res.status(b.id ? 200 : 201).json(trabajador);
}));

/* ---- Jornadas ---- */
app.get('/api/jornadas', wrap(async (req, res) => {
  const filtros = {
    trabajadorId: entero(req.query.trabajadorId, 'trabajadorId', { requerido: false }),
    desde: fechaValida(req.query.desde, 'desde', false),
    hasta: fechaValida(req.query.hasta, 'hasta', false),
  };
  const rows = await obtenerRegistros(db, filtros);
  res.json(rows.map((r) => ({ ...r, horas: Math.round(calc.horasRegistro(r) * 100) / 100 })));
}));

app.post('/api/jornadas', wrap(async (req, res) => {
  const b = req.body || {};
  const esDescanso = booleano(b.es_descanso);
  const nuevo = {
    trabajador_id: entero(b.trabajador_id, 'trabajador_id'),
    fecha: fechaValida(b.fecha, 'fecha'),
    es_descanso: esDescanso,
    hora_inicio: esDescanso ? null : b.hora_inicio,
    hora_fin: esDescanso ? null : b.hora_fin,
    pausa_minutos: esDescanso ? 0 : entero(b.pausa_minutos ?? 0, 'pausa_minutos', { min: 0 }),
    acuerdo_partes: booleano(b.acuerdo_partes),
    notas: b.notas ? String(b.notas).slice(0, 500) : null,
  };
  if (!esDescanso) {
    if (!RE_HORA.test(String(nuevo.hora_inicio || '')) || !RE_HORA.test(String(nuevo.hora_fin || ''))) {
      throw new HttpError(400, 'hora_inicio y hora_fin deben tener formato HH:MM.');
    }
    if (nuevo.pausa_minutos > 720) throw new HttpError(400, 'La pausa no puede exceder 720 minutos.');
  }
  const anio = parseAnio(b.anio, Number(nuevo.fecha.slice(0, 4)));

  const resultado = await db.tx(async (client) => {
    // Bloquea la fila del trabajador: serializa altas concurrentes y evita rebasar topes por carrera
    const { rows: [trabajador] } = await client.query('SELECT * FROM trabajadores WHERE id = $1 FOR UPDATE', [nuevo.trabajador_id]);
    if (!trabajador) throw new HttpError(404, 'Trabajador no encontrado.');

    const parametros = await obtenerParametros(client, anio);
    const mismoDia = await obtenerRegistros(client, { trabajadorId: trabajador.id, desde: nuevo.fecha, hasta: nuevo.fecha });
    const errores = calc.validarEstructura(nuevo, mismoDia);
    if (errores.length) throw new HttpError(422, 'Registro inválido.', { errores });

    const { rows: [ins] } = await client.query(
      `INSERT INTO registros_jornada
         (trabajador_id, fecha, hora_inicio, hora_fin, pausa_minutos, es_descanso, acuerdo_partes, notas)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [nuevo.trabajador_id, nuevo.fecha, nuevo.hora_inicio, nuevo.hora_fin, nuevo.pausa_minutos,
       nuevo.es_descanso, nuevo.acuerdo_partes, nuevo.notas]
    );

    // Recalcula la semana con el registro incluido; si se activa un bloqueo, el error revierte el INSERT
    const lunes = calc.lunesDe(nuevo.fecha);
    const registros = await obtenerRegistros(client, {
      trabajadorId: trabajador.id, desde: calc.sumarDias(lunes, -7), hasta: calc.sumarDias(lunes, 6),
    });
    const reporte = calc.calcularSemana({ trabajador, registros, semanaInicio: lunes, parametros });
    const motivos = calc.bloqueos(reporte, OPCIONES, nuevo);
    if (motivos.length) {
      throw new HttpError(422, 'Registro rechazado por incumplir la reforma; la transacción se revirtió.', {
        errores: motivos, alertas: reporte.alertas,
      });
    }
    return {
      jornada: registros.find((r) => r.id === ins.id),
      alertas: reporte.alertas.filter((a) => !a.fecha || a.fecha === nuevo.fecha),
      totales_semana: reporte.totales,
    };
  });
  res.status(201).json(resultado);
}));

app.delete('/api/jornadas/:id', wrap(async (req, res) => {
  const id = entero(req.params.id, 'id');
  const borrado = await db.tx(async (client) => {
    const { rows } = await client.query('DELETE FROM registros_jornada WHERE id = $1 RETURNING id', [id]);
    return rows[0];
  });
  if (!borrado) throw new HttpError(404, 'Registro no encontrado.');
  res.json({ eliminado: borrado.id });
}));

/* ---- Reporte semanal ---- */
app.get('/api/reporte-semanal', wrap(async (req, res) => {
  const trabajadorId = entero(req.query.trabajadorId, 'trabajadorId', { requerido: false });
  const semanaInicio = calc.lunesDe(fechaValida(req.query.semanaInicio, 'semanaInicio'));
  const anio = parseAnio(req.query.anio, Number(semanaInicio.slice(0, 4)));
  const parametros = await obtenerParametros(db, anio);

  const { rows: trabajadores } = trabajadorId
    ? await db.query('SELECT * FROM trabajadores WHERE id = $1', [trabajadorId])
    : await db.query('SELECT * FROM trabajadores ORDER BY nombre, id');
  if (trabajadorId && !trabajadores.length) throw new HttpError(404, 'Trabajador no encontrado.');

  const reportes = [];
  for (const t of trabajadores) {
    const registros = await obtenerRegistros(db, {
      trabajadorId: t.id, desde: calc.sumarDias(semanaInicio, -7), hasta: calc.sumarDias(semanaInicio, 6),
    });
    reportes.push(calc.calcularSemana({ trabajador: t, registros, semanaInicio, parametros }));
  }
  res.json({
    semana_inicio: semanaInicio,
    semana_fin: calc.sumarDias(semanaInicio, 6),
    anio_calculo: anio,
    parametros,
    reportes,
  });
}));

/* ---- Exportación electrónica (Art. 132 fr. XXXIV) ---- */
app.get('/api/exportar-electronico', wrap(async (req, res) => {
  const filtros = {
    trabajadorId: entero(req.query.trabajadorId, 'trabajadorId', { requerido: false }),
    desde: fechaValida(req.query.desde, 'desde', false),
    hasta: fechaValida(req.query.hasta, 'hasta', false),
  };
  const formato = String(req.query.formato || 'json').toLowerCase();
  if (!['json', 'csv'].includes(formato)) throw new HttpError(400, "formato debe ser 'json' o 'csv'.");

  const rows = await obtenerRegistros(db, filtros);
  const registros = rows.map((r) => ({
    trabajador_id: r.trabajador_id,
    trabajador: r.trabajador,
    fecha: r.fecha,
    dia_semana: calc.parseFecha(r.fecha).toLocaleDateString('es-MX', { weekday: 'long', timeZone: 'UTC' }),
    hora_inicio: r.hora_inicio,
    hora_fin: r.hora_fin,
    pausa_minutos: r.pausa_minutos,
    horas_laboradas: Math.round(calc.horasRegistro(r) * 100) / 100,
    es_descanso: r.es_descanso,
    acuerdo_partes: r.acuerdo_partes,
    constancia_acuerdo: r.acuerdo_partes ? 'CON ACUERDO' : 'SIN ACUERDO',
    trabajador_acuerdo_registrado: r.trabajador_acuerdo_registrado,
    notas: r.notas || '',
  }));
  const sello = new Date().toISOString().slice(0, 10);

  if (formato === 'csv') {
    const cols = registros.length ? Object.keys(registros[0]) : ['trabajador_id', 'trabajador', 'fecha', 'hora_inicio', 'hora_fin'];
    const cuerpo = [cols.join(',')].concat(registros.map((r) => cols.map((c) => csvEscape(r[c])).join(','))).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="registro_jornada_${sello}.csv"`);
    return res.send(`\ufeff${cuerpo}`);
  }

  const salida = {
    generado: new Date().toISOString(),
    fundamento: 'Art. 132 fracción XXXIV y Transitorio Quinto de la LFT (Decreto DOF 01/05/2026): registro de hora de inicio y finalización de la jornada, con indicador de acuerdo entre las partes.',
    filtros: { trabajadorId: filtros.trabajadorId, desde: filtros.desde, hasta: filtros.hasta },
    total_registros: registros.length,
    registros,
  };
  if (req.query.descargar === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="registro_jornada_${sello}.json"`);
  }
  res.json(salida);
}));

/* ------------------------- 404 y manejo de errores ------------------------- */

app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta de API no encontrada.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido en el cuerpo de la solicitud.' });
  const porCodigoPg = {
    '23503': 'Referencia a un registro inexistente.',
    '23514': 'Los datos violan una restricción de la base de datos.',
    '23502': 'Falta un dato obligatorio.',
    '22P02': 'Formato de dato inválido.',
    '22007': 'Formato de fecha u hora inválido.',
    '22008': 'Fecha u hora fuera de rango.',
  };
  if (err.code && porCodigoPg[err.code]) return res.status(400).json({ error: porCodigoPg[err.code] });
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

const servidor = app.listen(PORT, () => {
  console.log(`Servidor listo en http://localhost:${PORT}`);
  console.log(`Bloqueo 12 h diarias: ${OPCIONES.bloquear12h} | Bloqueo exceso semanal: ${OPCIONES.bloquearExcesoSemanal}`);
});

async function cerrar() {
  servidor.close(async () => {
    await db.pool.end();
    process.exit(0);
  });
}
process.on('SIGINT', cerrar);
process.on('SIGTERM', cerrar);

module.exports = app;
