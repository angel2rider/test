/**
 * CLOUDFLARE WORKER: Pichost Backend (Now with Google Auth)
 */

const getCorsHeaders = (request) => {
  const origin = request.headers.get("Origin") || "http://localhost";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Cookie",
    "Access-Control-Allow-Credentials": "true",
    // Lets the frontend tell a cache hit from a Telegram round-trip when diagnosing slow loads.
    "Access-Control-Expose-Headers": "X-Pichost-Cache, Content-Length, Content-Range, Accept-Ranges",
    "Vary": "Origin",
  };
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Handle Preflight CORS
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: getCorsHeaders(request) });
    }

    let response;

    try {
      // ROUTES
      if (path === "/register" && request.method === "POST") response = await register(request, env);
      else if (path === "/login" && request.method === "POST") response = await login(request, env);
      else if (path === "/google-login" && request.method === "POST") response = await googleLogin(request, env);
      else if (path === "/logout") response = await logout();
      else if (path === "/me" && request.method === "GET") response = await getMe(request, env);
      else if (path === "/preferences" && request.method === "GET") response = await getPreferences(request, env);
      else if (path === "/preferences" && request.method === "POST") response = await savePreferences(request, env);
      else if (path === "/upload" && request.method === "POST") response = await uploadImage(request, env, ctx);
      else if (path === "/rename" && request.method === "POST") response = await renameImage(request, env);
      else if (path === "/list") response = await listImages(request, env);
      else if (path.startsWith("/raw/")) {
        const rawParam = path.split("/")[2] || "";
        const id = rawParam.split(".")[0];
        response = await rawImage(id, request, env, ctx);
      }
      else if (path.startsWith("/view/")) {
        const rawParam = path.split("/")[2] || "";
        const id = rawParam.split(".")[0];
        response = await viewImage(id, request, env);
      }
      else if (path.startsWith("/delete/")) {
        const rawParam = path.split("/")[2] || "";
        const id = rawParam.split(".")[0];
        response = await deleteImage(id, request, env, ctx);
      }
      else if (path.startsWith("/thumb/")) {
        const rawParam = path.split("/")[2] || "";
        const id = rawParam.split(".")[0];
        response = await thumbImage(id, request, env, ctx);
      }
      else if (path.startsWith("/download/")) {
        const rawParam = path.split("/")[2] || "";
        const id = rawParam.split(".")[0];
        response = await downloadImage(id, request, env, ctx);
      }
      else response = new Response("API OK", { status: 200 });
    } catch (e) {
      response = new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }

    // Inject CORS headers
    const finalResponse = new Response(response.body, response);
    const headers = getCorsHeaders(request);
    Object.entries(headers).forEach(([key, value]) => finalResponse.headers.set(key, value));
    
    return finalResponse;
  }
};

// --- UTILITIES ---

function randomID() { return crypto.randomUUID().slice(0, 8); }

// Sessions are signed with SESSION_SECRET so the cookie cannot simply be forged by
// writing `session=someone_else` into the browser. The username travels in clear text
// (it is not a secret) and is covered by an HMAC.
//
// SESSION_SECRET is the intended source. Falling back to TELEGRAM_BOT_TOKEN keeps a
// freshly deployed Worker working without new configuration - that value is already a
// required secret that never leaves the Worker, so it is not a downgrade, but rotating
// the bot token will sign everyone out.
const SESSION_MAX_AGE = 60 * 60 * 24 * 365;

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function sessionSecret(env) {
  return (env && (env.SESSION_SECRET || env.TELEGRAM_BOT_TOKEN)) || "";
}

async function signSession(username, env) {
  const secret = sessionSecret(env);
  if (!secret) return null; // nothing to sign with -> no verifiable session can be issued
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(username));
  return toHex(sig).slice(0, 32);
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function createSessionCookie(username, env) {
  const sig = await signSession(username, env);
  if (!sig) return null;
  return `session=${encodeURIComponent(username)}.${sig}; Path=/; HttpOnly; Max-Age=${SESSION_MAX_AGE}; Secure; SameSite=None`;
}

async function getSessionUser(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;

  const value = decodeURIComponent(m[1]);
  const dot = value.lastIndexOf(".");
  if (dot === -1) return null;

  const username = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!username || !sig) return null;

  const expected = await signSession(username, env);
  if (!expected || !timingSafeEqual(sig, expected)) return null;
  return username;
}

async function hashPassword(password) {
  const enc = new TextEncoder().encode(password);
  const hash = await crypto.subtle.digest("SHA-256", enc);
  return[...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// --- HANDLERS ---

async function getMe(request, env) {
  const username = await getSessionUser(request, env);
  if (!username) return new Response("Unauthorized", { status: 401 });

  const userData = await env.IMG_KV.get(`user:${username}`);
  if (!userData) return new Response("User not found", { status: 404 });

  const user = JSON.parse(userData);

  // Return formatted user profile
  const profile = {
    username: username,
    name: user.name || username,
    email: user.email || "Standard Account",
    picture: user.picture || null,
    isGoogle: !!user.google,
    preferences: user.preferences || {}
  };

  return new Response(JSON.stringify(profile), {
    headers: { "Content-Type": "application/json" }
  });
}

async function getPreferences(request, env) {
  const username = await getSessionUser(request, env);
  if (!username) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });

  const userData = await env.IMG_KV.get(`user:${username}`);
  if (!userData) return new Response(JSON.stringify({ preferences: {} }), { headers: { "Content-Type": "application/json" } });

  const user = JSON.parse(userData);
  return new Response(JSON.stringify({ success: true, preferences: user.preferences || {} }), {
    headers: { "Content-Type": "application/json" }
  });
}

async function savePreferences(request, env) {
  const username = await getSessionUser(request, env);
  if (!username) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });

  const userData = await env.IMG_KV.get(`user:${username}`);
  if (!userData) return new Response(JSON.stringify({ error: "User not found" }), { status: 404, headers: { "Content-Type": "application/json" } });

  try {
    const body = await request.json();
    const newPrefs = body.preferences || body;
    const user = JSON.parse(userData);
    user.preferences = Object.assign({}, user.preferences || {}, newPrefs);
    user.updated = Date.now();

    await env.IMG_KV.put(`user:${username}`, JSON.stringify(user));
    return new Response(JSON.stringify({ success: true, preferences: user.preferences }), {
      headers: { "Content-Type": "application/json" }
    });
  } catch(e) {
    return new Response(JSON.stringify({ error: "Failed to save preferences: " + e.message }), { status: 400, headers: { "Content-Type": "application/json" } });
  }
}

async function googleLogin(request, env) {
  try {
    const { token } = await request.json();
    if (!token) return new Response("No token provided", { status: 400 });

    // Verify token with Google
    const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${token}`);
    const googleData = await googleRes.json();

    if (!googleRes.ok || !googleData.sub) {
      return new Response("Invalid Google Token", { status: 401 });
    }

    const { sub, email, picture, name } = googleData;
    const internalUsername = `google_${sub}`;

    // Check if user exists in KV, if not, create them
    const existing = await env.IMG_KV.get(`user:${internalUsername}`);
    if (!existing) {
      await env.IMG_KV.put(`user:${internalUsername}`, JSON.stringify({
        google: true,
        email: email,
        picture: picture,
        name: name,
        created: Date.now()
      }));
    }

    // Issue standard session cookie
    const cookie = await createSessionCookie(internalUsername, env);
    if (!cookie) return new Response("Session signing is not configured on the Worker", { status: 500 });

    return new Response(JSON.stringify({ success: true, email, picture, name }), {
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": cookie
      }
    });

  } catch (e) {
    return new Response("Google Login Failed", { status: 500 });
  }
}

async function register(request, env) {
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Invalid form data", { status: 400 });

  const username = form.get("username");
  const password = form.get("password");
  
  if (!username || !password || username.length < 3 || password.length < 4) {
    return new Response("Username/Password too short", { status: 400 });
  }

  const existing = await env.IMG_KV.get(`user:${username}`);
  if (existing) return new Response("User already exists", { status: 409 });

  const passHash = await hashPassword(password);
  await env.IMG_KV.put(`user:${username}`, JSON.stringify({ password: passHash, created: Date.now() }));
  return new Response("User created", { status: 201 });
}

async function login(request, env) {
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Invalid form data", { status: 400 });

  const username = form.get("username");
  const password = form.get("password");

  const userData = await env.IMG_KV.get(`user:${username}`);
  if (!userData) return new Response("User not found", { status: 401 });

  try {
    const user = JSON.parse(userData);
    if(user.google) return new Response("Please sign in with Google", { status: 400 });

    const passHash = await hashPassword(password);
    if (passHash !== user.password) return new Response("Wrong password", { status: 401 });

    const cookie = await createSessionCookie(username, env);
    if (!cookie) return new Response("Session signing is not configured on the Worker", { status: 500 });

    return new Response(JSON.stringify({ success: true, username }), {
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": cookie
      }
    });
  } catch(e) {
    return new Response("Corrupted user data", { status: 500 });
  }
}

async function logout() {
  return new Response(JSON.stringify({ success: true }), {
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": "session=; Path=/; Max-Age=0; Secure; SameSite=None" 
    }
  });
}

async function handleCachedRequest(request, env, handlerFn) {
  const cache = caches.default;
  const url = new URL(request.url);
  const cacheHeader = request.headers.get("Cache-Control") || "";
  const bypass = request.headers.get("Range") || cacheHeader.includes("no-cache") || url.searchParams.has("v") || url.searchParams.has("cb");
  
  if (!bypass) {
    const cachedResponse = await cache.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }
  }

  const response = await handlerFn();
  if (response.status === 200 && !bypass) {
    const cacheResponse = response.clone();
    cacheResponse.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    cacheResponse.headers.set("CDN-Cache-Control", "public, max-age=31536000");
    await cache.put(request, cacheResponse).catch(() => {});
  }
  return response;
}

async function uploadImage(request, env, ctx) {
  const user = await getSessionUser(request, env);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const form = await request.formData().catch(() => null);
  const file = form ? form.get("file") : null;
  if (!file || !file.name) return new Response("No file provided", { status: 400 });

  const MAX_SIZE = 20 * 1024 * 1024; // 20MB limit for Telegram Bot API
  if (file.size && file.size > MAX_SIZE) {
    return new Response("File exceeds Telegram 20MB size limit", { status: 400 });
  }

  const filename = file.name.toLowerCase();
  const isGif = filename.endsWith('.gif') || file.type === 'image/gif';
  const isVideo = file.type.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(filename);
  let tgData = null;
  let lastError = "";

  const fileBuffer = await file.arrayBuffer();

  if (isVideo) {
    // 1. Try sendVideo for videos
    const vidForm = new FormData();
    vidForm.append("chat_id", env.TELEGRAM_CHAT_ID);
    vidForm.append("video", new Blob([fileBuffer], { type: file.type || 'video/mp4' }), file.name);
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendVideo`, {
        method: "POST", body: vidForm
      });
      const data = await res.json();
      if (data.ok) tgData = data;
      else lastError = data.description;
    } catch(e) { lastError = e.message; }

    // 2. Fall back to sendDocument for video files
    if (!tgData) {
      const docForm = new FormData();
      docForm.append("chat_id", env.TELEGRAM_CHAT_ID);
      docForm.append("document", new Blob([fileBuffer], { type: file.type || 'video/mp4' }), file.name);
      try {
        const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, {
          method: "POST", body: docForm
        });
        const data = await res.json();
        if (data.ok) tgData = data;
        else lastError = data.description;
      } catch(e) { lastError = e.message; }
    }
  } else if (isGif) {
    // 1. Try sendDocument first to preserve raw GIF binary format & animation frames
    const docForm = new FormData();
    docForm.append("chat_id", env.TELEGRAM_CHAT_ID);
    docForm.append("document", new Blob([fileBuffer], { type: 'image/gif' }), file.name);
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, {
        method: "POST", body: docForm
      });
      const data = await res.json();
      if (data.ok) tgData = data;
      else lastError = data.description;
    } catch(e) { lastError = e.message; }

    // 2. Fall back to sendAnimation if sendDocument is restricted
    if (!tgData) {
      const animForm = new FormData();
      animForm.append("chat_id", env.TELEGRAM_CHAT_ID);
      animForm.append("animation", new Blob([fileBuffer], { type: 'image/gif' }), file.name);
      try {
        const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendAnimation`, {
          method: "POST", body: animForm
        });
        const data = await res.json();
        if (data.ok) tgData = data;
        else lastError = data.description;
      } catch(e) { lastError = e.message; }
    }
  }

  // 3. Photo upload for standard images (or ultimate fallback)
  if (!tgData) {
    const photoForm = new FormData();
    photoForm.append("chat_id", env.TELEGRAM_CHAT_ID);
    photoForm.append("photo", new Blob([fileBuffer], { type: file.type || 'image/jpeg' }), file.name);
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
        method: "POST", body: photoForm
      });
      const data = await res.json();
      if (data.ok) tgData = data;
      else lastError = data.description;
    } catch(e) { lastError = e.message; }
  }

  if (!tgData || !tgData.ok) {
    return new Response(`Telegram Error: ${lastError || "Upload failed"}`, { status: 500 });
  }

  const id = randomID();
  let fileId = null;
  if (isGif && tgData.result.document) {
    fileId = tgData.result.document.file_id;
  } else if (tgData.result.video) {
    fileId = tgData.result.video.file_id;
  } else if (tgData.result.animation) {
    fileId = tgData.result.animation.file_id;
  } else if (tgData.result.document) {
    fileId = tgData.result.document.file_id;
  } else if (tgData.result.photo && tgData.result.photo.length > 0) {
    fileId = tgData.result.photo[tgData.result.photo.length - 1].file_id;
  }

  if (!fileId) return new Response("Failed to obtain file ID from Telegram", { status: 500 });

  const filePath = await getFilePath(fileId, env);
  const uploaded = Date.now();
  await env.IMG_KV.put(`img:${id}`, JSON.stringify({
    file_id: fileId,
    file_path: filePath,
    message_id: tgData.result.message_id,
    filename: file.name,
    owner: user,
    uploaded
  }));

  // Keep the per-user index fresh (skips if index not built yet)
  await updateIndex(env, user, a => [{ id, filename: file.name, timestamp: uploaded, file_path: filePath }, ...a]);

  // Pre-populate Hugging Face S3 Bucket Acceleration Cache in background
  const desc = describeMedia({ id, filename: file.name, file_path: filePath });
  const bgCache = saveToHFBucket(desc.cacheKey, fileBuffer, desc.contentType, env).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(bgCache);
  }

  return new Response(JSON.stringify({ id, raw: `/raw/${id}`, thumb: `/thumb/${id}`, filename: file.name, timestamp: uploaded, file_path: filePath }), {
    headers: { "Content-Type": "application/json" }
  });
}

async function listImages(request, env) {
  const user = await getSessionUser(request, env);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const indexKey = `index:${user}`;

  // Fast path: a single KV read of the per-user index
  try {
    const raw = await env.IMG_KV.get(indexKey);
    if (raw) {
      const arr = JSON.parse(raw);
      let needsSave = false;

      // Auto-migrate any items with missing file_path
      for (const item of arr) {
        if (!item.file_path && item.id) {
          try {
            const d = await env.IMG_KV.get(`img:${item.id}`);
            if (d) {
              const m = JSON.parse(d);
              if (m.file_path) {
                item.file_path = m.file_path;
                needsSave = true;
              } else if (m.file_id) {
                const freshFp = await getFilePath(m.file_id, env);
                m.file_path = freshFp;
                item.file_path = freshFp;
                await env.IMG_KV.put(`img:${item.id}`, JSON.stringify(m)).catch(() => {});
                needsSave = true;
              }
            }
          } catch(e) {}
        }
      }

      if (needsSave) {
        await env.IMG_KV.put(indexKey, JSON.stringify(arr)).catch(() => {});
      }

      const results = arr.map(e => ({
        id: e.id,
        raw: `/raw/${e.id}`,
        thumb: `/thumb/${e.id}`,
        filename: e.filename || 'image.jpg',
        timestamp: e.timestamp || 0,
        file_path: e.file_path || ''
      }));
      results.sort((a,b) => (b.timestamp || 0) - (a.timestamp || 0));
      return new Response(JSON.stringify(results), {
        headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=5" }
      });
    }
  } catch(e) { /* fall through to legacy rebuild */ }

  // Legacy path: scan all img:* keys (first list / migration). Builds index for future speed.
  try {
    const list = await env.IMG_KV.list({ prefix: "img:", limit: 1000 });

    const allData = await Promise.all(list.keys.map(key => env.IMG_KV.get(key.name).catch(() => null)));

    const results = [];
    for (let i = 0; i < allData.length; i++) {
      const data = allData[i];
      if (data) {
        try {
          const meta = JSON.parse(data);
          if (meta.owner === user) {
            const id = list.keys[i].name.replace("img:", "");
            if (!meta.file_path && meta.file_id) {
              try {
                meta.file_path = await getFilePath(meta.file_id, env);
                await env.IMG_KV.put(`img:${id}`, JSON.stringify(meta)).catch(() => {});
              } catch(e) {}
            }
            results.push({ id, raw: `/raw/${id}`, thumb: `/thumb/${id}`, filename: meta.filename || 'image.jpg', timestamp: meta.uploaded, file_path: meta.file_path || '' });
          }
        } catch(e) {}
      }
    }

    results.sort((a,b) => (b.timestamp || 0) - (a.timestamp || 0));

    // Build the per-user index so subsequent /list calls are O(1) KV reads
    const indexArr = results.map(r => ({ id: r.id, filename: r.filename, timestamp: r.timestamp, file_path: r.file_path || '' }));
    await env.IMG_KV.put(indexKey, JSON.stringify(indexArr));

    return new Response(JSON.stringify(results), {
      headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=5" }
    });
  } catch(e) {
    return new Response("Failed to fetch list", { status: 500 });
  }
}

function buildTelegramFileURL(filePath, env) {
  return `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`;
}

// Returns just the stable file_path (cached in KV so we skip this call on every view)
async function getFilePath(file_id, env) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${file_id}`);
  const j = await r.json();
  if(!j.ok) throw new Error("File not found on Telegram");
  return j.result.file_path;
}

async function getTelegramURL(file_id, env) {
  return buildTelegramFileURL(await getFilePath(file_id, env), env);
}

// Per-user index: one KV read replaces N per-image reads on /list.
// Mutates the existing index array if present; otherwise leaves it for lazy rebuild.
async function updateIndex(env, user, fn) {
  const key = `index:${user}`;
  const raw = await env.IMG_KV.get(key);
  if (!raw) return;
  let arr = [];
  try { arr = JSON.parse(raw); } catch(e) { return; }
  arr = fn(arr);
  await env.IMG_KV.put(key, JSON.stringify(arr));
}

function getImageContentType(filename, meta) {
  // 1. Primary source of truth: actual underlying file payload stored on Telegram
  if (meta && meta.file_path) {
    const fp = meta.file_path.toLowerCase();
    if (fp.startsWith('animations/') || fp.includes('animations') || fp.endsWith('.mp4')) return 'video/mp4';
    if (fp.endsWith('.gif')) return 'image/gif';
    if (fp.endsWith('.png')) return 'image/png';
    if (fp.endsWith('.jpg') || fp.endsWith('.jpeg')) return 'image/jpeg';
    if (fp.endsWith('.webp')) return 'image/webp';
    if (fp.startsWith('photos/')) return 'image/jpeg';
  }
  // 2. Secondary fallback: original user upload filename extension
  const name = (filename || (meta && meta.filename) || 'file.jpg').toLowerCase();
  if (name.endsWith('.gif')) return 'image/gif';
  if (/\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(name)) return 'video/mp4';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

// One place that decides how a stored object is described, so /raw, /thumb, /download and
// /view cannot disagree about it (they used to, and that is how a GIF ended up with a URL
// whose extension contradicted its own Content-Type).
//
// Two separate facts:
//   kind    - what the user uploaded. A GIF stays a GIF even after Telegram re-encodes it
//             to mp4, so gallery labels and copy behaviour follow this.
//   ext     - what URL suffix the Worker serves. Must match the stored bytes.
function describeMedia(meta) {
  const filename = meta.filename || '';
  const lower = filename.toLowerCase();
  const fp = (meta.file_path || '').toLowerCase();

  const isMp4Stored = fp.startsWith('animations/') || fp.includes('animations') || fp.endsWith('.mp4');
  const isGifStored = fp.endsWith('.gif') && !isMp4Stored;

  const nameIsGif = lower.endsWith('.gif');
  const nameIsVideo = /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(lower);

  let kind;
  if (nameIsGif) kind = 'gif';
  else if (nameIsVideo) kind = 'video';
  else if (isGifStored) kind = 'gif';
  else if (isMp4Stored) kind = 'video';
  else kind = 'image';

  const dotIdx = lower.lastIndexOf('.');
  const nameExt = dotIdx !== -1 ? lower.slice(dotIdx + 1) : '';
  const validExt = (e) => !!e && e.length <= 5 && /^[a-z0-9]+$/.test(e);

  let ext;
  if (isMp4Stored) ext = 'mp4';
  else if (isGifStored) ext = 'gif';
  else if (validExt(nameExt)) ext = nameExt;
  else {
    const fpExt = fp.slice(fp.lastIndexOf('.') + 1);
    ext = validExt(fpExt) ? fpExt : 'jpg';
  }

  return {
    filename,
    kind,
    ext,
    isGif: kind === 'gif',
    isVid: kind === 'video',
    // Whether the gallery/lightbox should use <video>: true for anything the Worker
    // serves as video/*, which includes mp4-backed GIFs and .mov/.webm uploads.
    isVideoStream: isMp4Stored || kind === 'video',
    contentType: getImageContentType(filename, meta),
    // Key used for the Hugging Face acceleration cache.
    cacheKey: `${meta.id}.${ext}`,
  };
}

async function fetchTelegramImageStream(meta, request, env) {
  let fileUrl = meta.file_path ? buildTelegramFileURL(meta.file_path, env) : await getTelegramURL(meta.file_id, env);
  
  const headers = {};
  if (request) {
    const range = request.headers.get("Range");
    if (range) headers["Range"] = range;
  }

  let img = await fetch(fileUrl, { headers, method: request ? request.method : 'GET' });
  
  // If the cached file_path has expired or failed (non-200 OK), refresh via Telegram getFile API
  if (!img.ok && meta.file_id) {
    try {
      const freshPath = await getFilePath(meta.file_id, env);
      fileUrl = buildTelegramFileURL(freshPath, env);
      img = await fetch(fileUrl, { headers, method: request ? request.method : 'GET' });
      if (img.ok && meta.id) {
        meta.file_path = freshPath;
        env.IMG_KV.put(`img:${meta.id}`, JSON.stringify(meta)).catch(() => {});
      }
    } catch(e) {}
  }

  return { img, fileUrl };
}

// --- HUGGING FACE S3 STORAGE BUCKET CACHE LAYER ---
// Credentials are Worker secrets only (wrangler secret put HF_S3_KEY / HF_S3_SECRET).
// When they are absent the cache layer disables itself and delivery falls back to
// Telegram on every request.
const HF_S3_NAMESPACE = "Angelrider";
const HF_S3_BUCKET = "pichost";
const HF_S3_HOST = "s3.hf.co";
const HF_S3_REGION = "us-east-1";

function getHFS3Config(env) {
  return {
    accessKeyId: env && env.HF_S3_KEY,
    secretAccessKey: env && env.HF_S3_SECRET,
    namespace: (env && env.HF_S3_NAMESPACE) || HF_S3_NAMESPACE,
    bucket: (env && env.HF_S3_BUCKET) || HF_S3_BUCKET,
    host: HF_S3_HOST,
    region: HF_S3_REGION
  };
}

async function sha256Hex(data) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(keyBuf, dataBuf) {
  const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return await crypto.subtle.sign('HMAC', key, dataBuf);
}

async function getSignatureKey(key, dateStamp, regionName, serviceName) {
  const enc = new TextEncoder();
  const kSecret = enc.encode('AWS4' + key);
  const kDate = await hmacSha256(kSecret, enc.encode(dateStamp));
  const kRegion = await hmacSha256(kDate, enc.encode(regionName));
  const kService = await hmacSha256(kRegion, enc.encode(serviceName));
  return await hmacSha256(kService, enc.encode('aws4_request'));
}

async function signS3Request({ method, path, body, accessKeyId, secretAccessKey, host, region = 'us-east-1' }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.substring(0, 8);

  const payloadHash = body ? await sha256Hex(body) : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = `${method}\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const canonicalRequestHash = await sha256Hex(canonicalRequest);

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${canonicalRequestHash}`;

  const signingKey = await getSignatureKey(secretAccessKey, dateStamp, region, 's3');
  const signatureBuf = await hmacSha256(signingKey, new TextEncoder().encode(stringToSign));
  const signature = Array.from(new Uint8Array(signatureBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

  const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    'Authorization': authorizationHeader,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    'host': host
  };
}

async function fetchFromHFBucket(key, request, env) {
  const cfg = getHFS3Config(env);
  if (!cfg.accessKeyId || !cfg.secretAccessKey) return { ok: false };

  const path = `/${cfg.namespace}/${cfg.bucket}/${encodeURIComponent(key)}`;
  try {
    const authHeaders = await signS3Request({
      method: request ? request.method : 'GET',
      path,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      host: cfg.host,
      region: cfg.region
    });

    const headers = new Headers(authHeaders);
    if (request && request.headers.get("Range")) {
      headers.set("Range", request.headers.get("Range"));
    }

    const res = await fetch(`https://${cfg.host}${path}`, {
      method: request ? request.method : 'GET',
      headers
    });

    if (res.ok || res.status === 206) {
      return { ok: true, res };
    }
  } catch(e) {}
  return { ok: false };
}

async function saveToHFBucket(key, fileOrBuffer, contentType, env) {
  const cfg = getHFS3Config(env);
  if (!cfg.accessKeyId || !cfg.secretAccessKey) return;

  const path = `/${cfg.namespace}/${cfg.bucket}/${encodeURIComponent(key)}`;
  try {
    let buf;
    if (fileOrBuffer instanceof ArrayBuffer) {
      buf = fileOrBuffer;
    } else if (fileOrBuffer && typeof fileOrBuffer.arrayBuffer === 'function') {
      buf = await fileOrBuffer.arrayBuffer();
    } else if (fileOrBuffer instanceof Uint8Array) {
      buf = fileOrBuffer.buffer;
    }

    if (!buf) return;

    const authHeaders = await signS3Request({
      method: 'PUT',
      path,
      body: buf,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      host: cfg.host,
      region: cfg.region
    });

    const headers = new Headers(authHeaders);
    if (contentType) headers.set("Content-Type", contentType);
    headers.set("Content-Length", buf.byteLength.toString());

    await fetch(`https://${cfg.host}${path}`, {
      method: 'PUT',
      headers,
      body: buf
    });
  } catch(e) {
    // Non-blocking background caching
  }
}

async function deleteFromHFBucket(key, env) {
  const cfg = getHFS3Config(env);
  if (!cfg.accessKeyId || !cfg.secretAccessKey) return;

  const path = `/${cfg.namespace}/${cfg.bucket}/${encodeURIComponent(key)}`;
  try {
    const authHeaders = await signS3Request({
      method: 'DELETE',
      path,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      host: cfg.host,
      region: cfg.region
    });

    await fetch(`https://${cfg.host}${path}`, {
      method: 'DELETE',
      headers: authHeaders
    });
  } catch(e) {}
}

async function rawImage(id, request, env, ctx) {
  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });
  
  try {
    const meta = JSON.parse(data);
    meta.id = id;

    if (!meta.file_path && meta.file_id) {
      try {
        meta.file_path = await getFilePath(meta.file_id, env);
        await env.IMG_KV.put(`img:${id}`, JSON.stringify(meta)).catch(() => {});
      } catch(e) {}
    }
    
    const desc = describeMedia(meta);
    const isMp4 = desc.isVideoStream;
    const isGif = desc.isGif && desc.ext === 'gif';
    const cacheKey = desc.cacheKey;

    if (request && request.url) {
      const url = new URL(request.url);
      const pathname = url.pathname.toLowerCase();
      
      // If requested as .gif but file on Telegram is actually an MP4 video animation
      if (pathname.endsWith('.gif') && isMp4) {
        url.pathname = url.pathname.replace(/\.gif$/i, '.mp4');
        return new Response(null, {
          status: 302,
          headers: {
            "Location": url.toString(),
            "Cache-Control": "no-cache, no-store, must-revalidate"
          }
        });
      }
      
      // If requested as .mp4 but file on Telegram is actually a raw GIF document
      if (pathname.endsWith('.mp4') && isGif) {
        url.pathname = url.pathname.replace(/\.mp4$/i, '.gif');
        return new Response(null, {
          status: 302,
          headers: {
            "Location": url.toString(),
            "Cache-Control": "no-cache, no-store, must-revalidate"
          }
        });
      }
    }

    const contentType = getImageContentType(meta.filename, meta);
    const resHeaders = new Headers();
    resHeaders.set("Content-Type", contentType);
    resHeaders.set("Cache-Control", "public, max-age=31536000, immutable");
    resHeaders.set("CDN-Cache-Control", "public, max-age=31536000");
    resHeaders.set("Accept-Ranges", "bytes");

    // 1. FAST PATH: Check Hugging Face S3 Bucket Cache (sub-50ms Edge Delivery)
    const hfCache = await fetchFromHFBucket(cacheKey, request, env);
    if (hfCache.ok && hfCache.res) {
      resHeaders.set("X-Pichost-Cache", "HIT-HUGGINGFACE-BUCKET");
      if (hfCache.res.headers.get("Content-Range")) resHeaders.set("Content-Range", hfCache.res.headers.get("Content-Range"));
      if (hfCache.res.headers.get("Content-Length")) resHeaders.set("Content-Length", hfCache.res.headers.get("Content-Length"));

      if (request && request.method === "HEAD") {
        return new Response(null, { status: hfCache.res.status, headers: resHeaders });
      }
      return new Response(hfCache.res.body, { status: hfCache.res.status, headers: resHeaders });
    }

    // 2. SLOW PATH: Cache MISS -> Stream from Telegram (Source of Truth) and populate Hugging Face Bucket
    const { img } = await fetchTelegramImageStream(meta, request, env);

    if (!img.ok && img.status !== 206) {
      return new Response("Failed to load file from storage backend", { status: img.status });
    }

    resHeaders.set("X-Pichost-Cache", "MISS-TELEGRAM");
    if (img.headers.get("Content-Range")) resHeaders.set("Content-Range", img.headers.get("Content-Range"));
    if (img.headers.get("Content-Length")) resHeaders.set("Content-Length", img.headers.get("Content-Length"));

    if (request && request.method === "HEAD") {
      return new Response(null, { status: img.status, headers: resHeaders });
    }

    // Tee the readable stream so client gets bytes instantly while background caches to Hugging Face
    const [clientStream, cacheStream] = img.body.tee();
    const bgTask = new Response(cacheStream).arrayBuffer().then(buf => saveToHFBucket(cacheKey, buf, contentType, env)).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(bgTask);
    }

    return new Response(clientStream, {
      status: img.status,
      headers: resHeaders
    });
  } catch(e) { return new Response("Image load error", { status: 500 }); }
}

async function viewImage(id, request, env) {
  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });

  try {
    const meta = JSON.parse(data);
    meta.id = id;
    const filename = meta.filename || 'media.gif';

    // Shared description, so this page links to exactly the URL /raw will serve.
    const desc = describeMedia(meta);
    const isVid = desc.isVideoStream;
    const isGif = desc.isGif;
    const storedExt = desc.ext;

    const origin = new URL(request.url).origin;
    // For items whose filename says .gif but are stored as .mp4, we link to .mp4 directly
    // so there's no redirect chain for Discord's crawler
    const rawUrl = `${origin}/raw/${id}.${storedExt}`;
    // Thumbnail for use as og:image static preview (works for all types)
    const thumbUrl = `${origin}/thumb/${id}`;
    const viewUrl = `${origin}/view/${id}`;
    const siteName = 'Pichost';

    const contentType = getImageContentType(filename, meta);

    // Klipy-style Open Graph & Twitter Card for Discord embeds
    // For videos and MP4-backed GIFs: og:image = thumbnail, og:video = raw stream
    // For true GIF images: og:image = raw gif url (Discord hides the link automatically)
    const ogImageUrl = isVid ? thumbUrl : rawUrl;
    const ogImageType = isVid ? 'image/jpeg' : (isGif ? 'image/gif' : contentType);

    let ogMeta = `
<meta property="og:title" content="${escapeHtml(filename)}">
<meta property="og:description" content="View and share ${escapeHtml(filename)} on ${siteName}">
<meta property="og:url" content="${viewUrl}">
<meta property="og:site_name" content="${siteName}">
<meta property="og:image" content="${ogImageUrl}">
<meta property="og:image:secure_url" content="${ogImageUrl}">
<meta property="og:image:type" content="${ogImageType}">
<meta property="og:image:width" content="640">
<meta property="og:image:height" content="480">`;

    if (isVid || isGif) {
      ogMeta += `
<meta property="og:type" content="video.other">
<meta property="og:video" content="${rawUrl}">
<meta property="og:video:url" content="${rawUrl}">
<meta property="og:video:secure_url" content="${rawUrl}">
<meta property="og:video:type" content="${contentType}">
<meta property="og:video:width" content="640">
<meta property="og:video:height" content="480">
<meta name="twitter:card" content="player">
<meta name="twitter:title" content="${escapeHtml(filename)}">
<meta name="twitter:image" content="${ogImageUrl}">
<meta name="twitter:player" content="${viewUrl}">
<meta name="twitter:player:stream" content="${rawUrl}">
<meta name="twitter:player:stream:content_type" content="${contentType}">
<meta name="twitter:player:width" content="640">
<meta name="twitter:player:height" content="480">`;
    } else {
      ogMeta += `
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(filename)}">
<meta name="twitter:image" content="${ogImageUrl}">`;
    }

    const mediaTag = (isVid || isGif) ?
      `<video src="${rawUrl}" autoplay loop muted playsinline style="max-width:100%;max-height:85vh;border-radius:0.75rem;box-shadow:0 20px 60px rgba(0,0,0,0.5);"></video>` :
      `<img src="${rawUrl}" alt="${escapeHtml(filename)}">`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(filename)} — ${siteName}</title>
<meta name="description" content="Media shared via Pichost.">
${ogMeta}
<link rel="canonical" href="${viewUrl}">
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { background: #080B14; color: #f9fafb; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 2rem; }
img, video { max-width: 100%; max-height: 85vh; border-radius: 0.75rem; box-shadow: 0 20px 60px rgba(0,0,0,0.5); }
.info { margin-top: 1.5rem; text-align: center; }
h1 { font-size: 1.125rem; font-weight: 600; color: #e5e7eb; }
p { font-size: 0.875rem; color: #9ca3af; margin-top: 0.25rem; }
a { color: #60a5fa; text-decoration: none; }
a:hover { text-decoration: underline; }
</style>
</head>
<body>
${mediaTag}
<div class="info">
<h1>${escapeHtml(filename)}</h1>
<p>Hosted on <a href="https://pichost-3g3.pages.dev">Pichost</a></p>
</div>
</body>
</html>`;

    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=3600"
      }
    });
  } catch(e) {
    return new Response("Error loading image", { status: 500 });
  }
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function renameImage(request, env) {
  const user = await getSessionUser(request, env);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const body = await request.json().catch(() => null);
  if (!body || !body.id || !body.filename) {
    return new Response("Missing id or filename", { status: 400 });
  }

  const id = body.id;
  const newFilename = body.filename.trim();
  if (!newFilename) return new Response("Filename cannot be empty", { status: 400 });

  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });

  try {
    const meta = JSON.parse(data);
    if (meta.owner !== user) return new Response("Forbidden", { status: 403 });

    meta.filename = newFilename;
    await Promise.all([
      env.IMG_KV.put(`img:${id}`, JSON.stringify(meta)),
      updateIndex(env, user, a => a.map(x => x.id === id ? { ...x, filename: newFilename } : x))
    ]);

    return new Response(JSON.stringify({ ok: true, id, filename: newFilename }), {
      headers: { "Content-Type": "application/json" }
    });
  } catch(e) { return new Response("Rename failed", { status: 500 }); }
}

async function deleteImage(id, request, env, ctx) {
  const user = await getSessionUser(request, env);
  if (!user) return new Response("Unauthorized", { status: 401 });
  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });
  
  try {
    const meta = JSON.parse(data);
    if (meta.owner !== user) return new Response("Forbidden", { status: 403 });

    meta.id = id;
    const cacheKey = describeMedia(meta).cacheKey;

    // Asynchronously trigger Telegram message deletion and HF cache deletion
    const tgDel = fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, message_id: meta.message_id })
    }).catch(() => {});

    const hfDel = deleteFromHFBucket(cacheKey, env).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(Promise.all([tgDel, hfDel]));
    }

    // Fast parallel KV deletion and index update
    await Promise.all([
      env.IMG_KV.delete(`img:${id}`),
      updateIndex(env, user, a => a.filter(x => x.id !== id))
    ]);

    return new Response("Deleted", { status: 200 });
  } catch(e) { return new Response("Delete failed", { status: 500 }); }
}

// Edge-resized thumbnail for fast gallery grids.
// Checks Hugging Face S3 Bucket cache first for accelerated delivery.
async function thumbImage(id, request, env, ctx) {
  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });

  try {
    const meta = JSON.parse(data);
    meta.id = id;
    const desc = describeMedia(meta);
    const cacheKey = desc.cacheKey;
    const contentType = desc.contentType;
    const resHeaders = new Headers();
    resHeaders.set("Content-Type", contentType);
    resHeaders.set("Cache-Control", "public, max-age=31536000, immutable");
    resHeaders.set("CDN-Cache-Control", "public, max-age=31536000");
    resHeaders.set("Accept-Ranges", "bytes");

    // 1. Check Hugging Face S3 Bucket Cache first
    const hfCache = await fetchFromHFBucket(cacheKey, request, env);
    if (hfCache.ok && hfCache.res) {
      resHeaders.set("X-Pichost-Cache", "HIT-HUGGINGFACE-BUCKET");
      if (hfCache.res.headers.get("Content-Range")) resHeaders.set("Content-Range", hfCache.res.headers.get("Content-Range"));
      if (hfCache.res.headers.get("Content-Length")) resHeaders.set("Content-Length", hfCache.res.headers.get("Content-Length"));
      return new Response(hfCache.res.body, { status: hfCache.res.status, headers: resHeaders });
    }

    // 2. Fetch from Telegram
    const { img: rawImg, fileUrl } = await fetchTelegramImageStream(meta, request, env);

    if (!rawImg.ok && rawImg.status !== 206) {
      return new Response("Thumbnail failed", { status: rawImg.status });
    }

    resHeaders.set("X-Pichost-Cache", "MISS-TELEGRAM");
    if (rawImg.headers.get("Content-Range")) resHeaders.set("Content-Range", rawImg.headers.get("Content-Range"));
    if (rawImg.headers.get("Content-Length")) resHeaders.set("Content-Length", rawImg.headers.get("Content-Length"));

    const [clientStream, cacheStream] = rawImg.body.tee();
    const bgTask = new Response(cacheStream).arrayBuffer().then(buf => saveToHFBucket(cacheKey, buf, contentType, env)).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(bgTask);

    return new Response(clientStream, {
      status: rawImg.status,
      headers: resHeaders
    });
  } catch(e) { return new Response("Thumbnail failed", { status: 500 }); }
}

async function downloadImage(id, request, env, ctx) {
  const data = await env.IMG_KV.get(`img:${id}`);
  if (!data) return new Response("Not found", { status: 404 });
  try {
    const meta = JSON.parse(data);
    meta.id = id;
    const desc = describeMedia(meta);
    const cacheKey = desc.cacheKey;
    const contentType = desc.contentType;
    const filename = meta.filename || `Pichost_${id}.${desc.ext}`;

    const resHeaders = new Headers();
    resHeaders.set("Content-Type", contentType);
    resHeaders.set("Content-Disposition", `attachment; filename="${filename}"`);
    resHeaders.set("Cache-Control", "public, max-age=31536000, immutable");
    resHeaders.set("Accept-Ranges", "bytes");

    // 1. Check Hugging Face S3 Bucket Cache first
    const hfCache = await fetchFromHFBucket(cacheKey, request, env);
    if (hfCache.ok && hfCache.res) {
      resHeaders.set("X-Pichost-Cache", "HIT-HUGGINGFACE-BUCKET");
      if (hfCache.res.headers.get("Content-Range")) resHeaders.set("Content-Range", hfCache.res.headers.get("Content-Range"));
      if (hfCache.res.headers.get("Content-Length")) resHeaders.set("Content-Length", hfCache.res.headers.get("Content-Length"));
      return new Response(hfCache.res.body, { status: hfCache.res.status, headers: resHeaders });
    }

    // 2. Fallback to Telegram
    const { img } = await fetchTelegramImageStream(meta, request, env);

    if (!img.ok && img.status !== 206) {
      return new Response("Download failed", { status: img.status });
    }

    resHeaders.set("X-Pichost-Cache", "MISS-TELEGRAM");
    if (img.headers.get("Content-Range")) resHeaders.set("Content-Range", img.headers.get("Content-Range"));
    if (img.headers.get("Content-Length")) resHeaders.set("Content-Length", img.headers.get("Content-Length"));

    const [clientStream, cacheStream] = img.body.tee();
    const bgTask = new Response(cacheStream).arrayBuffer().then(buf => saveToHFBucket(cacheKey, buf, contentType, env)).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(bgTask);

    return new Response(clientStream, {
      status: img.status,
      headers: resHeaders
    });
  } catch(e) { return new Response("Download failed", { status: 500 }); }
}
