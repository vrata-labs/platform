// Loaded only in the disposable API child. Mirror the API test's DNS and
// address doubles while keeping the HTTPS exchange and certificate checks.
import dns from "node:dns/promises";
import tls from "node:tls";
import { parseServerConnections, serverConnections } from "../../apps/api/dist/plugins/server-connections.js";

const settings = process.env.ROOM_PLUGIN_SERVER_CONNECTIONS;
const [{ url, addresses: [pin] }] = JSON.parse(settings);
const { hostname, port } = new URL(url);
const lookup = dns.lookup.bind(dns);
dns.lookup = (name, options) => name === hostname ? Promise.resolve([{ address: pin, family: 4 }]) : lookup(name, options);
const connect = tls.connect.bind(tls);
tls.connect = function (options, ...args) {
  if (options.host !== pin) return connect(options, ...args);
  if (options.servername !== hostname || options.port !== Number(port) || !options.rejectUnauthorized) throw Error("unexpected test endpoint");
  const socket = connect({ ...options, host: "127.0.0.1" }, ...args);
  Object.defineProperty(socket, "remoteAddress", { value: pin });
  return socket;
};
Object.assign(serverConnections(), parseServerConnections(settings, process.env.TEST_OWNER_DIRECTORY));
