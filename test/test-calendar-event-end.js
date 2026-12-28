/**
 * Modul: Test - ein Termin, der endet, bevor er beginnt (#4021)
 * Zweck: Der Termin-Dialog weist ein Ende vor dem Beginn ab
 *        (`isEndBeforeStart` in public/shared/date.ts); `POST` und `PUT
 *        /api/v1/calendar` speicherten es, und das MCP-Werkzeug `create_event`
 *        als Weg durch dieselbe Route auch. Erwartet ist die Regel des Dialogs:
 *        das Datum zuerst, die Uhrzeit nur am selben Tag und nur, wenn beide
 *        eine tragen; ein fehlendes Ende ist nie ungueltig. Ein Wert mit Offset
 *        zaehlt erst nach der Umrechnung in die Haushaltszone.
 *        PUT weist nur ab, wenn DIESE Anfrage Beginn oder Ende aendert - wie
 *        bei der Seriengrenze (#1607): ein eingelesener Termin, der schon so in
 *        der Zeile steht, bleibt bearbeitbar, auch wenn er als Instant liegt
 *        und das Formular seine Wanduhrform zurueckschickt.
 *
 * DIE ZONE STEHT FEST (Europe/Berlin, im Maerz 2035 UTC+1): sie ist eine
 * Einstellung und kein Zufall der Maschine.
 *
 * Ausführen: node --test test/test-calendar-event-end.js
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { createCalendarApp } = await import('./calendar-app.js');
const { handleMcpRequest } = await import('../server/mcp/protocol.js');

db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', 'Europe/Berlin')").run();
const ADMIN = Number(db.prepare(`
  INSERT INTO users (username, display_name, password_hash, role)
  VALUES ('admin', 'Admin', 'x', 'admin')
`).run().lastInsertRowid);

// Das MCP-Werkzeug geht per Loopback durch POST /api/v1/calendar (#2616).
const app = await createCalendarApp({
  mount: ['calendar'],
  auth: (/** @type {any} */ req, /** @type {any} */ _res, /** @type {() => void} */ next) => {
    req.authUserId = ADMIN;
    req.authRole = 'admin';
    req.session = { userId: ADMIN, role: 'admin' };
    next();
  },
});
const server = app.listen(0, '127.0.0.1');
/** @type {string} */
const baseUrl = await new Promise((resolve) => server.on('listening',
  () => resolve(`http://127.0.0.1:${server.address().port}`)));
process.env.MCP_INTERNAL_BASE_URL = baseUrl;
test.after(() => server.close());

/**
 * @param {string} method
 * @param {string} route
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<{ status: number, body: any }>}
 */
async function call(method, route, body) {
  const res = await fetch(`${baseUrl}/api/v1/calendar${route}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* kein JSON */ }
  return { status: res.status, body: json };
}

/**
 * @param {{ status: number, body: any }} res
 * @param {string} label
 */
function refused(res, label) {
  assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body, {
    error: 'end_datetime: the event ends before it starts.', code: 400, reason: 'calendar_event_ends_before_start',
  }, label);
}

/**
 * @param {string} title
 * @param {string} start
 * @param {string} end
 * @returns {number}
 */
function insertEvent(title, start, end) {
  return Number(db.prepare(`
    INSERT INTO calendar_events (title, start_datetime, end_datetime, created_by)
    VALUES (?, ?, ?, ?)
  `).run(title, start, end, ADMIN).lastInsertRowid);
}

/** @param {number} id */
const stored = (id) => db.prepare('SELECT start_datetime, end_datetime FROM calendar_events WHERE id = ?').get(id);
/** @param {string} title */
const countTitled = (title) => /** @type {{ n: number }} */ (
  db.prepare('SELECT COUNT(*) AS n FROM calendar_events WHERE title = ?').get(title)
).n;

/** @type {Array<[string, Record<string, unknown>]>} */
const ENDS_BEFORE = [
  ['gleicher Tag, Ende frueher', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T09:00' }],
  ['frueherer Tag', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-09T11:00' }],
  ['ganztaegig, frueherer Tag', { start_datetime: '2035-03-12', end_datetime: '2035-03-11', all_day: true }],
  // 08:30Z ist in Berlin 09:30, vor dem Beginn um 10:00.
  ['Ende mit Offset', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T08:30Z' }],
];

/** @type {Array<[string, Record<string, unknown>]>} */
const VALID = [
  ['Ende gleich Beginn', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T10:00' }],
  ['ganztaegig, ein Tag', { start_datetime: '2035-03-12', end_datetime: '2035-03-12', all_day: true }],
  ['datumsreines Ende am Starttag', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10' }],
  ['ohne Ende', { start_datetime: '2035-03-10T10:00' }],
  // Die Ziffern 09:30 liegen vor 10:00, der Zeitpunkt ist in Berlin 10:30.
  ['Ende mit Offset nach dem Beginn', { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T09:30Z' }],
];

test('POST weist ein Ende vor dem Beginn ab und speichert nichts', async () => {
  for (const [label, body] of ENDS_BEFORE) {
    refused(await call('POST', '/', { title: `POST ${label}`, ...body }), `POST ${label}`);
    assert.equal(countTitled(`POST ${label}`), 0, label);
  }
});

test('POST nimmt ein Ende am oder nach dem Beginn an', async () => {
  for (const [label, body] of VALID) {
    const res = await call('POST', '/', { title: `POST ${label}`, ...body });
    assert.equal(res.status, 201, `POST ${label}: ${JSON.stringify(res.body)}`);
  }
});

test('PUT weist ab, wenn die Anfrage das Ende vor den Beginn legt', async () => {
  const id = insertEvent('PUT Termin', '2035-03-10T10:00', '2035-03-10T11:00');
  refused(await call('PUT', `/${id}`, { end_datetime: '2035-03-10T08:00' }), 'nur Ende');
  refused(await call('PUT', `/${id}`, { start_datetime: '2035-03-10T12:00' }), 'nur Beginn');
  refused(await call('PUT', `/${id}`, { all_day: true, start_datetime: '2035-03-12', end_datetime: '2035-03-11' }), 'ganztaegig');
  assert.deepEqual(stored(id), { start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T11:00' });

  const moved = await call('PUT', `/${id}`, { start_datetime: '2035-03-10T12:00', end_datetime: '2035-03-10T13:00' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const cleared = await call('PUT', `/${id}`, { end_datetime: null });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(stored(id), { start_datetime: '2035-03-10T12:00', end_datetime: null });
});

test('PUT laesst einen Termin bearbeitbar, der schon so in der Zeile steht', async () => {
  // Das Formular schickt Beginn und Ende bei jedem Speichern mit.
  const imported = insertEvent('PUT Import', '2035-03-10T10:00', '2035-03-10T09:00');
  const renamed = await call('PUT', `/${imported}`, {
    title: 'PUT Import neu', start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T09:00',
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  refused(await call('PUT', `/${imported}`, { end_datetime: '2035-03-10T08:00' }), 'Import, neues Ende');

  // Liegt er als Instant in der Zeile, ist seine Wanduhrform keine Aenderung.
  const synced = insertEvent('PUT Sync', '2035-03-10T09:00:00.000Z', '2035-03-10T08:00:00.000Z');
  const resent = await call('PUT', `/${synced}`, {
    title: 'PUT Sync neu', start_datetime: '2035-03-10T10:00', end_datetime: '2035-03-10T09:00',
  });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  refused(await call('PUT', `/${synced}`, { start_datetime: '2035-03-10T10:30' }), 'Sync, neuer Beginn');
});

test('MCP create_event: ein Ende vor dem Beginn ist ein Werkzeugfehler', async () => {
  /** @type {any[]} */
  const internalErrors = [];
  const res = /** @type {any} */ (await handleMcpRequest(db, { kind: 'session', userId: ADMIN, role: 'admin' }, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'create_event', arguments: {
      title: 'MCP Ende vor Beginn', start_datetime: '2035-03-11T15:00', end_datetime: '2035-03-11T14:00',
    } },
  }, (/** @type {any} */ err) => internalErrors.push(err)));
  assert.equal(res.result.isError, true, JSON.stringify(res));
  assert.match(res.result.content[0].text, /end_datetime: the event ends before it starts\./);
  assert.equal(countTitled('MCP Ende vor Beginn'), 0);
  assert.deepEqual(internalErrors, []);
});
