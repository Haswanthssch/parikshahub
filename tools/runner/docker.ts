import { request } from "node:http";

/**
 * Kill and start compose containers through the Docker Engine API, so the runner needs no docker CLI.
 * Inside compose the socket is mounted at /var/run/docker.sock; on a Windows host it is a named pipe.
 */
const SOCKET = process.env.DOCKER_SOCKET ?? (process.platform === "win32" ? String.raw`\\.\pipe\docker_engine` : "/var/run/docker.sock");
const PROJECT = process.env.COMPOSE_PROJECT ?? "parikshahub";

function api(method: string, path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: SOCKET, method, path, headers: { "content-type": "application/json" } }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => {
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`docker ${method} ${path}: ${res.statusCode} ${b}`));
        resolve(b ? JSON.parse(b) : undefined);
      });
    });
    req.on("error", (err) => reject(new Error(`docker socket ${SOCKET} unreachable (mount /var/run/docker.sock): ${err.message}`)));
    req.end();
  });
}

async function containers(service: string): Promise<{ Id: string; Names: string[] }[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.service=${service}`, `com.docker.compose.project=${PROJECT}`] }));
  return api("GET", `/containers/json?all=1&filters=${filters}`);
}

/** Stop (or start) every container of a service: an outage that lasts until we say so (scenario 12). */
export async function stopService(service: string) {
  for (const c of await containers(service)) await api("POST", `/containers/${c.Id}/stop?t=2`);
}
export async function startService(service: string) {
  for (const c of await containers(service)) await api("POST", `/containers/${c.Id}/start`);
}

/** SIGKILL every container of a service (no graceful shutdown), then start them again. */
export async function killAndRestart(service: string, downMs = 2000) {
  const list = await containers(service);
  if (!list.length) throw new Error(`no containers for service ${service}`);
  for (const c of list) await api("POST", `/containers/${c.Id}/kill?signal=SIGKILL`).catch(() => {});
  await new Promise((r) => setTimeout(r, downMs));
  for (const c of list) await api("POST", `/containers/${c.Id}/start`); // 304 (already started by the restart policy) resolves
  return list.length;
}
