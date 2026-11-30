export function normalizeRepositoryRemote(value: string): string {
  const remote = value.trim();
  const scp = !remote.includes("://") && remote.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1]!.toLowerCase();
    path = scp[2]!;
  } else {
    let url: URL;
    try { url = new URL(remote); } catch { throw new Error("Unresolvable repository identity"); }
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) throw new Error("Unsupported repository remote");
    host = url.hostname.toLowerCase() + (url.port && !(url.protocol === "ssh:" && url.port === "22") ? `:${url.port}` : "");
    path = url.pathname;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!host || !path || /[?#]/.test(path)) throw new Error("Unresolvable repository identity");
  return `${host}/${path}`;
}
