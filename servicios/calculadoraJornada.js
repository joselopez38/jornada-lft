'use strict';

/**
 * Motor de cálculo de jornada laboral - Decreto DOF 01/05/2026 (reforma a la LFT).
 * Funciones puras (sin acceso a base de datos): reciben datos y devuelven resultados.
 *
 * Fechas: cadenas 'YYYY-MM-DD'. Horas: 'HH:MM' o 'HH:MM:SS'.
 * Una jornada que cruza la medianoche (ej. 22:00-06:00) se asigna a la fecha de inicio.
 */

// Art. 61: jornada diaria de referencia por tipo
const JORNADA_DIARIA = { diurna: 8, nocturna: 7, mixta: 7.5 };

const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

const PARAMETROS_DEFECTO = {
  horas_ordinarias_semanales: 48,
  horas_extra_tope_100: 9,
  horas_extra_adicional_200: 4,
  max_diario_total: 12,
  max_extra_diaria: 4,
  max_dias_extra: 4,
};

const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/* ------------------------------ fechas y horas ------------------------------ */

function parseFecha(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return d;
}

function sumarDias(fecha, n) {
  const d = parseFecha(fecha);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function diaSemana(fecha) {
  return parseFecha(fecha).getUTCDay(); // 0 = domingo
}

function lunesDe(fecha) {
  return sumarDias(fecha, -((diaSemana(fecha) + 6) % 7));
}

function aMinutos(t) {
  if (t === null || t === undefined || t === '') return null;
  const [h, m] = String(t).split(':');
  return Number(h) * 60 + Number(m);
}

/** Intervalo [inicio, fin) en minutos; si fin <= inicio, cruza la medianoche. */
function intervalo(reg) {
  const ini = aMinutos(reg.hora_inicio);
  let fin = aMinutos(reg.hora_fin);
  if (ini === null || fin === null) return null;
  if (fin <= ini) fin += 1440;
  return { ini, fin };
}

/** Horas efectivamente laboradas en un registro (descuenta pausa). */
function horasRegistro(reg) {
  if (reg.es_descanso) return 0;
  const iv = intervalo(reg);
  if (!iv) return 0;
  const minutos = iv.fin - iv.ini - (Number(reg.pausa_minutos) || 0);
  return Math.max(0, minutos) / 60;
}

function traslapan(a, b) {
  const x = intervalo(a);
  const y = intervalo(b);
  if (!x || !y) return false;
  return x.ini < y.fin && y.ini < x.fin;
}

/* ------------------------------- parámetros -------------------------------- */

function normalizarParametros(p) {
  const out = { ...PARAMETROS_DEFECTO };
  if (p) {
    for (const k of Object.keys(PARAMETROS_DEFECTO)) {
      if (p[k] !== undefined && p[k] !== null) out[k] = Number(p[k]);
    }
    out.anio_desde = p.anio_desde;
  }
  return out;
}

/** Salario por hora = salario diario / horas de la jornada diaria del tipo (Art. 61). */
function salarioHora(trabajador) {
  const ref = JORNADA_DIARIA[trabajador.tipo_jornada] || 8;
  return Number(trabajador.salario_diario) / ref;
}

/* ---------------------------- validación estructural ---------------------------- */

/**
 * Valida un registro nuevo contra los registros ya existentes del mismo día.
 * Devuelve arreglo de errores [{codigo, mensaje}] (vacío si es válido).
 */
function validarEstructura(nuevo, existentesMismoDia) {
  const errores = [];
  const E = (codigo, mensaje) => errores.push({ codigo, mensaje });

  if (nuevo.es_descanso) {
    if (existentesMismoDia.some((r) => !r.es_descanso)) {
      E('DESCANSO_CON_HORAS', 'No se puede registrar descanso: ese día ya tiene horas trabajadas.');
    }
    if (existentesMismoDia.some((r) => r.es_descanso)) {
      E('DESCANSO_DUPLICADO', 'Ya existe un registro de descanso para ese día.');
    }
    return errores;
  }

  if (existentesMismoDia.some((r) => r.es_descanso)) {
    E('HORAS_EN_DESCANSO', 'Ese día está registrado como descanso con goce de salario; elimine el descanso primero.');
  }
  const iv = intervalo(nuevo);
  if (!iv) {
    E('HORAS_REQUERIDAS', 'Capture hora de inicio y hora de fin.');
    return errores;
  }
  if (iv.fin - iv.ini <= (Number(nuevo.pausa_minutos) || 0)) {
    E('PAUSA_EXCESIVA', 'La pausa es igual o mayor al tiempo comprendido entre inicio y fin.');
  }
  if (existentesMismoDia.some((r) => !r.es_descanso && traslapan(nuevo, r))) {
    E('TRASLAPE', 'El horario se traslapa con otro registro del mismo trabajador en esa fecha.');
  }
  return errores;
}

/* ------------------------------ cálculo semanal ------------------------------ */

/**
 * Calcula la semana (lunes a domingo) de un trabajador.
 *
 * @param {object} args
 * @param {object} args.trabajador  {id,nombre,salario_diario,tipo_jornada,acuerdo_registrado}
 * @param {Array}  args.registros   registros del trabajador; idealmente desde 7 días antes
 *                                  del lunes (para detectar rachas sin descanso) hasta el domingo
 * @param {string} args.semanaInicio cualquier fecha de la semana (se normaliza al lunes)
 * @param {object} args.parametros  fila de parametros_anuales
 */
function calcularSemana({ trabajador, registros, semanaInicio, parametros }) {
  const P = normalizarParametros(parametros);
  const lunes = lunesDe(semanaInicio);
  const ref = JORNADA_DIARIA[trabajador.tipo_jornada] || 8;
  const alertas = [];
  const A = (nivel, codigo, mensaje, fecha) => alertas.push({ nivel, codigo, mensaje, fecha: fecha || null });

  // Agrupar por fecha
  const porFecha = new Map();
  for (const r of registros) {
    if (!porFecha.has(r.fecha)) porFecha.set(r.fecha, []);
    porFecha.get(r.fecha).push(r);
  }
  const horasDe = (f) => (porFecha.get(f) || []).reduce((a, r) => a + horasRegistro(r), 0);

  // Rachas de días consecutivos trabajados (Art. 69), incluyendo los 7 días previos
  const rachas = new Map();
  let racha = 0;
  for (let i = -7; i < 7; i++) {
    const f = sumarDias(lunes, i);
    racha = horasDe(f) > 0 ? racha + 1 : 0;
    rachas.set(f, racha);
  }

  // Art. 58: con acuerdo registrado, las horas ordinarias semanales pueden distribuirse
  // entre los días laborados (p. ej. 48 h en 5 días = 9.6 h/día), sin pasar de 12 h.
  // Criterio conservador del sistema: el reparto se calcula sobre al menos 5 días, de modo
  // que pocos días muy largos no se consideren "ordinarios" y sí se evalúen como extra.
  const fechas = Array.from({ length: 7 }, (_, i) => sumarDias(lunes, i));
  const diasTrabajados = fechas.filter((f) => horasDe(f) > 0).length;
  let capDiaOrd = ref;
  if (trabajador.acuerdo_registrado && diasTrabajados > 0) {
    capDiaOrd = Math.max(ref, Math.min(P.max_diario_total, P.horas_ordinarias_semanales / Math.max(diasTrabajados, 5)));
  }

  // Reparto diario: ordinarias hasta el tope diario y el saldo semanal; el resto es extraordinario
  let saldoOrd = P.horas_ordinarias_semanales;
  const dias = fechas.map((fecha) => {
    const regs = porFecha.get(fecha) || [];
    const horas = horasDe(fecha);
    const ord = Math.min(horas, capDiaOrd, saldoOrd);
    saldoOrd = Math.max(0, saldoOrd - ord);
    const ext = horas - ord;
    const dow = diaSemana(fecha);
    return {
      fecha,
      dia: DIAS[dow],
      es_domingo: dow === 0,
      horas: r2(horas),
      ordinarias: r2(ord),
      extras: r2(ext),
      es_descanso: regs.some((r) => r.es_descanso),
      registros: regs.length,
      acuerdo_partes: regs.filter((r) => !r.es_descanso).every((r) => r.acuerdo_partes),
      racha: rachas.get(fecha) || 0,
    };
  });

  const ordTotal = dias.reduce((a, d) => a + d.ordinarias, 0);
  const extTotal = dias.reduce((a, d) => a + d.extras, 0);
  const e100 = Math.min(extTotal, P.horas_extra_tope_100);
  const e200 = Math.min(Math.max(extTotal - P.horas_extra_tope_100, 0), P.horas_extra_adicional_200);
  const exceso = Math.max(extTotal - P.horas_extra_tope_100 - P.horas_extra_adicional_200, 0);
  const sh = salarioHora(trabajador);
  const domingos = dias.filter((d) => d.es_domingo && d.horas > 0).length;
  const diasConExtra = dias.filter((d) => d.extras > 0).length;

  // ------------------------------- alertas -------------------------------
  for (const d of dias) {
    if (d.horas > P.max_diario_total) {
      A('error', 'MAX_12H_DIARIAS',
        `${d.fecha} (${d.dia}): ${d.horas} h en el día; ordinaria + extraordinaria no puede exceder ${P.max_diario_total} h (Art. 68).`, d.fecha);
    }
    if (d.extras > P.max_extra_diaria) {
      A('advertencia', 'MAX_EXTRA_DIARIA',
        `${d.fecha}: ${d.extras} h extraordinarias en el día; el máximo es de ${P.max_extra_diaria} h diarias (Art. 66).`, d.fecha);
    }
    if (d.extras > 0 && !d.acuerdo_partes) {
      A('error', 'EXTRA_SIN_ACUERDO',
        `${d.fecha}: hay tiempo extraordinario sin acuerdo/conformidad de las partes; nadie está obligado a exceder los límites (Art. 68).`, d.fecha);
    }
    if (d.es_descanso && d.horas > 0) {
      A('advertencia', 'DESCANSO_Y_HORAS', `${d.fecha}: hay descanso y horas trabajadas el mismo día; verifique.`, d.fecha);
    }
    if (d.es_domingo && d.horas > 0) {
      A('info', 'PRIMA_DOMINICAL',
        `${d.fecha}: domingo trabajado; prima dominical mínima del 25% = $${r2(0.25 * trabajador.salario_diario)} (Art. 71).`, d.fecha);
    }
    if (d.racha > 6) {
      A('error', 'DESCANSO_6X1',
        `${d.fecha}: ${d.racha} días consecutivos trabajados; se requiere al menos 1 día de descanso con goce de salario íntegro por cada 6 trabajados (Art. 69).`, d.fecha);
    }
  }
  if (diasConExtra > P.max_dias_extra) {
    A('advertencia', 'MAX_DIAS_EXTRA',
      `${diasConExtra} días con tiempo extraordinario en la semana; el máximo es de ${P.max_dias_extra} días (Art. 66).`);
  }
  if (exceso > 0) {
    A('error', 'EXCESO_TOPE_EXTRA',
      `Tiempo extraordinario semanal de ${r2(extTotal)} h excede lo permitido: ${P.horas_extra_tope_100} h al 100% + ${P.horas_extra_adicional_200} h al 200% (Art. 68). Exceso: ${r2(exceso)} h.`);
  } else if (e200 > 0) {
    A('advertencia', 'EXTRA_AL_200',
      `${r2(e200)} h superan el tope de ${P.horas_extra_tope_100} h y se pagan con 200% adicional (Art. 68).`);
  }
  if (!trabajador.acuerdo_registrado && diasTrabajados > 0) {
    A('advertencia', 'ACUERDO_NO_REGISTRADO',
      'El trabajador no tiene acuerdo de distribución de jornada registrado (Art. 58 / Transitorio Quinto).');
  }

  return {
    trabajador: {
      id: trabajador.id,
      nombre: trabajador.nombre,
      tipo_jornada: trabajador.tipo_jornada,
      salario_diario: Number(trabajador.salario_diario),
      acuerdo_registrado: !!trabajador.acuerdo_registrado,
    },
    semana_inicio: lunes,
    semana_fin: sumarDias(lunes, 6),
    jornada_diaria_referencia: ref,
    tope_diario_ordinario_aplicado: r2(capDiaOrd),
    dias,
    totales: {
      horas_ordinarias: r2(ordTotal),
      limite_ordinarias_semanales: P.horas_ordinarias_semanales,
      horas_extra_100: r2(e100),
      horas_extra_200: r2(e200),
      horas_exceso_no_permitido: r2(exceso),
      horas_extra_total: r2(extTotal),
      horas_total: r2(ordTotal + extTotal),
      max_horas_en_un_dia: Math.max(0, ...dias.map((d) => d.horas)),
      max_dias_consecutivos: Math.max(0, ...dias.map((d) => d.racha)),
      dias_trabajados: diasTrabajados,
      dias_con_extra: diasConExtra,
      domingos_trabajados: domingos,
      salario_hora: r2(sh),
      // Pago de extras: 100% adicional = 2x la hora; 200% adicional = 3x la hora
      pago_extras: r2(e100 * sh * 2 + e200 * sh * 3),
      prima_dominical: r2(domingos * 0.25 * trabajador.salario_diario),
    },
    alertas,
    nota_transitorio_septimo:
      'La reducción gradual de la jornada no implica reducción de salarios ni de prestaciones (Transitorio Séptimo): el salario diario se mantiene íntegro.',
  };
}

/**
 * Motivos de bloqueo configurables para un registro recién insertado.
 * @param {object} reporte  resultado de calcularSemana (incluyendo el registro nuevo)
 * @param {object} opciones {bloquear12h, bloquearExcesoSemanal}
 * @param {object} registro {fecha, es_descanso}
 */
function bloqueos(reporte, opciones, registro) {
  const out = [];
  if (registro.es_descanso) return out;
  if (opciones.bloquear12h) {
    const d = reporte.dias.find((x) => x.fecha === registro.fecha);
    const excede = reporte.alertas.some((a) => a.codigo === 'MAX_12H_DIARIAS' && a.fecha === registro.fecha);
    if (d && excede) {
      out.push({ codigo: 'MAX_12H_DIARIAS', mensaje: `El día ${registro.fecha} sumaría ${d.horas} h; el máximo diario de jornada ordinaria + extraordinaria es 12 h (Art. 68).` });
    }
  }
  if (opciones.bloquearExcesoSemanal && reporte.totales.horas_exceso_no_permitido > 0) {
    out.push({
      codigo: 'EXCESO_TOPE_EXTRA',
      mensaje: `La semana acumularía ${reporte.totales.horas_extra_total} h extraordinarias, ${reporte.totales.horas_exceso_no_permitido} h por encima del máximo permitido (Art. 68).`,
    });
  }
  return out;
}

module.exports = {
  JORNADA_DIARIA,
  PARAMETROS_DEFECTO,
  parseFecha,
  sumarDias,
  diaSemana,
  lunesDe,
  horasRegistro,
  salarioHora,
  validarEstructura,
  calcularSemana,
  bloqueos,
};
