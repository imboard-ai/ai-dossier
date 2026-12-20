import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, relative } from 'node:path';
import tls from 'node:tls';

function refuseNetwork() {
  fs.appendFileSync(process.env.WORKFLOW_FIXTURE_FORBIDDEN, 'network\n');
  throw new Error('Network access is disabled in workflow regression fixtures.');
}

globalThis.fetch = refuseNetwork;
http.get = refuseNetwork;
http.request = refuseNetwork;
https.get = refuseNetwork;
https.request = refuseNetwork;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [target] = Array.isArray(args[0]) ? args[0] : args;
  const path = typeof target === 'string' ? target : target?.path;
  // The TSX loader can probe a Unix socket under the isolated temporary directory.
  if (typeof path === 'string' && isAbsolute(path)) {
    const local = relative(tmpdir(), path);
    if (local && !local.startsWith('..') && !isAbsolute(local)) return connect.apply(this, args);
  }
  return refuseNetwork();
};
tls.connect = refuseNetwork;
syncBuiltinESMExports();
