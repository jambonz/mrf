// Endpoint.api('uuid_meta_s2s', ...) -> this._request('s2s.*', data): the meta
// session.create mapping and a client.event whose JSON carries a '|'.

const { test } = require('node:test');
const assert = require('node:assert');
const Endpoint = require('../lib/endpoint');

function makeEp() {
  const calls = [];
  const ms = {
    _connection: {
      request: async (cmd, uuid, data) => {
        calls.push({ cmd, uuid, data });
        return {};
      }
    },
    conn: {}
  };
  return { ep: new Endpoint(ms, 'ep-1', null, null), calls };
}

test('uuid_meta_s2s session.create: vendor meta with host, path, auth and key', async () => {
  const { ep, calls } = makeEp();
  const res = await ep.api('uuid_meta_s2s',
    '^^|ep-1|session.create|api.meta.ai|v1/voice/realtime|bearer|key');
  assert.strictEqual(res.body, '+OK');
  assert.deepStrictEqual(calls[0], {
    cmd: 's2s.start', uuid: 'ep-1',
    data: {
      vendor: 'meta', host: 'api.meta.ai', path: 'v1/voice/realtime',
      authType: 'bearer', apiKey: 'key'
    }
  });
});

test('uuid_meta_s2s client.event and session.delete', async () => {
  const { ep, calls } = makeEp();
  const evt = { model: 'm', session: { instructions: 'say a|b' } };
  await ep.api('uuid_meta_s2s', `^^|ep-1|client.event|${JSON.stringify(evt)}`);
  await ep.api('uuid_meta_s2s', '^^|ep-1|session.delete');
  assert.deepStrictEqual(calls[0], { cmd: 's2s.clientEvent', uuid: 'ep-1', data: { event: evt } });
  assert.strictEqual(calls[1].cmd, 's2s.stop');
});
