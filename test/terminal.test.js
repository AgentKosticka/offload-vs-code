'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPseudoterminal, buildStreamArgs, styleStderr } = require('../terminal');
const { supportsPTY, isStreamingCommand } = require('../cli');

test('streaming command and capability detection', () => {
  assert.equal(supportsPTY({ capabilities: ['pty', 'stdin'] }), true);
  assert.equal(supportsPTY({ capabilities: [] }), false);
  assert.equal(supportsPTY(null), false);

  assert.equal(isStreamingCommand(['build']), true);
  assert.equal(isStreamingCommand(['--image', 'alpine', '--', 'sh']), true);
  assert.equal(isStreamingCommand(['logs', 'abc123']), true);
  assert.equal(isStreamingCommand(['jobs', '--watch']), false);
  assert.equal(isStreamingCommand(['extension', 'install']), false);
  assert.equal(isStreamingCommand(['plan', 'build']), false);
  assert.equal(isStreamingCommand(['--detach', '--image', 'alpine', '--', 'sleep', '5']), false);
  assert.equal(isStreamingCommand(['--ui=plain', 'build']), false);
  assert.equal(isStreamingCommand(['--json', 'build']), false);

  assert.deepEqual(buildStreamArgs(['build']), ['--json', '--pty', 'build']);
  assert.deepEqual(buildStreamArgs(['logs', 'job1']), ['--json', 'logs', 'job1']);
  assert.match(styleStderr('boom\n'), /\x1b\[31mboom\r\n\x1b\[0m/);
});

test('pseudoterminal streams input, resize, stdout, stderr and prompt', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'offload-pty-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fakeCLI = path.join(dir, 'offload');
  await fs.writeFile(fakeCLI, `#!/usr/bin/env node
const readline = require('node:readline');
console.log(JSON.stringify({ kind: 'workspace', text: 'lab debian' }));
console.log(JSON.stringify({ kind: 'prompt', text: 'Trust project?' }));
const rl = readline.createInterface({ input: process.stdin });
let gotPrompt = false;
rl.on('line', line => {
  const ev = JSON.parse(line);
  if (!gotPrompt && ev.kind === 'prompt') {
    gotPrompt = true;
    console.log(JSON.stringify({ kind: 'accepted', id: 'job1', text: '1 file' }));
    console.log(JSON.stringify({ kind: 'state', id: 'job1', text: 'running' }));
    console.log(JSON.stringify({ kind: 'stdout', text: 'env:' + process.env.COLUMNS + 'x' + process.env.LINES + '\\r\\n' }));
    return;
  }
  if (ev.kind === 'resize') {
    console.log(JSON.stringify({ kind: 'stdout', text: 'resized:' + ev.cols + 'x' + ev.rows + '\\r\\n' }));
  } else if (ev.kind === 'stdin') {
    console.log(JSON.stringify({ kind: 'stdout', text: 'echo:' + ev.text }));
    console.log(JSON.stringify({ kind: 'stderr', text: 'warn\\n' }));
    console.log(JSON.stringify({ kind: 'done', id: 'job1', code: 0 }));
    process.exit(0);
  }
});
`, { mode: 0o755 });

  let output = '';
  let promptAsked = '';
  let sentResize = false;
  let sentInput = false;
  const exitCode = await new Promise(resolve => {
    const pty = createPseudoterminal({
      cli: fakeCLI,
      args: ['build'],
      cwd: dir,
      label: 'Build',
      write: chunk => {
        output += chunk;
        if (!sentResize && output.includes('env:90x30')) {
          sentResize = true;
          pty.setDimensions({ columns: 120, rows: 40 });
        }
        if (!sentInput && output.includes('resized:120x40')) {
          sentInput = true;
          pty.handleInput('hi\r');
        }
      },
      close: code => resolve(code),
      onPrompt: text => {
        promptAsked = text;
        return true;
      }
    });
    pty.open({ columns: 90, rows: 30 });
  });

  assert.equal(exitCode, 0);
  assert.equal(promptAsked, 'Trust project?');
  assert.match(output, /◆ OFFLOAD/);
  assert.match(output, /env:90x30/);
  assert.match(output, /resized:120x40/);
  assert.match(output, /echo:hi/);
  assert.match(output, /\x1b\[31mwarn\r\n\x1b\[0m/);
  assert.match(output, /Job completed/);
});

test('approval owns stdin until acceptance, then the latest terminal size is sent', async () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const messages = [];
  proc.stdin = { writable: true, write: line => messages.push(JSON.parse(line)) };
  let decide;
  const pty = createPseudoterminal({
    args: ['build'], spawnFn: () => proc, write() {}, close() {},
    onPrompt: () => new Promise(resolve => { decide = resolve; })
  });
  const emit = kind => proc.stdout.emit('data', JSON.stringify({ kind }) + '\n');
  pty.open();
  pty.setDimensions({ rows: 20, columns: 60 });
  emit('prompt');
  pty.setDimensions({ rows: 30, columns: 90 });
  pty.handleInput('no\r');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, []);
  decide(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, [{ kind: 'prompt', text: 'yes' }]);
  emit('accepted');
  assert.deepEqual(messages[1], { kind: 'resize', rows: 30, cols: 90 });
  emit('prompt');
  decide(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages[2], { kind: 'prompt', text: 'no' });
});

test('compiler progress and freshness survive a fast task exit', () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let output = '';
  let exit;
  const pty = createPseudoterminal({
    args: ['build'], spawnFn: () => proc,
    write: text => { output += text; }, close: code => { exit = code; }
  });
  pty.open();
  proc.stdout.emit('data', '{"kind":"progress","text":"Checking cached GCC 12"}\n');
  assert.match(output, /Checking cached GCC 12/);
  proc.stdout.emit('data', '{"kind":"fresh","text":"build UP-TO-DATE"}');
  proc.emit('close', 0);
  assert.match(output, /Codebase up to date \(build UP-TO-DATE\)/);
  assert.equal(exit, 0);
});

test('compiler picker sends only the chosen index or cancellation', async () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const messages = [];
  proc.stdin = { writable: true, write: line => messages.push(JSON.parse(line)) };
  let decide;
  const pty = createPseudoterminal({
    args: ['build'], spawnFn: () => proc, write() {}, close() {},
    onCompilerChoice: () => new Promise(resolve => { decide = resolve; })
  });
  pty.open();
  for (const index of [1, undefined]) {
    proc.stdout.emit('data', '{"kind":"compiler-choice","text":"Choose","data":["Download","Cached"]}\n');
    await new Promise(resolve => setImmediate(resolve));
    pty.setDimensions({ rows: 24, columns: 80 });
    decide(index);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(messages, [{kind:'compiler-choice', text:'2'}, {kind:'compiler-choice', text:''}]);
});
