import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanConnectionString, parseConnectionString, connect } from '../build/db/connect.js';

test('clean strips a pasted "=", quotes and fixes ;1433;', () => {
  assert.equal(cleanConnectionString('  ="Server=db;1433;Database=x"  '), 'Server=db,1433;Database=x');
  assert.equal(cleanConnectionString("'Server=db'"), 'Server=db');
});

test('parse reads a full connection string', () => {
  const config = parseConnectionString(
    'Server=tcp:db.example,11433;Initial Catalog=stays;User ID=app;Password=p=w;Encrypt=True;TrustServerCertificate=False',
  );
  assert.deepEqual(config, {
    server: 'db.example',
    port: 11433,
    database: 'stays',
    user: 'app',
    password: 'p=w',
    options: { encrypt: true, trustServerCertificate: false },
  });
});

test('parse accepts a bare "tcp:host,port" first part', () => {
  const config = parseConnectionString('tcp:db.example,1433;Database=stays;Uid=app;Pwd=secret');
  assert.equal(config.server, 'db.example');
  assert.equal(config.port, 1433);
  assert.equal(config.user, 'app');
});

test('parse never takes a key=value first part as the server', () => {
  assert.equal(parseConnectionString('Password=secret;Database=stays').server, '');
});

test('a failed connection never puts the password in the error or the logs', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(JSON.stringify(args)));
  await assert.rejects(connect('Password=hunter2;Database=stays'), (err) => {
    assert.match(err.message, /no server found/);
    assert.doesNotMatch(err.message, /hunter2/);
    return true;
  });
  assert.doesNotMatch(logged.join(''), /hunter2/);
});
