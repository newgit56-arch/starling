const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const hex = (bytes) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
const randomHex = (n = 16) => {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map(x => x.toString(16).padStart(2, "0")).join("");
};
const sha256 = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
const key = (job) => `job:${job}`;
const askKey = (ask) => `ask:${ask}`;
const BLOB_CHUNK_SIZE = 1024 * 1024;
const blobKey = (prefix, index) => `blob:${prefix}:${index}`;
async function putBlob(env, prefix, bytes, ttl = 86400) {
  const count = Math.ceil(bytes.byteLength / BLOB_CHUNK_SIZE);
  const writes = [];
  for (let i = 0; i < count; i++) {
    const start = i * BLOB_CHUNK_SIZE;
    writes.push(env.JOBS.put(blobKey(prefix, i), bytes.slice(start, Math.min(start + BLOB_CHUNK_SIZE, bytes.byteLength)), { expirationTtl: ttl }));
  }
  await Promise.all(writes);
  return count;
}
async function getBlob(env, prefix, count, size) {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(size) || size < 1) return null;
  const chunks = await Promise.all(Array.from({ length: count }, (_, i) => env.JOBS.get(blobKey(prefix, i), "arrayBuffer")));
  if (chunks.some(chunk => chunk === null)) return null;
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    const part = new Uint8Array(chunk);
    output.set(part, offset);
    offset += part.byteLength;
  }
  return offset === size ? output : null;
}
async function deleteBlob(env, prefix, count) {
  if (!Number.isSafeInteger(count) || count < 1) return;
  await Promise.all(Array.from({ length: count }, (_, i) => env.JOBS.delete(blobKey(prefix, i))));
}
const authOK = (request, token) => {
  const got = request.headers.get("authorization") || "";
  return got === `Bearer ${token}` && typeof token === "string" && token.length >= 32;
};
async function githubDispatch(env, ask, version, gateway, uploadToken) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW || "build.yml"}/dispatches`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "starling-cloudflare-build"
    },
    body: JSON.stringify({
      ref: env.GITHUB_REF || "starling-mod-builds",
      inputs: { ask, version, gateway, upload_token: uploadToken }
    })
  });
  if (!response.ok) throw new Error(`GitHub workflow dispatch failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, service: "starling-mod-build-worker" });
      }
      if (request.method === "POST" && url.pathname === "/v1/build") {
        const version = url.searchParams.get("version") || "";
        if (!/^\d+(\.\d+){1,3}$/.test(version)) return json({ error: "Invalid game version." }, 400);
        if (version !== (env.GAME_VERSION || "0.9.0")) return json({ error: "This version is not configured for GitHub builds." }, 400);
        const bytes = await request.arrayBuffer();
        if (!bytes.byteLength || bytes.byteLength > 32 * 1024 * 1024) return json({ error: "Invalid or oversized mod bundle." }, 413);
        const digest = await sha256(bytes);
        const job = digest.slice(0, 24);
        const existing = await env.JOBS.get(key(job), "json");
        if (existing && existing.state !== "failed") return json({ job });
        const ask = randomHex(16);
        const uploadToken = randomHex(32);
        const entry = { job, ask, version, sha256: digest, size: bytes.byteLength, state: "queued", created: Date.now(), uploadToken };
        entry.bundleChunks = await putBlob(env, `mods:${ask}`, bytes);
        await env.JOBS.put(key(job), JSON.stringify(entry), { expirationTtl: 86400 });
        await env.JOBS.put(askKey(ask), JSON.stringify({ job }), { expirationTtl: 86400 });
        try {
          await githubDispatch(env, ask, version, url.origin, uploadToken);
        } catch (error) {
          entry.state = "failed";
          entry.error = String(error.message || error).slice(0, 500);
          await env.JOBS.put(key(job), JSON.stringify(entry), { expirationTtl: 3600 });
          return json({ error: entry.error }, 502);
        }
        return json({ job });
      }
      if (parts[0] === "v1" && parts[1] === "github" && parts.length >= 3) {
        const ask = parts[2];
        if (!/^[0-9a-f]{32}$/.test(ask)) return json({ error: "Not found." }, 404);
        const map = await env.JOBS.get(askKey(ask), "json");
        if (!map) return json({ error: "Not found." }, 404);
        const entry = await env.JOBS.get(key(map.job), "json");
        if (!entry) return json({ error: "Not found." }, 404);
        if (request.method === "GET" && parts.length === 3) {
          const bytes = await getBlob(env, `mods:${ask}`, entry.bundleChunks, entry.size);
          if (!bytes) return json({ error: "Mod bundle expired or incomplete." }, 404);
          return new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-length": String(entry.size), "cache-control": "no-store" } });
        }
        if (parts.length === 4 && parts[3] === "status" && request.method === "POST") {
          if (!authOK(request, entry.uploadToken)) return json({ error: "Unauthorized." }, 401);
          const status = await request.json();
          if (!status || !["building", "done", "failed"].includes(status.state)) return json({ error: "Invalid build status." }, 400);
          entry.state = status.state === "done" ? "uploading" : status.state;
          if (status.state === "failed") entry.error = String(status.error || "Build failed.").slice(0, 600);
          if (status.state === "done") {
            if (!Number.isSafeInteger(status.size) || status.size < 1 || !/^[0-9a-f]{64}$/.test(status.sha256)) return json({ error: "Invalid result metadata." }, 400);
            entry.result = { size: status.size, sha256: status.sha256, chunks: Math.ceil(status.size / BLOB_CHUNK_SIZE), build: status.build || {} };
          }
          await env.JOBS.put(key(map.job), JSON.stringify(entry), { expirationTtl: 86400 });
          return json({ ok: true });
        }
        if (parts.length === 4 && parts[3] === "lib" && request.method === "PUT") {
          if (!authOK(request, entry.uploadToken)) return json({ error: "Unauthorized." }, 401);
          if (entry.state !== "uploading" || !entry.result) return json({ error: "Status must be marked done first." }, 409);
          const bytes = await request.arrayBuffer();
          if (bytes.byteLength !== entry.result.size || await sha256(bytes) !== entry.result.sha256) return json({ error: "Library integrity check failed." }, 422);
          entry.result.chunks = await putBlob(env, `results:${map.job}`, bytes);
          entry.state = "done";
          entry.uploadToken = "";
          await env.JOBS.put(key(map.job), JSON.stringify(entry), { expirationTtl: 86400 });
          await deleteBlob(env, `mods:${ask}`, entry.bundleChunks);
          return json({ ok: true });
        }
      }
      if (parts[0] === "v1" && parts[1] === "job" && parts.length >= 3) {
        const job = parts[2];
        if (!/^[0-9a-f]{24}$/.test(job)) return json({ error: "No such job." }, 404);
        const entry = await env.JOBS.get(key(job), "json");
        if (!entry) return json({ error: "No such job." }, 404);
        if (parts.length === 3 && request.method === "GET") {
          if (entry.state === "done") return json({ state: "done", size: entry.result.size, sha256: entry.result.sha256, build: entry.result.build });
          if (entry.state === "failed") return json({ state: "failed", error: entry.error || "Build failed.", settled: false });
          if (entry.state === "building" || entry.state === "uploading") return json({ state: "building", seconds: Math.floor((Date.now() - entry.created) / 1000) });
          return json({ state: "queued", ahead: 0 });
        }
        if (parts.length === 4 && parts[3] === "lib" && request.method === "GET") {
          if (entry.state !== "done") return json({ error: "Build is not ready." }, 404);
          const bytes = await getBlob(env, `results:${job}`, entry.result.chunks, entry.result.size);
          if (!bytes) return json({ error: "Build result expired or incomplete." }, 404);
          return new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-length": String(entry.result.size), "cache-control": "no-store" } });
        }
      }
      return json({ error: "Not found." }, 404);
    } catch (error) {
      return json({ error: String(error.message || error).slice(0, 500) }, 500);
    }
  }
};
