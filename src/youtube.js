const ID = /^[A-Za-z0-9_-]{11}$/;

// 接受純 ID、watch?v=、youtu.be、shorts / embed / live 網址
export function extractVideoId(input) {
  const s = String(input || '').trim();
  if (ID.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let candidate = null;
  if (host === 'youtu.be') {
    candidate = u.pathname.slice(1).split('/')[0];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    candidate = u.searchParams.get('v');
    if (!candidate) {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (m) candidate = m[1];
    }
  }
  return candidate && ID.test(candidate) ? candidate : null;
}
