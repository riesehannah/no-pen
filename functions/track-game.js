export async function onRequestPost(context) {
  const current = await context.env.STATS.get("spiele-gestartet");
  const count = current ? parseInt(current) + 1 : 1;
  await context.env.STATS.put("spiele-gestartet", count.toString());

  return new Response(JSON.stringify({ ok: true }), {
    headers: { "Content-Type": "application/json" }
  });
}

export async function onRequestGet(context) {
  const count = await context.env.STATS.get("spiele-gestartet");
  return new Response(JSON.stringify({ spieleGestartet: count || 0 }), {
    headers: { "Content-Type": "application/json" }
  });
}
