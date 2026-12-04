import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export async function createPlaybackBridge() {
  const script = await readFile(new URL('./windows-playback.ps1', import.meta.url), 'utf8');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  let activeWorker;
  let id = 0;

  function start() {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    let idle;
    const worker = { child, pending, keepAlive, stop };

    function stop() {
      if (activeWorker !== worker) return;
      activeWorker = undefined;
      clearTimeout(idle);
      lines.close();
      child.kill();
      for (const { reject, timeout } of pending.values()) {
        clearTimeout(timeout);
        reject(new Error('Cannot read Windows media controls.'));
      }
      pending.clear();
    }

    function keepAlive() {
      clearTimeout(idle);
      idle = setTimeout(stop, 8000);
    }

    lines.on('line', (line) => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      const call = pending.get(reply?.id);
      if (!call) return;
      pending.delete(reply.id);
      clearTimeout(call.timeout);
      if (reply.error) call.reject(new Error('Windows media controls are unavailable.'));
      else call.resolve(reply);
    });
    child.stdin.on('error', stop);
    child.on('error', stop);
    child.on('exit', stop);
    return worker;
  }

  return (action, position, key) => {
    const worker = activeWorker ??= start();
    worker.keepAlive();
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(worker.stop, 5000);
      worker.pending.set(requestId, { resolve, reject, timeout });
      worker.child.stdin.write(`${JSON.stringify({ id: requestId, action, position, key })}\n`);
    });
  };
}
