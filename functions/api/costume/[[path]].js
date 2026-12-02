// Kostüm-Voting API  (no-pen.de/costume)
//
// Bindings (Cloudflare Pages → Settings → Functions / Variables):
//   DB            D1-Datenbank   (Kandidaten, Stimmen, Phase)
//   PHOTOS        R2-Bucket      (1 Foto pro Kandidat)
//   SHERIFF_CODE  Secret         (Admin-Code, nie im Code)
//   PARTY_CODE    Variable       (Code im QR-Link ?ranch=…; Standard "yeehaw")
//
// Das Datenbankschema wird beim ersten Aufruf automatisch angelegt.

const MAX_VOTES = 3;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
const PHASES = ["suggest", "lastcall", "closed", "showdown", "final"];

let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS guests (device TEXT PRIMARY KEY, nick TEXT NOT NULL, nick_key TEXT NOT NULL, emoji TEXT, created INTEGER)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS candidates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, title TEXT, photo_key TEXT, photo_ver INTEGER NOT NULL DEFAULT 0, uploader TEXT, created INTEGER)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS votes (device TEXT NOT NULL, cand INTEGER NOT NULL, created INTEGER, PRIMARY KEY (device, cand))"
    ),
  ]);
  schemaReady = true;
}

// ---------- Helpers ----------

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const err = (status, code, message, extra = {}) => json({ error: code, message, ...extra }, status);

const nameKey = (s) =>
  String(s || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("de");

const clean = (s, max) => String(s || "").normalize("NFKC").trim().replace(/\s+/g, " ").slice(0, max);

function safeEqual(a, b) {
  a = String(a || "");
  b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getSettings(db) {
  const { results } = await db.prepare("SELECT k, v FROM settings").all();
  const s = Object.fromEntries(results.map((r) => [r.k, r.v]));
  const now = Date.now();
  let phase = PHASES.includes(s.phase) ? s.phase : "suggest";
  const lastcallUntil = s.lastcall_until ? Number(s.lastcall_until) : null;
  // Last Call endet automatisch, wenn der Countdown abgelaufen ist.
  if (phase === "lastcall" && lastcallUntil && now >= lastcallUntil) phase = "closed";
  return { phase, lastcallUntil: phase === "lastcall" ? lastcallUntil : null, now };
}

const canVote = (phase) => phase === "suggest" || phase === "lastcall";
const showResults = (phase) => phase === "showdown" || phase === "final";

async function setSetting(db, k, v) {
  await db
    .prepare("INSERT INTO settings (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, v == null ? null : String(v))
    .run();
}

async function readPhoto(request) {
  const ct = request.headers.get("content-type") || "";
  if (!ct.includes("multipart/form-data")) return { error: err(400, "bad_request", "Photo missing.") };
  const form = await request.formData();
  const file = form.get("photo");
  if (!file || typeof file === "string") return { form, error: err(400, "no_photo", "Please choose a photo.") };
  if (file.size > MAX_PHOTO_BYTES) return { form, error: err(413, "too_big", "Photo is too large (max. 3 MB).") };
  const type = file.type || "image/jpeg";
  if (!type.startsWith("image/")) return { form, error: err(415, "not_image", "That's not an image.") };
  return { form, file, type };
}

async function putPhoto(env, id, ver, file, type) {
  const key = `costume/cand-${id}-v${ver}`;
  await env.PHOTOS.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: type } });
  return key;
}

// ---------- Handler ----------

export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);
  const path = (params.path || []).join("/");
  const method = request.method;

  if (!env.DB || !env.PHOTOS) {
    return err(500, "not_configured", "Server not set up (DB/PHOTOS binding missing).");
  }

  const partyCode = env.PARTY_CODE || "yeehaw";
  const ranch = request.headers.get("x-ranch") || url.searchParams.get("ranch") || "";
  if (!safeEqual(ranch.trim().toLowerCase(), partyCode.trim().toLowerCase())) {
    return err(403, "wrong_ranch", "Wrong ranch, partner.");
  }

  const db = env.DB;
  await ensureSchema(db);

  const device = (request.headers.get("x-device") || "").slice(0, 64);
  const isSheriff = !!env.SHERIFF_CODE && safeEqual(request.headers.get("x-sheriff"), env.SHERIFF_CODE);
  const seg = path.split("/").filter(Boolean);

  try {
    // ----- Foto ausliefern: GET photo/:id -----
    if (seg[0] === "photo" && seg.length === 2 && method === "GET") {
      const row = await db.prepare("SELECT photo_key FROM candidates WHERE id = ?1").bind(Number(seg[1])).first();
      if (!row || !row.photo_key) return new Response("Not found", { status: 404 });
      const obj = await env.PHOTOS.get(row.photo_key);
      if (!obj) return new Response("Not found", { status: 404 });
      return new Response(obj.body, {
        headers: {
          "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
          // URL enthält ?v=<Version>, daher darf lange gecacht werden.
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    }

    // ----- Zustand: GET state -----
    if (path === "state" && method === "GET") {
      const s = await getSettings(db);
      const me = device
        ? await db.prepare("SELECT nick, emoji FROM guests WHERE device = ?1").bind(device).first()
        : null;
      const myKey = me ? nameKey(me.nick) : null;
      const [cands, myVotes, counts] = await Promise.all([
        db
          .prepare(
            `SELECT c.id, c.name, c.name_key, c.title, c.photo_ver, c.uploader, c.created,
                    g.nick AS by_nick, g.emoji AS by_emoji,
                    (SELECT COUNT(*) FROM votes v WHERE v.cand = c.id) AS votes
             FROM candidates c LEFT JOIN guests g ON g.device = c.uploader
             ORDER BY c.created ASC, c.id ASC`
          )
          .all(),
        device
          ? db.prepare("SELECT cand FROM votes WHERE device = ?1").bind(device).all()
          : Promise.resolve({ results: [] }),
        db
          .prepare(
            "SELECT (SELECT COUNT(*) FROM guests) AS guests, (SELECT COUNT(DISTINCT device) FROM votes) AS voters"
          )
          .first(),
      ]);

      const withResults = isSheriff || showResults(s.phase);
      const candidates = cands.results.map((c) => ({
        id: c.id,
        name: c.name,
        title: c.title || "",
        photo: c.photo_ver ? `photo/${c.id}?v=${c.photo_ver}` : null,
        by: c.by_nick ? { nick: c.by_nick, emoji: c.by_emoji || "" } : null,
        mine: !!device && c.uploader === device,
        isMe: !!myKey && c.name_key === myKey,
        ...(withResults ? { votes: c.votes } : {}),
      }));

      return json({
        phase: s.phase,
        now: s.now,
        lastcallUntil: s.lastcallUntil,
        maxVotes: MAX_VOTES,
        me: me ? { nick: me.nick, emoji: me.emoji || "" } : null,
        sheriff: isSheriff,
        candidates,
        myVotes: myVotes.results.map((r) => r.cand),
        guests: counts.guests,
        voters: counts.voters,
        results: withResults,
      });
    }

    // ----- Gast anmelden / Spitzname ändern: POST guest -----
    if (path === "guest" && method === "POST") {
      if (!device) return err(400, "no_device", "Device ID missing.");
      const body = await request.json().catch(() => ({}));
      const nick = clean(body.nick, 30);
      const emoji = clean(body.emoji, 8);
      if (!nick) return err(400, "no_nick", "Please enter your name.");
      await db
        .prepare(
          `INSERT INTO guests (device, nick, nick_key, emoji, created) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(device) DO UPDATE SET nick = excluded.nick, nick_key = excluded.nick_key, emoji = excluded.emoji`
        )
        .bind(device, nick, nameKey(nick), emoji, Date.now())
        .run();
      return json({ ok: true });
    }

    // ----- Kandidat vorschlagen: POST candidate (multipart: photo, name, title) -----
    if (path === "candidate" && method === "POST") {
      const s = await getSettings(db);
      if (s.phase !== "suggest" && !isSheriff) return err(409, "closed", "Nominations are closed.");
      const guest = device ? await db.prepare("SELECT 1 FROM guests WHERE device = ?1").bind(device).first() : null;
      if (!guest && !isSheriff) return err(401, "no_guest", "Please enter your name first.");

      const { form, file, type, error } = await readPhoto(request);
      if (error) return error;
      const name = clean(form.get("name"), 40);
      const title = clean(form.get("title"), 60);
      if (!name) return err(400, "no_name", "Name is missing.");
      const key = nameKey(name);

      const existing = await db.prepare("SELECT id, name FROM candidates WHERE name_key = ?1").bind(key).first();
      if (existing) return err(409, "exists", `${existing.name} is already in the running.`, { id: existing.id, name: existing.name });

      const ins = await db
        .prepare(
          "INSERT OR IGNORE INTO candidates (name, name_key, title, uploader, created, photo_ver) VALUES (?1, ?2, ?3, ?4, ?5, 0)"
        )
        .bind(name, key, title, device || null, Date.now())
        .run();
      if (!ins.meta.changes) {
        const ex = await db.prepare("SELECT id, name FROM candidates WHERE name_key = ?1").bind(key).first();
        return err(409, "exists", `${ex?.name || name} is already in the running.`, { id: ex?.id, name: ex?.name });
      }
      const id = ins.meta.last_row_id;
      try {
        const photoKey = await putPhoto(env, id, 1, file, type);
        await db.prepare("UPDATE candidates SET photo_key = ?1, photo_ver = 1 WHERE id = ?2").bind(photoKey, id).run();
      } catch (e) {
        await db.prepare("DELETE FROM candidates WHERE id = ?1").bind(id).run();
        throw e;
      }
      return json({ ok: true, id });
    }

    // ----- Foto ersetzen: PUT candidate/:id/photo -----
    if (seg[0] === "candidate" && seg.length === 3 && seg[2] === "photo" && method === "PUT") {
      const id = Number(seg[1]);
      const cand = await db.prepare("SELECT id, uploader, photo_key, photo_ver FROM candidates WHERE id = ?1").bind(id).first();
      if (!cand) return err(404, "not_found", "Nominee not found.");
      if (!isSheriff && (!device || cand.uploader !== device)) {
        return err(403, "not_yours", "Only the person who uploaded the photo can replace it.");
      }
      const s = await getSettings(db);
      if (!isSheriff && !canVote(s.phase)) return err(409, "closed", "Voting is already over.");
      const { file, type, error } = await readPhoto(request);
      if (error) return error;
      const ver = (cand.photo_ver || 0) + 1;
      const photoKey = await putPhoto(env, id, ver, file, type);
      await db.prepare("UPDATE candidates SET photo_key = ?1, photo_ver = ?2 WHERE id = ?3").bind(photoKey, ver, id).run();
      if (cand.photo_key && cand.photo_key !== photoKey) await env.PHOTOS.delete(cand.photo_key).catch(() => {});
      return json({ ok: true });
    }

    // ----- Kandidat löschen (Sheriff): DELETE candidate/:id -----
    if (seg[0] === "candidate" && seg.length === 2 && method === "DELETE") {
      if (!isSheriff) return err(403, "not_sheriff", "Only the sheriff can do that.");
      const id = Number(seg[1]);
      const cand = await db.prepare("SELECT photo_key FROM candidates WHERE id = ?1").bind(id).first();
      await db.batch([
        db.prepare("DELETE FROM votes WHERE cand = ?1").bind(id),
        db.prepare("DELETE FROM candidates WHERE id = ?1").bind(id),
      ]);
      if (cand?.photo_key) await env.PHOTOS.delete(cand.photo_key).catch(() => {});
      return json({ ok: true });
    }

    // ----- Abstimmen: POST / DELETE vote  {candidateId} -----
    if (path === "vote" && (method === "POST" || method === "DELETE")) {
      if (!device) return err(400, "no_device", "Device ID missing.");
      const s = await getSettings(db);
      if (!canVote(s.phase)) return err(409, "closed", "Voting is over.");
      const body = await request.json().catch(() => ({}));
      const cand = Number(body.candidateId);

      if (method === "DELETE") {
        await db.prepare("DELETE FROM votes WHERE device = ?1 AND cand = ?2").bind(device, cand).run();
        return json({ ok: true });
      }

      const guest = await db.prepare("SELECT nick_key FROM guests WHERE device = ?1").bind(device).first();
      if (!guest) return err(401, "no_guest", "Please enter your name first.");
      const target = await db.prepare("SELECT name_key FROM candidates WHERE id = ?1").bind(cand).first();
      if (!target) return err(404, "not_found", "Nominee not found.");
      if (target.name_key === guest.nick_key) return err(409, "self", "No voting for yourself, partner.");

      // Atomar: Stimme nur, wenn das Limit noch nicht erreicht ist.
      const res = await db
        .prepare(
          `INSERT OR IGNORE INTO votes (device, cand, created)
           SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM votes WHERE device = ?1) < ?4`
        )
        .bind(device, cand, Date.now(), MAX_VOTES)
        .run();
      if (!res.meta.changes) {
        const has = await db.prepare("SELECT 1 FROM votes WHERE device = ?1 AND cand = ?2").bind(device, cand).first();
        if (has) return json({ ok: true });
        return err(409, "limit", `You've already cast all ${MAX_VOTES} votes.`);
      }
      return json({ ok: true });
    }

    // ----- Sheriff -----
    if (seg[0] === "sheriff") {
      if (!env.SHERIFF_CODE) return err(500, "no_sheriff_code", "SHERIFF_CODE is not set in Cloudflare.");
      if (!isSheriff) return err(403, "not_sheriff", "Wrong sheriff code.");

      if (seg[1] === "login" && method === "POST") return json({ ok: true });

      if (seg[1] === "phase" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const phase = body.phase;
        if (!PHASES.includes(phase)) return err(400, "bad_phase", "Unknown phase.");
        let until = null;
        if (phase === "lastcall") {
          const min = Math.max(1, Math.min(120, Number(body.minutes) || 10));
          until = Date.now() + min * 60 * 1000;
        }
        await setSetting(db, "phase", phase);
        await setSetting(db, "lastcall_until", until);
        return json({ ok: true });
      }

      if (seg[1] === "reset" && method === "POST") {
        // Alle Fotos löschen
        let cursor;
        do {
          const list = await env.PHOTOS.list({ prefix: "costume/", cursor });
          const keys = list.objects.map((o) => o.key);
          if (keys.length) await env.PHOTOS.delete(keys);
          cursor = list.truncated ? list.cursor : undefined;
        } while (cursor);
        await db.batch([
          db.prepare("DELETE FROM votes"),
          db.prepare("DELETE FROM candidates"),
          db.prepare("DELETE FROM guests"),
          db.prepare("DELETE FROM settings"),
        ]);
        return json({ ok: true });
      }
    }

    return err(404, "not_found", "Unknown path.");
  } catch (e) {
    return err(500, "server_error", "Something went wrong. Please try again.", { detail: String(e?.message || e) });
  }
}
