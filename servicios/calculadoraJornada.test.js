'use strict';

const test = require('node:test');
const assert = require('node:assert');
const c = require('./calculadoraJornada');

const P2026 = { anio_desde: 2026, horas_ordinarias_semanales: 48, horas_extra_tope_100: 9, horas_extra_adicional_200: 4, max_diario_total: 12, max_extra_diaria: 4, max_dias_extra: 4 };
const P2030 = { anio_desde: 2030, horas_ordinarias_semanales: 40, horas_extra_tope_100: 12, horas_extra_adicional_200: 4, max_diario_total: 12, max_extra_diaria: 4, max_dias_extra: 4 };
const ana = { id: 1, nombre: 'Ana', salario_diario: 480, tipo_jornada: 'diurna', acuerdo_registrado: true };

// Lunes 2026-06-01
const reg = (fecha, ini, fin, pausa = 60, extra = {}) =>
  ({ fecha, hora_inicio: ini, hora_fin: fin, pausa_minutos: pausa, es_descanso: false, acuerdo_partes: true, ...extra });

test('2026: 6 días de 8 h = 48 h ordinarias, sin extras', () => {
  const regs = [1, 2, 3, 4, 5, 6].map((d) => reg(`2026-06-0${d}`, '08:00', '17:00'));
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-03', parametros: P2026 });
  assert.strictEqual(r.semana_inicio, '2026-06-01');
  assert.strictEqual(r.totales.horas_ordinarias, 48);
  assert.strictEqual(r.totales.horas_extra_total, 0);
});

test('2030: 40 h ordinarias; 6 días de 8 h generan 8 h extra al 100%', () => {
  const regs = [3, 4, 5, 6, 7, 8].map((d) => reg(`2030-06-0${d}`, '08:00', '17:00')); // lun-sáb
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2030-06-03', parametros: P2030 });
  assert.strictEqual(r.totales.horas_ordinarias, 40);
  assert.strictEqual(r.totales.horas_extra_100, 8);
  assert.strictEqual(r.totales.horas_extra_200, 0);
});

test('Extras sobre el tope de 9 h pasan al 200% y más de 13 h son exceso (2026)', () => {
  // 5 días de 12 h netas = 60 h; ordinarias 48 con acuerdo (9.6 h/día), extras 12 h
  const regs = [1, 2, 3, 4, 5].map((d) => reg(`2026-06-0${d}`, '07:00', '20:00'));
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-01', parametros: P2026 });
  assert.strictEqual(r.totales.horas_total, 60);
  assert.strictEqual(r.totales.horas_extra_100, 9);
  assert.strictEqual(r.totales.horas_extra_200, 3);
  assert.strictEqual(r.totales.horas_exceso_no_permitido, 0);
});

test('Más de 12 h en un día genera error MAX_12H_DIARIAS y bloqueo configurable', () => {
  const regs = [reg('2026-06-02', '06:00', '20:00', 0)]; // 14 h
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-01', parametros: P2026 });
  assert.ok(r.alertas.some((a) => a.codigo === 'MAX_12H_DIARIAS' && a.nivel === 'error'));
  assert.strictEqual(c.bloqueos(r, { bloquear12h: true }, { fecha: '2026-06-02', es_descanso: false }).length, 1);
  assert.strictEqual(c.bloqueos(r, { bloquear12h: false }, { fecha: '2026-06-02', es_descanso: false }).length, 0);
});

test('7 días seguidos (incluyendo semana previa) alerta Art. 69', () => {
  const regs = ['2026-05-30', '2026-05-31', '2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05']
    .map((f) => reg(f, '08:00', '14:00', 0));
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-01', parametros: P2026 });
  assert.ok(r.alertas.some((a) => a.codigo === 'DESCANSO_6X1'));
  assert.strictEqual(r.totales.max_dias_consecutivos, 7);
});

test('Domingo trabajado calcula prima dominical del 25% del salario diario', () => {
  const regs = [reg('2026-06-07', '08:00', '14:00', 0)];
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-01', parametros: P2026 });
  assert.strictEqual(r.totales.domingos_trabajados, 1);
  assert.strictEqual(r.totales.prima_dominical, 120);
});

test('Jornada nocturna que cruza medianoche: 22:00-06:00 con 60 min de pausa = 7 h', () => {
  assert.strictEqual(c.horasRegistro(reg('2026-06-01', '22:00', '06:00', 60)), 7);
});

test('Extra sin acuerdo de las partes genera error (Art. 68)', () => {
  const regs = [reg('2026-06-01', '08:00', '19:00', 60, { acuerdo_partes: false })]; // 10 h, 2 extra
  const r = c.calcularSemana({ trabajador: ana, registros: regs, semanaInicio: '2026-06-01', parametros: P2026 });
  assert.ok(r.alertas.some((a) => a.codigo === 'EXTRA_SIN_ACUERDO'));
});

test('validarEstructura detecta traslapes y descanso con horas', () => {
  const existente = [reg('2026-06-01', '08:00', '12:00', 0)];
  assert.ok(c.validarEstructura(reg('2026-06-01', '11:00', '15:00', 0), existente).some((e) => e.codigo === 'TRASLAPE'));
  assert.ok(c.validarEstructura({ es_descanso: true }, existente).some((e) => e.codigo === 'DESCANSO_CON_HORAS'));
});
