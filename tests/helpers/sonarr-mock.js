export const sonarrMockState = { queue: [], episode: null, episodeFile: null, releases: [], history: [], calls: [] };

export function installSonarrMock() {
  sonarrMockState.calls = [];
  sonarrMockState.releases = [];
  sonarrMockState.history = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url.toString());
    const path = u.pathname.replace(/^.*\/api\/v3/, '');
    const fullPath = path + u.search;
    sonarrMockState.calls.push({ method: opts.method || 'GET', path: fullPath, body: opts.body ? JSON.parse(opts.body) : null, query: u.search });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (opts.method === 'GET' && path === '/queue') return json({ page: 1, records: sonarrMockState.queue });
    if (opts.method === 'DELETE' && path.startsWith('/queue/')) return json({});
    if (opts.method === 'DELETE' && path.startsWith('/episodefile/')) return json({});
    if (opts.method === 'POST' && path === '/command') return json({ id: 1, status: 'queued' });
    if (opts.method === 'GET' && /^\/episode\/\d+$/.test(path)) {
      const id = Number(path.split('/')[2]);
      return json(sonarrMockState.episode || { id, hasFile: false, episodeFileId: null });
    }
    if (opts.method === 'GET' && path === '/release') return json(sonarrMockState.releases);
    if (opts.method === 'GET' && path === '/history') return json({ page: 1, records: sonarrMockState.history });
    if (opts.method === 'POST' && path === '/release') return json({});
    if (opts.method === 'POST' && path.startsWith('/history/failed/')) return json({});
    if (opts.method === 'GET' && path.startsWith('/episodefile/')) {
      return sonarrMockState.episodeFile ? json(sonarrMockState.episodeFile) : json({}, 404);
    }
    return json({}, 404);
  };
  return () => { globalThis.fetch = realFetch; };
}
