/**
 * test/coletaJanelas.test.js
 *
 * 28/10/2026 (backlog P0-12). A EDP só é chamada em horário marcado: janelas às
 * 08h, 12h e 17h, fechamento do D-1 às 05h e o botão do admin (1 a cada 30 min).
 * O painel só lê a coleta guardada. Estes testes travam:
 *   - a agenda: só `janela` e `fechamento` vão à EDP; nada a cada 15 min nem de hora em hora;
 *   - o boot: startCron não agenda coleta nem login com setTimeout;
 *   - o painel: `soGuardado` nunca faz requisição, serve só coleta de HOJE;
 *   - o limite do botão e a próxima janela.
 *
 * Servidor HTTP LOCAL (127.0.0.1) — a suíte não toca a EDP (P1-40).
 */

'use strict';

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

let server;
let pedidos = 0;
let wpa;
let contador;

before(async () => {
  server = http.createServer((req, res) => { pedidos++; res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.WPA_URL = base;
  process.env.WPA_API_URL = base;
  delete process.env.WPA_ACCOUNTS_DISABLED;
  contador = require('../services/wpaContador');
  contador._aoFecharHora(() => {});
  wpa = require('../services/wpaService');
  wpa._breakerHydration.done = true;
});

after(() => { contador._aoFecharHora(null); return new Promise(r => server.close(r)); });

// ── agenda e boot ─────────────────────────────────────────────────────────────

describe('startCron', () => {
  test('agenda só janela (08,12,17h), fechamento (05h) e os jobs só-banco; boot não coleta', () => {
    const agendados = [];
    const modCron = require.resolve('node-cron');
    const original = require.cache[modCron];
    require.cache[modCron] = { id: modCron, filename: modCron, loaded: true,
      exports: { schedule: (expr) => { agendados.push(expr); return { stop() {} }; } } };
    delete require.cache[require.resolve('../services/cronService')];
    const timers = [];
    const setTimeoutOrig = global.setTimeout;
    const modo = process.env.DATA_MODE;
    try {
      process.env.DATA_MODE = 'wpa';
      global.setTimeout = (...a) => { timers.push(a); return 0; };
      require('../services/cronService').startCron();
    } finally {
      global.setTimeout = setTimeoutOrig;
      process.env.DATA_MODE = modo;
      if (original) require.cache[modCron] = original; else delete require.cache[modCron];
      delete require.cache[require.resolve('../services/cronService')];
      global._extraCronJobs = [];
    }
    assert.deepEqual(agendados.sort(), ['0 2 * * *', '0 5 * * *', '0 8,12,17 * * *', '50 23 * * *'].sort());
    assert.equal(timers.length, 0, 'boot não agenda login nem snapshot');
  });

  // 28/10/2026: o node-cron chama o job com o Date do disparo; a consolidação
  // das 23:50 usava esse Date como dia e falhou toda noite de 22/08 a 25/10.
  test('job da consolidação ignora o Date do node-cron e consolida o dia BRT', async () => {
    const jobs = {};
    const modCron = require.resolve('node-cron');
    const modDw = require.resolve('../services/dataWriter');
    const originais = { cron: require.cache[modCron], dw: require.cache[modDw] };
    const dias = [];
    require.cache[modCron] = { id: modCron, filename: modCron, loaded: true,
      exports: { schedule: (expr, fn) => { jobs[expr] = fn; return { stop() {} }; } } };
    require.cache[modDw] = { id: modDw, filename: modDw, loaded: true, exports: {
      consolidateDay: async (d) => { dias.push(d); }, cleanOldSnapshots: async () => {}, cleanOldNoteDetails: async () => {} } };
    delete require.cache[require.resolve('../services/cronService')];
    const modo = process.env.DATA_MODE;
    try {
      process.env.DATA_MODE = 'wpa';
      require('../services/cronService').startCron();
      await jobs['50 23 * * *'](new Date());
    } finally {
      process.env.DATA_MODE = modo;
      for (const [m, o] of [[modCron, originais.cron], [modDw, originais.dw]]) {
        if (o) require.cache[m] = o; else delete require.cache[m];
      }
      delete require.cache[require.resolve('../services/cronService')];
      global._extraCronJobs = [];
    }
    assert.equal(dias.length, 1);
    assert.equal(dias[0], require('../services/timeUtil').dateBRT());
  });

  test('fonte: consolidação e drift-sweep não chamam a EDP (só banco)', () => {
    const SRC = fs.readFileSync(path.join(__dirname, '..', 'services', 'cronService.js'), 'utf8').replace(/\r\n/g, '\n'); // 01/12/2026: checkout CRLF no Windows
    const corpo = (nome) => SRC.slice(SRC.indexOf(`async function ${nome}(`), SRC.indexOf('\n}\n', SRC.indexOf(`async function ${nome}(`)));
    for (const nome of ['runConsolidate', 'runDailyDriftSweep']) {
      assert.doesNotMatch(corpo(nome), /wpaService|getTeams|wpaFetch/, nome);
    }
  });
});

// ── botão do admin e próxima janela ──────────────────────────────────────────

describe('janelas e botão', () => {
  const cron = require('../services/cronService');

  test('próxima janela em BRT', () => {
    const iso = (ms) => new Date(ms).toISOString();
    assert.equal(iso(cron.proximaJanela(Date.parse('2026-10-28T09:00:00Z'))), '2026-10-28T11:00:00.000Z'); // 06h → 08h
    assert.equal(iso(cron.proximaJanela(Date.parse('2026-10-28T11:00:00Z'))), '2026-10-28T15:00:00.000Z'); // 08h → 12h
    assert.equal(iso(cron.proximaJanela(Date.parse('2026-10-28T16:30:00Z'))), '2026-10-28T20:00:00.000Z'); // 13h30 → 17h
    assert.equal(iso(cron.proximaJanela(Date.parse('2026-10-28T21:00:00Z'))), '2026-10-29T11:00:00.000Z'); // 18h → 08h amanhã
  });

  test('1 atualização manual a cada 30 min', () => {
    const estado = { ultima: 0 };
    const t0 = Date.parse('2026-10-28T13:00:00Z');
    assert.deepEqual(cron.reservarAtualizacaoManual(t0, estado), { ok: true });
    const r = cron.reservarAtualizacaoManual(t0 + 29 * 60_000, estado);
    assert.equal(r.ok, false);
    assert.equal(r.liberaEm, t0 + 30 * 60_000);
    assert.equal(estado.ultima, t0, 'recusa não renova a marca');
    assert.deepEqual(cron.reservarAtualizacaoManual(t0 + 30 * 60_000, estado), { ok: true });
  });

  test('fonte: /admin/atualizar-agora e /admin/snapshot passam pelo mesmo limite (e /admin exige admin)', () => {
    const ROTAS = fs.readFileSync(path.join(__dirname, '..', 'routes', 'index.js'), 'utf8');
    assert.match(ROTAS, /router\.use\('\/admin', requireAdmin\)/);
    assert.match(ROTAS, /router\.post\('\/admin\/snapshot', _atualizarAgora\)/);
    assert.match(ROTAS, /router\.post\('\/admin\/atualizar-agora', _atualizarAgora\)/);
    assert.match(ROTAS, /reservarAtualizacaoManual\(\)[\s\S]{0,80}status\(429\)/);
  });
});

// ── painel só lê o guardado ──────────────────────────────────────────────────

describe('painel (soGuardado)', () => {
  const total = () => contador.resumo().total || 0;

  test('sem coleta guardada: [] e nenhuma requisição', async () => {
    wpa._cacheSetor.clear();
    wpa._hidratado.add('DESG');   // não procura no banco
    const antes = pedidos, cAntes = total();
    assert.deepEqual(await wpa.getTeamsBySector('DESG', { soGuardado: true }), []);
    assert.equal(pedidos, antes);
    assert.equal(total(), cAntes);
    assert.equal(wpa.coletaGuardadaEm('DESG'), null);
  });

  test('coleta de hoje, de qualquer idade, é servida em cópia e sem requisição', async () => {
    wpa._cacheSetor.clear();
    const seisHorasAtras = Date.now() - 6 * 3600_000;
    wpa._gravarCacheSetor(wpa._cacheSetor, 'DESG', [{ teamName: 'EQA' }], seisHorasAtras);
    const antes = pedidos;
    const r = await wpa.getTeamsBySector('DESG', { soGuardado: true });
    if (wpa._cacheSetor.get('DESG').dia !== require('../services/timeUtil').dateBRT()) return;   // virou o dia BRT entre as linhas
    assert.deepEqual(r, [{ teamName: 'EQA' }]);
    r[0].teamName = 'mexido';
    assert.deepEqual(await wpa.getTeamsBySector('DESG', { soGuardado: true }), [{ teamName: 'EQA' }]);
    assert.equal(pedidos, antes);
    assert.equal(wpa.coletaGuardadaEm('DESG'), seisHorasAtras);
  });

  test('coleta de ontem não é servida', async () => {
    wpa._cacheSetor.clear();
    wpa._gravarCacheSetor(wpa._cacheSetor, 'DESG', [{ teamName: 'EQA' }], Date.now() - 30 * 3600_000);
    assert.deepEqual(await wpa.getTeamsBySector('DESG', { soGuardado: true }), []);
  });

  test('depois de reiniciar, lê a coleta gravada no banco uma vez só', async () => {
    wpa._cacheSetor.clear();
    wpa._hidratado.delete('DEPT');
    const agora = Date.now();
    const linha = { ts: agora, dia: require('../services/timeUtil').dateBRT(agora), valor: [{ teamName: 'EQB' }] };
    let leituras = 0;
    const ler = async (k) => { leituras++; assert.equal(k, 'painel_coleta_DEPT'); return { data: linha }; };
    assert.deepEqual(await wpa._lerGuardadoPainel('DEPT', ler), [{ teamName: 'EQB' }]);
    await wpa._lerGuardadoPainel('DEPT', ler);
    assert.equal(leituras, 1);
  });

  test('falha ao ler o banco: [] e segue', async () => {
    wpa._cacheSetor.clear();
    wpa._hidratado.delete('DESC');
    assert.deepEqual(await wpa._lerGuardadoPainel('DESC', async () => { throw new Error('pg fora'); }), []);
  });
});

// ── ordem de reconsolidação (P1-54) ─────────────────────────────────────────

describe('reconsolidação de vários dias', () => {
  const cron = require('../services/cronService');

  test('crescente e sem repetição: cada dia termina gravado pelo passe de D+1', () => {
    assert.deepEqual(cron._ordemDeConsolidacao(new Set(['2026-09-01', '2026-08-26', '2026-08-25'])),
      ['2026-08-25', '2026-08-26', '2026-09-01']);
    assert.deepEqual(cron._ordemDeConsolidacao(['2026-08-26', '2026-08-25', '2026-08-26']), ['2026-08-25', '2026-08-26']);
  });

  test('fonte: nenhum loop de consolidateDay em ordem decrescente', () => {
    const SRC = fs.readFileSync(path.join(__dirname, '..', 'services', 'cronService.js'), 'utf8').replace(/\r\n/g, '\n'); // 01/12/2026: checkout CRLF no Windows
    assert.doesNotMatch(SRC, /sort\(\)\.reverse\(\)\)\s*\{\s*try\s*\{\s*await consolidateDay/);
    assert.equal((SRC.match(/_ordemDeConsolidacao\(datasParaConsolidar\)/g) || []).length, 2);
  });
});

// ── fechamento vazio (29/10/2026) ───────────────────────────────────────────

describe('fechamento', () => {
  test('dia com 0 equipes não consolida nem carimba fechamento_ok', async () => {
    const mods = ['../services/wpaService', '../services/dataWriter', '../db/queries'].map(m => require.resolve(m));
    const originais = mods.map(m => require.cache[m]);
    const gravados = [], consolidados = [];
    const fake = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
    fake(mods[0], { getTeamsByDate: async () => [], isSectorDisabled: () => false });
    fake(mods[1], { consolidateDay: async (d) => consolidados.push(d), cleanOldSnapshots: async () => {}, cleanOldNoteDetails: async () => {} });
    fake(mods[2], { setSetting: async (k, v) => gravados.push(k), getSetting: async () => null });
    delete require.cache[require.resolve('../services/cronService')];
    const modo = process.env.DATA_MODE;
    try {
      process.env.DATA_MODE = 'mock';   // sync-logoffs/intervalos/saída da nota saem cedo em mock
      await require('../services/cronService').runFechamento();
    } finally {
      process.env.DATA_MODE = modo;
      mods.forEach((m, i) => { if (originais[i]) require.cache[m] = originais[i]; else delete require.cache[m]; });
      delete require.cache[require.resolve('../services/cronService')];
    }
    assert.deepEqual(consolidados, []);
    assert.ok(!gravados.includes('fechamento_ok'));
  });
});


// ── horários configuráveis (01/12/2026) ──────────────────────────────────────
describe('lerJanelasH (WPA_JANELAS_H)', () => {
  const { lerJanelasH } = require('../services/cronService');
  test('sem variável: padrão 8,12,17', () => {
    assert.deepEqual(lerJanelasH(undefined), [8, 12, 17]);
    assert.deepEqual(lerJanelasH(''), [8, 12, 17]);
  });
  test('lista válida: ordena e tira duplicados', () => {
    assert.deepEqual(lerJanelasH('17, 8,10,12,15,8'), [8, 10, 12, 15, 17]);
  });
  test('valor inválido cai no padrão (nunca pára a coleta)', () => {
    for (const v of ['abc', '8,25', '8,,12', '-1', '8.5']) assert.deepEqual(lerJanelasH(v), [8, 12, 17], v);
  });
});
