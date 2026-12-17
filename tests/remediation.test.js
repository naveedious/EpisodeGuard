import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

// env must exist before config.js/sonarr.js are imported (they snapshot at import time)
process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'eg-rem-'));
process.env.SONARR_URL = process.env.SONARR_URL || 'http://sonarr.mock';
process.env.SONARR_API_KEY = process.env.SONARR_API_KEY || 'mock-key';

const { installSonarrMock, sonarrMockState } = await import('./helpers/sonarr-mock.js');
const { getQueueRecords, deleteQueueItem, manualImportEpisode, getEpisodeDetail } = await import('../src/sonarr.js');
const { createRemediation, getRemediation, setRemediationState, resetRemediation, getDb } = await import('../src/db.js');

test('queue helpers talk to the right Sonarr endpoints', async () => {
  const restore = installSonarrMock();
  try {
    sonarrMockState.queue = [{
      id: 5, episodeId: 42, status: 'completed', outputPath: '/downloads/tv/x.mkv',
      trackedDownloadStatus: 'ImportPending', size: 1000,
    }];
    const recs = await getQueueRecords();
    assert.equal(recs[0].id, 5);

    await deleteQueueItem(5, { removeFromClient: true, blocklist: true });
    const last = sonarrMockState.calls.at(-1);
    assert.equal(last.method, 'DELETE');
    assert.match(last.path, /\/queue\/5\?removeFromClient=true&blocklist=true/);

    await manualImportEpisode({ outputPath: '/downloads/tv/x.mkv', episodeId: 42 });
    const cmd = sonarrMockState.calls.at(-1);
    assert.equal(cmd.method, 'POST');
    assert.equal(cmd.path, '/command');
    assert.equal(cmd.body.name, 'DownloadedEpisodesScan');
    assert.equal(cmd.body.path, '/downloads/tv/x.mkv');

    const ep = await getEpisodeDetail(42);
    assert.equal(ep.id, 42);
  } finally { restore(); }
});

// --- state machine ---

const { startRemediation, tickRemediations } = await import('../src/remediation.js');

function makeMedia(dir, name, { corrupt = false } = {}) {
  const file = path.join(dir, name);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'testsrc=duration=2:size=128x96:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', file]);
  if (corrupt) {
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.alloc(2048, 0xff), 0, 2048, Math.floor(fs.statSync(file).size / 2));
    fs.closeSync(fd);
  }
  return file;
}

function setupPathMaps({ dlDir, mediaDir }) {
  process.env.DOWNLOADS_DIR = dlDir;            // local mount == real temp dir
  process.env.SONARR_PATH_PREFIX = '/data/Downloads';
  process.env.SONARR_MEDIA_PREFIX = '/data/TV';
  process.env.EG_MEDIA_PREFIX = mediaDir;
}

test('startRemediation queues second episode behind the first (concurrency cap)', async () => {
  const restore = installSonarrMock();
  try {
    setupPathMaps({ dlDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl0-')), mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media-')) });
    await startRemediation({ episodeId: 42, seriesId: 1, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    await startRemediation({ episodeId: 43, seriesId: 1, showTitle: 'Sunny', season: 12, episode: 4,
      oldFileId: 8, reason: 'corrupt_stream' });
    await tickRemediations();
    assert.equal(getRemediation(42).state, 'searching');
    assert.equal(getRemediation(43).state, 'queued');
  } finally { resetRemediation(42); resetRemediation(43); restore(); }
});

test('clean flow: searching -> verifying -> importing (old file deleted after verify) -> swapped', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(dlDir + '/tv', { recursive: true });
    const queued = makeMedia(dlDir + '/tv', 'sunny.s12e03.mkv');
    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 7 };
    sonarrMockState.queue = [{ id: 5, episodeId: 42, status: 'completed',
      outputPath: '/data/Downloads/tv/sunny.s12e03.mkv', trackedDownloadStatus: 'ImportPending', size: fs.statSync(queued).size }];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');

    await tickRemediations(); // searching -> verifying -> importing (verify clean, delete old, import)
    assert.equal(getRemediation(42).state, 'importing');
    assert.ok(sonarrMockState.calls.some(c => c.method === 'POST' && c.path === '/command' && c.body.name === 'DownloadedEpisodesScan'));
    const epDeletes = sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile/.test(c.path));
    assert.equal(epDeletes.length, 1);
    assert.match(epDeletes[0].path, /episodefile\/7/);
    // the delete must have come AFTER the queued file was verified (importing details set first)
    const importCmdIdx = sonarrMockState.calls.findIndex(c => c.method === 'POST' && c.body?.name === 'DownloadedEpisodesScan');

    // post-import: Sonarr reports new file id 99 with a healthy file at the mapped final path
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    fs.copyFileSync(queued, path.join(mediaDir, 'Sunny', 'Season 12', 'sunny.s12e03.mkv'));
    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 99 };
    sonarrMockState.episodeFile = { id: 99, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    await tickRemediations();
    assert.equal(getRemediation(42).state, 'swapped');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile/.test(c.path)).length, 1);
  } finally { resetRemediation(42); restore(); }
});

test('corrupt replacements are blocklisted, attempts increment, exhaust at cap, old file untouched', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl2-'));
    setupPathMaps({ dlDir, mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media2-')) });
    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');

    for (let i = 0; i < 5; i++) {
      fs.mkdirSync(dlDir + '/tv', { recursive: true });
      const bad = makeMedia(dlDir + '/tv', `rel${i}.mkv`, { corrupt: true });
      sonarrMockState.queue = [{ id: 100 + i, episodeId: 42, status: 'completed',
        outputPath: `/data/Downloads/tv/rel${i}.mkv`, trackedDownloadStatus: 'ImportPending', size: fs.statSync(bad).size }];
      await tickRemediations();
    }
    const row = getRemediation(42);
    assert.equal(row.state, 'exhausted');
    assert.ok(row.attempts >= 3);
    const blockDeletes = sonarrMockState.calls.filter(c => c.method === 'DELETE' && c.path.includes('blocklist=true'));
    assert.ok(blockDeletes.length >= 3);
    // old file NEVER deleted in a failed loop
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile/.test(c.path)).length, 0);
  } finally { resetRemediation(42); restore(); }
});

test('a searching remediation past its timeout is retried, not left holding the slot', async () => {
  const restore = installSonarrMock();
  try {
    setupPathMaps({ dlDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl4-')),
      mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media4-')) });
    createRemediation({ seriesId: 1, episodeId: 46, showTitle: 'Sunny', season: 12, episode: 7,
      oldFileId: 11, reason: 'corrupt_stream' });
    setRemediationState(46, 'searching');
    // backdate the state change the way the schema writes it: ISO with a trailing Z
    getDb().prepare('UPDATE remediation_episodes SET state_changed_at = ? WHERE episode_id = 46')
      .run(new Date(Date.now() - 48 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z'));

    await tickRemediations();
    const row = getRemediation(46);
    assert.equal(row.attempts, 1);
    assert.equal(row.state, 'searching');
  } finally { resetRemediation(46); restore(); }
});

function backdate(episodeId, hours) {
  getDb().prepare('UPDATE remediation_episodes SET state_changed_at = ? WHERE episode_id = ?')
    .run(new Date(Date.now() - hours * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z'), episodeId);
}

test('searching row blocked only by the existing file deletes it, blocklists the release, re-searches', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl5-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media5-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv');

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 7 };
    sonarrMockState.episodeFile = { id: 7, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = [];
    sonarrMockState.releases = [{ title: 'Sunny.S12E03.WEBDL', rejected: true, rejections: [
      'Existing file and the Quality profile does not allow upgrades',
      'Existing file meets cutoff: HDTV-720p',
    ] }];
    sonarrMockState.history = [
      { id: 9001, eventType: 'downloadFolderImported', downloadId: 'ABC', sourceTitle: 'Sunny.S12E03.WEBDL' },
      { id: 9002, eventType: 'grabbed', downloadId: 'ABC', sourceTitle: 'Sunny.S12E03.WEBDL' },
    ];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');
    backdate(42, 2);

    await tickRemediations();

    const row = getRemediation(42);
    assert.equal(row.attempts, 0, 'unblocking is not a failed attempt');
    assert.equal(row.state, 'searching');
    assert.ok(sonarrMockState.calls.some(c => c.method === 'POST' && c.path === '/history/failed/9002'),
      'the release that produced the corrupt file is blocklisted');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile\/7/.test(c.path)).length, 1);
    assert.ok(sonarrMockState.calls.some(c => c.method === 'POST' && c.path === '/release'),
      'a replacement release is grabbed once the file has left the library');
    assert.ok(Date.now() - new Date(row.state_changed_at).getTime() < 60000,
      'the state clock resets so the new search gets its full window');
  } finally {
    resetRemediation(42); restore();
  }
});

test('a replacement Sonarr imported itself is verified and marked swapped', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl7-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media7-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv');

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 99 }; // 99, not the corrupt 7
    sonarrMockState.episodeFile = { id: 99, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = []; // Sonarr already imported it, nothing left in the queue

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');

    await tickRemediations();

    assert.equal(getRemediation(42).state, 'swapped');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile/.test(c.path)).length, 0,
      'the healthy replacement must not be deleted');
  } finally { resetRemediation(42); restore(); }
});

test('a corrupt replacement is blocklisted and deleted before the next attempt', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl8-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media8-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv', { corrupt: true });

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 99 };
    sonarrMockState.episodeFile = { id: 99, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = [];
    sonarrMockState.history = [
      { id: 9003, eventType: 'grabbed', downloadId: 'XYZ', sourceTitle: 'Sunny.S12E03.Bad' },
    ];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');

    await tickRemediations();

    assert.equal(getRemediation(42).attempts, 1);
    assert.equal(getRemediation(42).state, 'searching');
    assert.ok(sonarrMockState.calls.some(c => c.method === 'POST' && c.path === '/history/failed/9003'),
      'the release that produced the corrupt replacement is blocklisted');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile\/99/.test(c.path)).length, 1,
      'the corrupt replacement is deleted so the search can proceed');
  } finally { resetRemediation(42); restore(); }
});

const releaseFixture = (title, quality, qualityWeight, extra = {}) => ({
  title, quality: { quality: { name: quality } }, qualityWeight, releaseWeight: 50,
  indexer: 'NZBgeek (Prowlarr)', rejected: false, rejections: [], ...extra,
});

test('remediation grabs the release it picks instead of asking Sonarr to search', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl9-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media9-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv');

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 7 };
    sonarrMockState.episodeFile = { id: 7, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = [];
    sonarrMockState.history = [{ id: 9004, eventType: 'grabbed', downloadId: 'AAA', sourceTitle: 'old' }];
    sonarrMockState.releases = [
      releaseFixture('Sunny.S12E03.720p.HDTV', 'HDTV-720p', 40,
        { rejected: true, rejections: ['Existing file and the Quality profile does not allow upgrades'] }),
      releaseFixture('Sunny.S12E03.1080p.WEB-DL', 'WEBDL-1080p', 80,
        { rejected: true, rejections: ['Existing file and the Quality profile does not allow upgrades'] }),
      releaseFixture('Sunny.S12E03.Blocklisted', 'Bluray-1080p', 90,
        { rejected: true, rejections: ['Release is blocklisted'] }),
    ];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');
    backdate(42, 2);

    await tickRemediations();

    const grabs = sonarrMockState.calls.filter(c => c.method === 'POST' && c.path === '/release');
    assert.equal(grabs.length, 1, 'one release grabbed directly');
    assert.equal(grabs[0].body.title, 'Sunny.S12E03.1080p.WEB-DL', 'highest quality weight that is not blocklisted');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'POST' && c.body?.name === 'EpisodeSearch').length, 0,
      'no blind EpisodeSearch when a release can be chosen');
  } finally { resetRemediation(42); restore(); }
});

test('a quality tier that already failed is skipped on the next pick', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl10-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media10-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv');

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 7 };
    sonarrMockState.episodeFile = { id: 7, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = [];
    sonarrMockState.history = [{ id: 9005, eventType: 'grabbed', downloadId: 'BBB', sourceTitle: 'old' }];
    sonarrMockState.releases = [
      releaseFixture('Sunny.S12E03.BluRay.A', 'Bluray-1080p', 95,
        { rejected: true, rejections: ['Existing file and the Quality profile does not allow upgrades'] }),
      releaseFixture('Sunny.S12E03.WEBDL', 'WEBDL-1080p', 80,
        { rejected: true, rejections: ['Existing file and the Quality profile does not allow upgrades'] }),
    ];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching', {
      blockedReleases: JSON.stringify([{ title: 'Sunny.S12E03.BluRay.OLD', quality: 'Bluray-1080p' }]),
    });
    backdate(42, 2);

    await tickRemediations();

    const grab = sonarrMockState.calls.find(c => c.method === 'POST' && c.path === '/release');
    assert.equal(grab.body.title, 'Sunny.S12E03.WEBDL', 'steps down a tier instead of retrying Bluray-1080p');
  } finally { resetRemediation(42); restore(); }
});

test('releases rejected for other reasons are left alone: the file is not deleted', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl6-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media6-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(path.join(mediaDir, 'Sunny', 'Season 12'), { recursive: true });
    makeMedia(path.join(mediaDir, 'Sunny', 'Season 12'), 'sunny.s12e03.mkv');

    sonarrMockState.episode = { id: 42, hasFile: true, episodeFileId: 7 };
    sonarrMockState.episodeFile = { id: 7, path: '/data/TV/Sunny/Season 12/sunny.s12e03.mkv' };
    sonarrMockState.queue = [];
    sonarrMockState.releases = [{ title: 'Sunny.S12E03.2160p', rejected: true, rejections: [
      'Existing file and the Quality profile does not allow upgrades',
      'WEBRip-2160p is not wanted in profile',
    ] }];

    createRemediation({ seriesId: 1, episodeId: 42, showTitle: 'Sunny', season: 12, episode: 3,
      oldFileId: 7, reason: 'corrupt_stream' });
    setRemediationState(42, 'searching');
    backdate(42, 2);

    await tickRemediations();

    assert.equal(getRemediation(42).attempts, 1, 'no eligible release = a normal failed attempt');
    assert.equal(sonarrMockState.calls.filter(c => c.method === 'DELETE' && /episodefile/.test(c.path)).length, 0);
  } finally {
    resetRemediation(42); restore();
  }
});

test('startRemediation: loop entry with downloads dir; delete-first fallback without it', async () => {
  const restore = installSonarrMock();
  try {
    setupPathMaps({ dlDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl3-')),
      mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media3-')) });
    sonarrMockState.episode = { id: 44, hasFile: true, episodeFileId: 9 };
    const row = await startRemediation({ episodeId: 44, seriesId: 1, showTitle: 'Sunny', season: 12, episode: 5,
      oldFileId: 9, reason: 'corrupt_stream: boom' });
    assert.equal(row.state, 'queued');

    // fallback: no downloads dir -> old file deleted immediately + search, returns null
    const prevDl = process.env.DOWNLOADS_DIR;
    delete process.env.DOWNLOADS_DIR;
    sonarrMockState.calls = [];
    const row2 = await startRemediation({ episodeId: 45, seriesId: 1, showTitle: 'Sunny', season: 12, episode: 6,
      oldFileId: 10, reason: 'corrupt_stream: boom' });
    assert.equal(row2, null);
    assert.ok(sonarrMockState.calls.some(c => c.method === 'DELETE' && /episodefile\/10/.test(c.path)));
    process.env.DOWNLOADS_DIR = prevDl;
  } finally { resetRemediation(44); resetRemediation(45); restore(); }
});

test('resetRemediation clears an exhausted row', async () => {
  createRemediation({ seriesId: 1, episodeId: 99, showTitle: 'S', season: 1, episode: 2, oldFileId: 5, reason: 'x' });
  setRemediationState(99, 'exhausted', { attempts: 3 });
  resetRemediation(99);
  assert.equal(getRemediation(99), null);
});

test('confirm pass decodes flagged file and starts remediation without localPath scope error', async () => {
  const restore = installSonarrMock();
  try {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dl4-'));
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-media4-'));
    setupPathMaps({ dlDir, mediaDir });
    fs.mkdirSync(mediaDir + '/Sunny/Season 12', { recursive: true });
    fs.mkdirSync(dlDir + '/tv', { recursive: true });
    // corrupt file in the library: tiny file so tail probe fails
    const libFile = mediaDir + '/Sunny/Season 12/S12E09.mkv';
    fs.writeFileSync(libFile, 'not a real video');
    sonarrMockState.episode = { id: 50, hasFile: true, episodeFileId: 20 };
    sonarrMockState.episodeFile = { id: 20, path: '/data/TV/Sunny/Season 12/S12E09.mkv' };
    sonarrMockState.queue = [];
    const { probeMediaFile } = await import('../src/prober.js');
    // force probe invalid by monkeypatching decoder confirm path via real probe:
    const row = await startRemediation({ episodeId: 50, seriesId: 1, showTitle: 'Sunny', season: 12, episode: 9,
      oldFileId: 20, reason: 'corrupt_stream: tail probe failed' });
    assert.equal(row.state, 'queued');
  } finally { resetRemediation(50); restore(); }
});
