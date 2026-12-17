import { fullDecode, waitForStableFile } from './decoder.js';
import {
  createRemediation, getRemediation, setRemediationState,
  getActiveRemediations, getNextQueuedRemediation,
  getSetting, logEvent,
} from './db.js';
import {
  getQueueRecords, deleteQueueItem, manualImportEpisode,
  getEpisodeDetail, deleteEpisodeFile, searchEpisode, getEpisodeFile,
  getEpisodeReleases, getEpisodeHistory, markHistoryFailed, grabRelease,
} from './sonarr.js';
import { resolveLocalPath } from './prober.js';
import { sendAppriseNotification } from './notifications.js';

const maxAttempts = () => parseInt(process.env.REMEDIATION_MAX_ATTEMPTS || '3', 10);
const queueTimeoutMs = () => parseInt(process.env.REMEDIATION_QUEUE_TIMEOUT_HOURS || '6', 10) * 3600000;
const searchingTimeoutMs = () => parseInt(process.env.REMEDIATION_SEARCHING_TIMEOUT_HOURS || '24', 10) * 3600000;
// state_changed_at is stored as ISO with a trailing Z; adding another one
// yields Invalid Date, which makes every timeout comparison false.
const tsMillis = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z').getTime();
const downloadsDir = () => process.env.DOWNLOADS_DIR || '';

function pathPrefixes() {
  return {
    dl: { sonarr: process.env.SONARR_PATH_PREFIX || '', local: downloadsDir() },
    media: {
      sonarr: process.env.SONARR_MEDIA_PREFIX || getSetting('sonarr_path_prefix') || '/data/TV',
      local: process.env.EG_MEDIA_PREFIX || getSetting('local_path_prefix') || '/tv',
    },
  };
}

export function resolveDownloadPath(sonarrPath) {
  const p = pathPrefixes().dl;
  if (!p.sonarr || !p.local) return sonarrPath;
  return resolveLocalPath(sonarrPath, p.sonarr, p.local);
}

function resolveMediaPath(sonarrPath) {
  const p = pathPrefixes().media;
  return resolveLocalPath(sonarrPath, p.sonarr, p.local);
}

function logAction(rem, type, details) {
  logEvent({ event_type: type, show_title: rem.show_title, season: rem.season, episode: rem.episode,
    details: typeof details === 'string' ? { message: details } : details });
}

async function notify(rem, message) {
  try {
    await sendAppriseNotification('remediation', {
      showTitle: rem.show_title, season: rem.season, episode: rem.episode, details: message,
    });
  } catch { /* apprise failures never block the loop */ }
}

export async function startRemediation({ episodeId, seriesId, showTitle, season, episode, oldFileId, reason }) {
  const existing = getRemediation(episodeId);
  if (existing && existing.state !== 'exhausted' && existing.state !== 'swapped') return existing;

  if (!downloadsDir()) {
    // Documented fallback: delete-first, as today, with explicit notice.
    try {
      await deleteEpisodeFile(oldFileId);
      await searchEpisode(episodeId);
    } catch (err) {
      console.error('[remediation] fallback delete-first failed:', err.message);
    }
    logAction({ show_title: showTitle, season, episode }, 'remediation_fallback',
      `Corrupt episode detected (${reason}); downloads dir not mounted - delete-first fallback used. New file NOT verified before swap.`);
    await notify({ show_title: showTitle, season, episode }, `Fallback remediation (unverified swap) for S${season}E${episode}`);
    return null;
  }

  const row = createRemediation({ seriesId, episodeId, showTitle, season, episode, oldFileId, reason });
  logAction(row, 'remediation_started', `Verified corrupt (${reason}). Keeping current file, searching for a replacement.`);
  return row;
}

async function findQueueRecord(rem) {
  const records = await getQueueRecords();
  return records.find(r => r.episodeId === rem.episode_id && r.status === 'completed') || null;
}

async function attemptFailed(rem, details) {
  const attempts = rem.attempts + 1;
  const exhausted = attempts >= maxAttempts();
  logAction(rem, 'remediation_attempt', `Attempt ${attempts}/${maxAttempts()} failed: ${details}`);
  if (exhausted) {
    setRemediationState(rem.episode_id, 'exhausted', { attempts, details });
    logAction(rem, 'remediation_exhausted', `Gave up after ${attempts} different releases: ${details}`);
    await notify(rem, `Remediation exhausted for S${rem.season}E${rem.episode} after ${attempts} attempts: ${details}`);
  } else {
    setRemediationState(rem.episode_id, 'searching', { attempts });
    await grabChosenRelease(rem);
  }
}

const EXISTING_FILE_REJECTION = /^Existing file/i;

function triedReleases(rem) {
  try {
    const parsed = JSON.parse(rem.blocked_releases || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

const qualityName = (r) => r.quality?.quality?.name || 'Unknown';

/**
 * Choose the release ourselves instead of letting Sonarr's EpisodeSearch pick, so a bad
 * top-ranked release cannot be handed back over and over. Sonarr's own ranking is
 * reproduced (quality weight, then release weight) and any quality tier that has already
 * failed for this episode is skipped. Falls back to a plain search when nothing is left.
 */
async function grabChosenRelease(rem) {
  const tried = triedReleases(rem);
  const triedTitles = new Set(tried.map(t => t.title));
  const triedQualities = new Set(tried.map(t => t.quality));
  const releases = await getEpisodeReleases(rem.episode_id);
  const acceptable = releases
    .filter(r => !r.rejected || (r.rejections || []).every(x => EXISTING_FILE_REJECTION.test(x)))
    .filter(r => !triedTitles.has(r.title))
    .sort((a, b) => (b.qualityWeight || 0) - (a.qualityWeight || 0)
      || (a.releaseWeight || 0) - (b.releaseWeight || 0));

  const chosen = acceptable.find(r => !triedQualities.has(qualityName(r))) || acceptable[0];
  if (!chosen) {
    await searchEpisode(rem.episode_id);
    return false;
  }
  await grabRelease(chosen);
  setRemediationState(rem.episode_id, 'searching', {
    blockedReleases: JSON.stringify([...tried, { title: chosen.title, quality: qualityName(chosen) }]),
    details: `grabbed ${chosen.title}`,
  });
  logAction(rem, 'remediation_grabbed', `Grabbed ${chosen.title} (${qualityName(chosen)}) from ${chosen.indexer}.`);
  return true;
}

/** Blocklist the release that produced the file currently on the episode. */
async function blocklistSourceRelease(rem) {
  const history = await getEpisodeHistory(rem.episode_id).catch(() => []);
  const grabbed = history.find(h => h.eventType === 'grabbed' && h.downloadId)
    || history.find(h => h.eventType === 'downloadFolderImported' && h.downloadId);
  if (!grabbed) return;
  await markHistoryFailed(grabbed.id).catch(err =>
    console.warn('[remediation] blocklist via history/failed failed:', err.message));
}

/**
 * Sonarr refuses every release while the episode still has a file and the quality
 * profile disallows upgrades, so the search can never succeed until the corrupt file
 * leaves the library. A file that fails a full decode is worthless, so it is deleted
 * outright. Returns true when it unblocked the search.
 */
async function unblockExistingFile(rem) {
  const releases = await getEpisodeReleases(rem.episode_id);
  const blockedOnlyByFile = releases.some(r =>
    r.rejected && (r.rejections || []).every(x => EXISTING_FILE_REJECTION.test(x)));
  if (!blockedOnlyByFile) return false;

  const ep = await getEpisodeDetail(rem.episode_id).catch(() => null);
  if (!ep || !ep.episodeFileId || ep.episodeFileId !== rem.old_file_id) return false; // library file already changed

  await blocklistSourceRelease(rem);
  await deleteEpisodeFile(rem.old_file_id);
  logAction(rem, 'remediation_unblocked',
    'Sonarr rejected every release because the corrupt file was still in the library. Deleted it and re-searching.');
  // Reset the state clock: the new search deserves a full timeout window.
  setRemediationState(rem.episode_id, 'searching', { details: 'corrupt file deleted' });
  await grabChosenRelease(rem);
  return true;
}

async function tickSearching(rem) {
  const record = await findQueueRecord(rem);
  if (record) {
    setRemediationState(rem.episode_id, 'verifying', { details: `queueId=${record.id}` });
    return;
  }

  // Sonarr imports a grabbed replacement itself as soon as the download finishes, so the
  // queue item can be gone before this tick ever sees it. Verify whatever is on disk now.
  const ep = await getEpisodeDetail(rem.episode_id).catch(() => null);
  if (ep && ep.episodeFileId && ep.episodeFileId !== rem.old_file_id) {
    const file = await getEpisodeFile(ep.episodeFileId).catch(() => null);
    if (!file?.path) return; // file record not readable yet, try again next tick
    const decoded = await fullDecode(resolveMediaPath(file.path), { timeoutMs: 900000 });
    if (decoded.pass) {
      setRemediationState(rem.episode_id, 'swapped', { details: `replacement verified on disk (file ${ep.episodeFileId})` });
      logAction(rem, 'remediation_swapped', 'Sonarr imported the replacement itself; verified clean on disk.');
      await notify(rem, `S${rem.season}E${rem.episode}: corrupt file replaced with a verified clean copy.`);
      return;
    }
    if (decoded.timeout) return; // inconclusive - retry next tick
    // The replacement is corrupt too: blocklist it and drop it, or the next search grabs it again.
    await blocklistSourceRelease(rem);
    await deleteEpisodeFile(ep.episodeFileId).catch(err =>
      console.warn('[remediation] could not delete the corrupt replacement:', err.message));
    await attemptFailed(rem, `replacement decode failed: ${decoded.error}`);
    return;
  }
  const inState = Date.now() - tsMillis(rem.state_changed_at);
  const recs = await getQueueRecords();
  const anyForEpisode = recs.some(r => r.episodeId === rem.episode_id);
  if (inState > searchingTimeoutMs() || (!anyForEpisode && inState > 3600000)) {
    const unblocked = await unblockExistingFile(rem).catch(err => {
      console.error('[remediation] unblock failed:', err.message);
      return false;
    });
    if (unblocked) return;
    await attemptFailed(rem, 'no completed download arrived in time');
  }
}

async function tickVerifying(rem) {
  const record = await findQueueRecord(rem);
  if (!record) {
    setRemediationState(rem.episode_id, 'searching', { details: 'queue item vanished, re-searching' });
    return;
  }
  const local = resolveDownloadPath(record.outputPath);
  try {
    await waitForStableFile(local, { intervalMs: 5000, checks: 2, maxWaitMs: 120000 });
  } catch {
    const inState = Date.now() - tsMillis(rem.state_changed_at);
    if (inState > queueTimeoutMs()) {
      try { await deleteQueueItem(record.id, { removeFromClient: true, blocklist: true }); } catch {}
      await attemptFailed(rem, 'queued file never stabilised (queue timeout)');
    }
    return; // still extracting — keep waiting until timeout
  }

  const decoded = await fullDecode(local, { timeoutMs: 900000 });
  if (decoded.pass) {
    setRemediationState(rem.episode_id, 'importing', { details: `verified ${record.outputPath}` });
    return;
  }
  if (decoded.timeout) {
    console.error('[remediation] replacement decode timed out - inconclusive, retrying next tick:', rem.episode_id);
    return; // stay verifying; attempts untouched; verifying time bound still protects
  }
  try { await deleteQueueItem(record.id, { removeFromClient: true, blocklist: true }); } catch {}
  await attemptFailed(rem, `replacement decode failed: ${decoded.error}`);
}

async function tickImporting(rem) {
  // First tick in importing: delete old file, then force import.
  // Delete-then-import is required because Sonarr's auto-import refuses a
  // same-quality replacement while the episode has a file. Acceptable gap:
  // the replacement already passed full decode and is safe on disk.
  if (rem.details && rem.details.startsWith('verified ')) {
    if (rem.old_file_id) {
      try {
        await deleteEpisodeFile(rem.old_file_id);
      } catch (err) {
        console.error('[remediation] old file delete failed, retrying next tick:', err.message);
        return;
      }
    }
    const q = await findQueueRecord(rem);
    if (!q) {
      setRemediationState(rem.episode_id, 'searching', { details: 'verified item vanished pre-import, re-searching' });
      return;
    }
    try {
      await manualImportEpisode({ outputPath: q.outputPath, episodeId: rem.episode_id });
      setRemediationState(rem.episode_id, 'importing', { details: `imported ${q.outputPath}` });
    } catch (err) {
      console.error('[remediation] manual import failed:', err.message);
      setRemediationState(rem.episode_id, 'importing', { details: 'import command failed, retrying' });
    }
    return;
  }

  // Post-import verify on the FINAL file (spec: belt-and-braces; move is byte-identical)
  const epDetail = await getEpisodeDetail(rem.episode_id).catch(() => null);
  if (!epDetail || !epDetail.hasFile || !epDetail.episodeFileId) return; // import still processing
  const epFile = await getEpisodeFile(epDetail.episodeFileId).catch(() => null);
  if (!epFile || !epFile.path) return;
  const local = resolveMediaPath(epFile.path);
  try {
    await waitForStableFile(local, { intervalMs: 5000, checks: 2, maxWaitMs: 120000 });
  } catch { return; }
  const decoded = await fullDecode(local, { timeoutMs: 900000 });
  if (decoded.timeout) {
    console.error('[remediation] post-import decode timed out - inconclusive, re-verifying next tick:', rem.episode_id);
    return; // stay importing; re-verify on next tick
  }
  if (decoded.pass) {
    setRemediationState(rem.episode_id, 'swapped', { details: 'replacement verified on disk' });
    logAction(rem, 'remediation_swapped', 'Replacement downloaded, verified clean, and imported. Old corrupt file replaced.');
    await notify(rem, `S${rem.season}E${rem.episode}: corrupt file replaced with a verified clean copy.`);
  } else {
    // Anomaly: move should be byte-identical. Notify only, terminal (spec invariant 4).
    setRemediationState(rem.episode_id, 'swapped', { details: `post-import decode failed: ${decoded.error}` });
    logAction(rem, 'remediation_swapped', `POST-IMPORT DECODE FAILED (${decoded.error}) - investigate manually.`);
    await notify(rem, `S${rem.season}E${rem.episode}: imported file failed post-import decode - manual check needed.`);
  }
}

const TICK_PROCESSORS = {
  searching: tickSearching,
  verifying: tickVerifying,
  importing: tickImporting,
};

export async function tickRemediations() {
  // Drive state transitions until a full pass makes no progress (max 5 passes).
  for (let pass = 0; pass < 5; pass++) {
    const active = getActiveRemediations();
    let progress = false;
    for (const rem of active) {
      const row = getRemediation(rem.episode_id); // fresh read: state may change mid-tick
      const before = row.state;
      try {
        const processor = TICK_PROCESSORS[row.state];
        if (processor) await processor(row);
      } catch (err) {
        console.error(`[remediation] tick error for episode ${row.episode_id}:`, err.message);
        logAction(row, 'error', { message: 'remediation tick error: ' + err.message });
      }
      if (getRemediation(rem.episode_id).state !== before) progress = true;
    }
    if (!progress) break;
  }
  // Promote one queued episode if no searching/verifying/importing slot is used.
  const stillActive = getActiveRemediations();
  if (stillActive.length === 0) {
    const next = getNextQueuedRemediation();
    if (next) {
      setRemediationState(next.episode_id, 'searching');
      try {
        await grabChosenRelease(next);
      } catch (err) {
        setRemediationState(next.episode_id, 'queued'); // retry promotion next tick
        console.error('[remediation] search trigger failed:', err.message);
      }
    }
  }
}
