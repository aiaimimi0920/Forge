// Preload in the CLI and proxy. Miniflare uses local TCP to talk to workerd.
import { Socket } from 'node:net';

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' ? options.host : args[1];
  if (!['127.0.0.1', '::1'].includes(host)) throw Error('restore requires local transport');
  return connect.apply(this, args);
};
