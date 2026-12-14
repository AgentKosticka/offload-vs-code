'use strict';

const { spawn } = require('node:child_process');

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  boldRed: '\x1b[1;31m',
  boldGreen: '\x1b[1;32m',
  boldCyan: '\x1b[1;36m',
  clearLine: '\r\x1b[2K'
};

function crlf(text) {
  return String(text).replace(/\r?\n/g, '\r\n');
}

function decodePayload(ev) {
  if (ev.bytes) return Buffer.from(ev.bytes, 'base64').toString('utf8');
  return ev.text || '';
}

function styleStderr(text) {
  const formatted = crlf(text);
  if (!formatted || formatted.includes('\x1b[')) return formatted;
  return `${ANSI.red}${formatted}${ANSI.reset}`;
}

function buildStreamArgs(args) {
  const first = args.find(a => !a.startsWith('-'));
  if (first === 'logs' && !args.includes('--')) {
    return ['--json', ...args];
  }
  return ['--json', '--pty', ...args];
}

function createPseudoterminal({ cli, args, cwd, label, write, close, onPrompt, spawnFn }) {
  let proc = null;
  let closed = false;
  let streaming = false;
  let statusVisible = false;
  let finalCode = 125;
  const spawnArgs = buildStreamArgs(args);
  const usePTY = spawnArgs.includes('--pty');

  function clearStatus() {
    if (statusVisible) {
      write(ANSI.clearLine);
      statusVisible = false;
    }
  }

  function handleEvent(ev) {
    switch (ev.kind) {
      case 'workspace':
        write(`  ${ANSI.boldCyan}◆ OFFLOAD${ANSI.reset}  ${ANSI.dim}/${ANSI.reset}  ${ANSI.bold}${label}${ANSI.reset}\r\n  ${ANSI.dim}${crlf(ev.text || '')}${ANSI.reset}\r\n\r\n`);
        break;
      case 'accepted':
        clearStatus();
        write(`  ${ANSI.boldGreen}✓${ANSI.reset} Workspace synchronized  ${crlf(ev.text || '')}\r\n  ${ANSI.boldCyan}›${ANSI.reset} Job  ${ev.id || ''}\r\n`);
        break;
      case 'state':
        if (!streaming) {
          write(`${ANSI.clearLine}  ${ANSI.boldCyan}›${ANSI.reset} ${ANSI.dim}${crlf(ev.text || '')}…${ANSI.reset}`);
          statusVisible = true;
        }
        break;
      case 'prompt':
        clearStatus();
        Promise.resolve(onPrompt ? onPrompt(ev.text || '') : false)
          .then(yes => {
            if (proc?.stdin?.writable) {
              proc.stdin.write(JSON.stringify({ kind: 'prompt', text: yes ? 'yes' : 'no' }) + '\n');
            }
          })
          .catch(() => {
            if (proc?.stdin?.writable) {
              proc.stdin.write(JSON.stringify({ kind: 'prompt', text: 'no' }) + '\n');
            }
          });
        break;
      case 'stdout': {
        clearStatus();
        streaming = true;
        const out = decodePayload(ev);
        write(usePTY ? out : crlf(out));
        break;
      }
      case 'stderr':
        clearStatus();
        streaming = true;
        write(styleStderr(decodePayload(ev)));
        break;
      case 'error':
        clearStatus();
        write(`\r\n  ${ANSI.boldRed}✗ Offload${ANSI.reset}  ${crlf(ev.text || '')}\r\n`);
        break;
      case 'artifacts':
        clearStatus();
        write(`  ${ANSI.boldCyan}›${ANSI.reset} Artifacts  ${crlf(ev.text || '')}\r\n`);
        break;
      case 'downloaded':
        clearStatus();
        write(`  ${ANSI.boldGreen}✓${ANSI.reset} Downloaded  ${crlf(ev.text || '')}\r\n`);
        break;
      case 'done':
        clearStatus();
        finalCode = ev.code ?? 0;
        if (finalCode === 0) {
          write(`\r\n  ${ANSI.boldGreen}✓${ANSI.reset} Job completed\r\n`);
        } else {
          write(`\r\n  ${ANSI.boldRed}✗${ANSI.reset} Exited ${finalCode}${ev.text ? '  ·  ' + crlf(ev.text) : ''}\r\n`);
        }
        break;
      default:
        break;
    }
  }

  return {
    open(initialDimensions) {
      const cols = initialDimensions?.columns || 80;
      const rows = initialDimensions?.rows || 24;
      proc = (spawnFn || spawn)(cli, spawnArgs, {
        cwd,
        env: {
          ...process.env,
          COLUMNS: String(cols),
          LINES: String(rows),
          TERM: process.env.TERM || 'xterm-256color'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdoutBuf = '';
      proc.stdout.on('data', chunk => {
        stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            handleEvent(JSON.parse(line));
          } catch {
            clearStatus();
            write(crlf(line) + '\r\n');
          }
        }
      });

      proc.stderr.on('data', chunk => {
        clearStatus();
        write(styleStderr(chunk.toString('utf8')));
      });

      proc.on('error', err => {
        clearStatus();
        write(`\r\n  ${ANSI.boldRed}✗ Offload${ANSI.reset}  ${crlf(err.message)}\r\n`);
        if (!closed) {
          closed = true;
          close(125);
        }
      });

      proc.on('close', code => {
        if (stdoutBuf.trim()) {
          try {
            handleEvent(JSON.parse(stdoutBuf.trim()));
          } catch {
            clearStatus();
            write(crlf(stdoutBuf) + '\r\n');
          }
        }
        if (!closed) {
          closed = true;
          close(code ?? finalCode);
        }
      });
    },

    handleInput(data) {
      if (proc?.stdin?.writable) {
        proc.stdin.write(JSON.stringify({ kind: 'stdin', text: data }) + '\n');
      }
    },

    setDimensions(dimensions) {
      if (proc?.stdin?.writable && dimensions?.rows > 0 && dimensions?.columns > 0) {
        proc.stdin.write(JSON.stringify({ kind: 'resize', rows: dimensions.rows, cols: dimensions.columns }) + '\n');
      }
    },

    close() {
      closed = true;
      if (proc && !proc.killed) {
        proc.kill('SIGINT');
      }
    }
  };
}

module.exports = { buildStreamArgs, crlf, decodePayload, styleStderr, createPseudoterminal };
