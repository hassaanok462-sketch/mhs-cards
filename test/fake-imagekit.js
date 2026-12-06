// An in-memory stand-in for ImageKit's upload, private-file delivery and delete
// APIs. Delivery verifies the URL signature exactly as ImageKit does, so an
// unsigned or tampered URL is refused with 403.

export const imagekit = {
  files: new Map(), // filePath -> { fileId, bytes, contentType }
  failNextUpload: false,
  failNextDelete: false,
  uploads: 0,
  deletes: [],
};

const ENDPOINT = 'https://ik.imagekit.io/ebzcrhdmq/';

async function hmacSha1Hex(key, message) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Returns a Response for ImageKit URLs, or null to fall through to the real fetch. */
export async function handleImageKit(input, init, privateKey) {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!/^https:\/\/(upload\.imagekit\.io|api\.imagekit\.io|ik\.imagekit\.io)\//.test(href)) return null;
  const req = new Request(input, init);
  const url = new URL(req.url);
  const auth = `Basic ${btoa(`${privateKey}:`)}`;

  if (url.href === 'https://upload.imagekit.io/api/v1/files/upload' && req.method === 'POST') {
    if (req.headers.get('authorization') !== auth) return Response.json({ message: 'Your request contains invalid API keys' }, { status: 403 });
    if (imagekit.failNextUpload) {
      imagekit.failNextUpload = false;
      return Response.json({ message: 'Simulated failure' }, { status: 500 });
    }
    const form = await req.formData();
    if (form.get('isPrivateFile') !== 'true') return Response.json({ message: 'test: uploads must be private' }, { status: 400 });
    const file = form.get('file');
    const filePath = `${form.get('folder')}/${form.get('fileName')}`;
    const fileId = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    imagekit.files.set(filePath, { fileId, bytes: new Uint8Array(await file.arrayBuffer()), contentType: file.type });
    imagekit.uploads += 1;
    return Response.json({ fileId, filePath, name: form.get('fileName') });
  }

  if (url.origin === 'https://api.imagekit.io' && req.method === 'DELETE') {
    if (req.headers.get('authorization') !== auth) return new Response(null, { status: 403 });
    if (imagekit.failNextDelete) {
      imagekit.failNextDelete = false;
      return Response.json({ message: 'Simulated failure' }, { status: 500 });
    }
    const id = decodeURIComponent(url.pathname.split('/').pop());
    imagekit.deletes.push(id);
    for (const [path, f] of imagekit.files) if (f.fileId === id) imagekit.files.delete(path);
    return new Response(null, { status: 204 });
  }

  if (url.href.startsWith(ENDPOINT)) {
    const path = decodeURIComponent(url.pathname.slice(1).split('/').slice(1).join('/')); // drop the endpoint id
    const expire = url.searchParams.get('ik-t');
    const sig = url.searchParams.get('ik-s');
    const expected = expire && (await hmacSha1Hex(privateKey, `${path}${expire}`));
    if (!sig || sig !== expected || Number(expire) * 1000 < Date.now()) return new Response('Forbidden', { status: 403 });
    const filePath = `/${path.replace(/^tr:orig-true\//, '')}`;
    const f = imagekit.files.get(filePath);
    if (!f) return new Response('Not found', { status: 404 });
    return new Response(f.bytes, { headers: { 'content-type': f.contentType, 'content-length': String(f.bytes.byteLength) } });
  }
  return null;
}
