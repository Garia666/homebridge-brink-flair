'use strict';

// Vertaalt de (Duitstalige) parameters van Brink Home naar een vaste toestand
// en terug. Eén plek waar de parameternamen staan.

const P = {
  level: 'Lüftungsstufe',
  mode: 'Betriebsart',
  filter: 'Status Filtermeldung',
  filterDays: 'Anzahl der Tage seit Filterreset',
  control: 'Aktive Regelung',
  supplyFlow: 'Ist-Wert Luftdurchsatz Zuluft',
  exhaustFlow: 'Ist-Wert Luftdurchsatz Abluft',
  freshTemp: 'Frischlufttemperatur',
  supplyTemp: 'Zulufttemperatur',
  bypass: 'Status Bypassklappe',
  preheater: 'Status Vorheizregister',
  remaining: 'Restlaufzeit Betriebsartfunktion',
  humidity: 'Relative Feuchte',
  model: 'deviceTypeTitle',
  software: 'softwareLabel',
};

const MODE = { AUTO: 0, MANUAL: 1, HOLIDAY: 2, PARTY: 3, NIGHT: 4 };
const CO2_PREFIX = 'PPM eBus CO2-sensor ';
const LEVELS = 3; // standen 0 t/m 3

const num = (p) => (p == null || p.value == null || p.value === '' ? null : Number(p.value));
const temp = (p) => { const v = num(p); return v == null || Number.isNaN(v) ? null : Math.round(v * 10) / 10; };

function parse(params) {
  const level = num(params[P.level]);
  return {
    // Buiten 0-3 (bijv. "4" voordat er via het portaal een stand is gezet) is de stand onbekend.
    level: level != null && level >= 0 && level <= LEVELS ? level : null,
    rawLevel: level,
    mode: num(params[P.mode]),
    filterDirty: num(params[P.filter]) === 1,
    filterDays: num(params[P.filterDays]),
    control: num(params[P.control]),
    // Aktive Regelung 2 = niet-blokkerende fout, 3 = blokkerende fout
    fault: [2, 3].includes(num(params[P.control])),
    blockingFault: num(params[P.control]) === 3,
    supplyFlow: num(params[P.supplyFlow]),
    exhaustFlow: num(params[P.exhaustFlow]),
    freshTemp: temp(params[P.freshTemp]),
    supplyTemp: temp(params[P.supplyTemp]),
    bypassOpen: num(params[P.bypass]) === 3 || num(params[P.bypass]) === 1,
    // Vorheizregister: 0 = uit, 1 = automatisch, 2/3 = vergrendeld (aan)
    preheater: num(params[P.preheater]),
    remainingMin: num(params[P.remaining]),
    // 0 betekent: geen sensor aangesloten
    humidity: num(params[P.humidity]) || null,
    co2: Object.keys(params).filter((k) => k.startsWith(CO2_PREFIX))
      .map((k) => ({ n: Number(k.slice(CO2_PREFIX.length)), ppm: num(params[k]) }))
      .filter((c) => c.ppm > 0),
    model: params[P.model]?.value || 'Flair',
    software: params[P.software]?.value || '',
  };
}

// Schrijfopdrachten voor "zet stand X" (zet tegelijk handmatige modus).
function levelWrites(params, level) {
  const out = [];
  if (params[P.mode]?.valueId != null) out.push({ valueId: params[P.mode].valueId, value: MODE.MANUAL });
  out.push({ valueId: params[P.level].valueId, value: Math.min(Math.max(level, 0), LEVELS) });
  return out;
}

function modeWrites(params, mode) {
  if (params[P.mode]?.valueId == null) return [];
  return [{ valueId: params[P.mode].valueId, value: mode }];
}

module.exports = { P, MODE, LEVELS, parse, levelWrites, modeWrites };
