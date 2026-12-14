'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { actionsFor, discover, splitArgs, findCLI } = require('../cli');

test('custom actions and input choices come from the installed extension', () => {
  const inputs = { mode: { choices: ['Debug', 'Release'] } };
  const [item] = actionsFor({ extensions: [{ name: 'custom', actions: ['verify-all'], inputs }] });
  assert.deepEqual(item.args, ['verify-all']);
  assert.deepEqual(item.inputs, inputs);
  assert.deepEqual(actionsFor({ extensions: [] }), []);
});

test('only ambiguous actions require an explicit extension', () => {
  const actions = actionsFor({ extensions: [
    { name: 'a', actions: ['build', 'test'] }, { name: 'b', actions: ['build'] }
  ] });
  assert.deepEqual(actions.map(a => a.args), [
    ['build', '--extension', 'a'], ['build', '--extension', 'b'], ['test']
  ]);
});

test('custom commands preserve quoted arguments and shell metacharacters', () => {
  assert.deepEqual(splitArgs(`offload --output 'build/**=my dir/' -- echo "" "$HOME" ;`),
    ['--output', 'build/**=my dir/', '--', 'echo', '', '$HOME', ';']);
  assert.throws(() => splitArgs("build '"), /quote/);
  assert.throws(() => splitArgs(' '), /Enter/);
});

test('discovery probes only the read-only flag in the requested directory', async t => {
  const fs = require('node:fs/promises');
  const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'offload test '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cli = dir + '/test cli';
  await fs.writeFile(cli, `#!/bin/sh
test "$*" = '--json --non-interactive --discover' && test -f './test cli' || exit 1
echo '{"version":1,"commands":[],"extensions":[],"installed":[]}'
`, { mode: 0o755 });
  assert.equal(await findCLI(cli), cli);
  assert.deepEqual((await discover(cli, dir)).extensions, []);
  await assert.rejects(findCLI(dir + '/missing'), /executablePath/);
});
