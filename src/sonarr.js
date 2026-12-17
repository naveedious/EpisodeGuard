import { env } from './config.js';
import { getSetting, logEvent, isEpisodeFileVerified, markEpisodeFileVerified, clearVerifiedFile } from './db.js';
import { resolveLocalPath, probeMediaFile, evaluateIntegrity } from './prober.js';

async function sonarrReq(method, path, body) {
  const url = env.sonarrUrl + '/api/v3' + path;
  const opts = {
    method,
    headers: { 'X-Api-Key': env.sonarrApiKey, 'Content-Type': 'application/json' },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);

  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    throw new Error('Sonarr ' + method + ' ' + path + ' - network error: ' + err.message);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('Sonarr ' + method + ' ' + path + ' -> HTTP ' + res.status + ': ' + text.slice(0, 200));
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  return JSON.parse(text);
}

const QUEUE_SKIP_STATUSES = new Set(['downloading', 'queued', 'delay', 'completed']);

export async function getSonarrQueue() {
  try {
    const data = await sonarrReq('GET', '/queue?pageSize=500&includeEpisode=false');
    const records = data?.records ?? (Array.isArray(data) ? data : []);
    const queuedIds = new Set();
    for (const item of records) {
      if (item.episodeId && QUEUE_SKIP_STATUSES.has(item.status?.toLowerCase())) {
        queuedIds.add(item.episodeId);
      }
    }
    return queuedIds;
  } catch (err) {
    console.error('[sonarr] Failed to fetch queue:', err.message);
    return new Set(); // fail open — don't block normal processing
  }
}

export async function findSeriesByTvdbId(tvdbId) {
  const results = await sonarrReq('GET', '/series?tvdbId=' + tvdbId);
  return Array.isArray(results) ? (results[0] ?? null) : (results ?? null);
}

export async function findSeriesByTitle(title) {
  const all = await sonarrReq('GET', '/series');
  if (!Array.isArray(all)) return null;
  const normalise = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const needle = normalise(title);
  const matches = all.filter(s => normalise(s.title) === needle);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.warn('[sonarr] Title "' + title + '" matched ' + matches.length + ' series: ' +
      matches.map(s => '"' + s.title + '" (id=' + s.id + ')').join(', ') +
      ' - skipping. Add TVDB metadata to disambiguate.');
    return null;
  }
  return null;
}

/** Find by TVDB ID first, fall back to title match. */
export async function findSeries(tvdbId, title) {
  if (tvdbId) {
    const byId = await findSeriesByTvdbId(tvdbId);
    if (byId) return byId;
  }
  if (title) return findSeriesByTitle(title);
  return null;
}

async function getSeasonEpisodes(seriesId, season) {
  return sonarrReq('GET', '/episode?seriesId=' + seriesId + '&seasonNumber=' + season);
}

export async function getTwoSeasonEpisodes(seriesId, season) {
  const [current, next] = await Promise.all([
    getSeasonEpisodes(seriesId, season),
    getSeasonEpisodes(seriesId, season + 1),
  ]);
  return { current: current ?? [], next: next ?? [] };
}


export async function ensureUpcomingEpisodes(seriesId, season, episode, preloaded, queuedEpisodeIds = new Set(), seriesTitle = null) {
  const lookahead = parseInt(getSetting('lookahead_episodes'), 10);
  const allEps = preloaded
    ? [...preloaded.current, ...preloaded.next]
    : await (async () => {
        const { current, next } = await getTwoSeasonEpisodes(seriesId, season);
        return [...current, ...next];
      })();

  allEps.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);

  const currentIdx = allEps.findIndex(
    e => e.seasonNumber === season && e.episodeNumber === episode
  );
  const startIdx = currentIdx === -1 ? 0 : currentIdx + 1;
  const upcoming = allEps.slice(startIdx, startIdx + lookahead);

  if (!upcoming.length) return { monitored: 0, grabbed: 0, skipped: 0, actions: [] };

  const actions = [];
  const now = Date.now();

  const onDisk  = upcoming.filter(e => e.hasFile);
  const future  = upcoming.filter(e => !e.hasFile && e.airDateUtc && new Date(e.airDateUtc).getTime() > now);
  const missing = upcoming.filter(e => !e.hasFile && (!e.airDateUtc || new Date(e.airDateUtc).getTime() <= now));

  // On disk — check integrity if enabled, otherwise leave alone
  const integrityMode = getSetting('integrity_check_mode') || 'auto_remediate';
  const tolerancePercent = parseInt(getSetting('runtime_tolerance_percent') || '80', 10);
  const probeTailSeconds = parseInt(getSetting('probe_tail_seconds') || '30', 10);
  const sonarrPrefix = getSetting('sonarr_path_prefix') || '/data/TV';
  const localPrefix = getSetting('local_path_prefix') || '/tv';
  const logIntegrityChecks = getSetting('integrity_log_checks') === '1';

  for (const ep of onDisk) {
    if (integrityMode === 'disabled' || !ep.episodeFileId) {
      actions.push({ episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber, action: 'skipped_on_disk' });
      continue;
    }

    // Check DB cache
    const cached = isEpisodeFileVerified(ep.episodeFileId);
    if (cached && cached.status === 'valid') {
      actions.push({ episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber, action: 'skipped_on_disk', details: 'Verified clean (cached)' });
      continue;
    }

    // Fetch episode file metadata from Sonarr
    let epFile = null;
    try {
      epFile = await getEpisodeFile(ep.episodeFileId);
    } catch (err) {
      console.warn(`[sonarr] Could not fetch episode file ${ep.episodeFileId}:`, err.message);
    }

    const verifyingDetails = {
      message: 'Verifying file integrity (ffprobe + tail decode)',
      file: epFile?.path || null,
    };
    if (logIntegrityChecks) {
      logEvent({
        event_type: 'integrity_verifying',
        show_title: seriesTitle || null,
        season: ep.seasonNumber,
        episode: ep.episodeNumber,
        details: verifyingDetails,
      });
    }
    console.log(`[integrity] Verifying S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}: ${epFile?.path || '(no file path)'}`);

    // Determine expected runtime from episode or series (minutes to seconds)
    const expectedMinutes = ep.runtime || (epFile && epFile.mediaInfo && epFile.mediaInfo.runTime) || null;
    const expectedRuntimeSec = expectedMinutes ? expectedMinutes * 60 : null;

    let probeResult = null;
    let localPath = null;
    if (epFile && epFile.path) {
      localPath = resolveLocalPath(epFile.path, sonarrPrefix, localPrefix);
      probeResult = await probeMediaFile(localPath, {
        expectedRuntimeSec,
        tolerancePercent,
        tailSeconds: probeTailSeconds,
      });
    }

    // Fallback evaluation if local file unmounted/unreadable but Sonarr mediaInfo is present
    if ((!probeResult || !probeResult.available) && epFile && epFile.mediaInfo && epFile.mediaInfo.runTime) {
      // mediaInfo.runTime from Sonarr is in minutes or string "HH:MM:SS"
      let sonarrSec = 0;
      if (typeof epFile.mediaInfo.runTime === 'number') {
        sonarrSec = epFile.mediaInfo.runTime * 60;
      } else if (typeof epFile.mediaInfo.runTime === 'string') {
        const parts = epFile.mediaInfo.runTime.split(':').map(Number);
        if (parts.length === 3) sonarrSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
        else if (parts.length === 2) sonarrSec = parts[0] * 60 + parts[1];
      }
      const evalRes = evaluateIntegrity({
        actualDurationSec: sonarrSec,
        expectedRuntimeSec,
        tolerancePercent,
        streamError: null,
      });
      probeResult = { available: false, actualDurationSec: sonarrSec, ...evalRes, details: (evalRes.details || '') + ' (via Sonarr metadata fallback)' };
    }

    if (probeResult && !probeResult.valid) {
      // Not corruption evidence yet - only the full-decode confirm decides.
      console.warn(`[integrity] tail probe flagged S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}: ${probeResult.reason} - ${probeResult.details}; running confirm decode`);
      
      if (integrityMode === 'auto_remediate') {
        // Confirm pass: full decode before anything is deleted (spec).
        // If the file is not locally mounted (metadata-only fallback), skip the
        // decode confirm and go straight to remediation.
        const { fullDecode } = await import('./decoder.js');
        const confirm = localPath
          ? await fullDecode(localPath, { timeoutMs: 900000 })
          : { pass: false, error: 'local file not mounted - decode confirm skipped' };
        if (confirm.pass) {
          // Tier 1/2 was a false positive (e.g. -ss tail artifact).
          markEpisodeFileVerified(ep.episodeFileId, 'valid', { runtime: probeResult.actualDurationSec, details: 'confirmed clean via full decode' });
          actions.push({
            episodeId: ep.id,
            season: ep.seasonNumber,
            episode: ep.episodeNumber,
            action: 'integrity_confirmed_clean',
            details: `Tail probe flagged this file, full decode passed (${probeResult.reason}) - no action`,
          });
          continue;
        }
        if (confirm.timeout) {
          // Decode timed out (CPU contention on large files) - NOT evidence of
          // corruption. Skip remediation; the file is re-probed on a later trigger.
          actions.push({
            episodeId: ep.id,
            season: ep.seasonNumber,
            episode: ep.episodeNumber,
            action: 'integrity_probe_inconclusive',
            details: 'Confirm decode timed out (not corruption evidence) - will re-verify next trigger',
          });
          continue;
        }
        clearVerifiedFile(ep.episodeFileId);
        const { startRemediation } = await import('./remediation.js');
        const row = await startRemediation({
          episodeId: ep.id, seriesId,
          showTitle: seriesTitle || '',
          season: ep.seasonNumber, episode: ep.episodeNumber,
          oldFileId: ep.episodeFileId,
          reason: `${probeResult.reason}: ${probeResult.details}; confirm decode: ${confirm.error}`,
        });
        if (row) {
          actions.push({
            episodeId: ep.id,
            season: ep.seasonNumber,
            episode: ep.episodeNumber,
            action: 'remediation_started',
            details: `Confirmed corrupt (${confirm.error}). Keeping current file, searching for verified replacement.`,
          });
        } else if (!process.env.DOWNLOADS_DIR) {
          actions.push({
            episodeId: ep.id,
            season: ep.seasonNumber,
            episode: ep.episodeNumber,
            action: 'remediated_corrupt_file',
            details: `${probeResult.reason}: ${probeResult.details}. Fallback delete-first (no downloads mount).`,
          });
        }
      } else {
        // notify_only
        markEpisodeFileVerified(ep.episodeFileId, 'corrupt', { runtime: probeResult.actualDurationSec, details: probeResult.details });
        actions.push({
          episodeId: ep.id,
          season: ep.seasonNumber,
          episode: ep.episodeNumber,
          action: 'corrupt_file_detected_notify_only',
          details: `${probeResult.reason}: ${probeResult.details}`,
        });
      }
    } else {
      // Valid file
      const runtimeSec = probeResult ? probeResult.actualDurationSec : null;
      markEpisodeFileVerified(ep.episodeFileId, 'valid', { runtime: runtimeSec, details: probeResult?.details || 'OK' });
      console.log(`[integrity] Episode verified clean: S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)} (${probeResult?.details || 'OK'})`);
      actions.push({
        episodeId: ep.id,
        season: ep.seasonNumber,
        episode: ep.episodeNumber,
        action: logIntegrityChecks ? 'integrity_checked' : 'skipped_on_disk',
        details: probeResult?.details || 'On disk (verified clean)',
      });
    }
  }

  // Future episodes not on disk — set monitored only so Sonarr auto-grabs on release
  const futureUnmonitored = future.filter(e => !e.monitored);
  if (futureUnmonitored.length) {
    const ids = futureUnmonitored.map(e => e.id);
    console.log('[sonarr] Setting ' + ids.length + ' future episode(s) to monitored: ids=[' + ids + ']');
    let monitorStatus;
    try {
      await sonarrReq('PUT', '/episode/monitor', { episodeIds: ids, monitored: true });
      monitorStatus = 'ok';
    } catch (err) {
      monitorStatus = 'failed: ' + err.message;
      console.error('[sonarr] Monitor PUT failed:', err.message);
    }
    for (const ep of futureUnmonitored) {
      actions.push({
        episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber,
        action: 'set_monitored',
        apiCall: { method: 'PUT', path: '/episode/monitor', body: { episodeIds: ids, monitored: true } },
        apiStatus: monitorStatus,
      });
    }
  }
  // Future episodes already monitored — just note them
  for (const ep of future.filter(e => e.monitored)) {
    actions.push({ episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber, action: 'skipped_future_airdate', airDateUtc: ep.airDateUtc });
  }
  // Unmonitored future episodes we just set — also note air date for logging
  for (const ep of futureUnmonitored) {
    // already pushed as set_monitored above, add airDateUtc
    const a = actions.find(a => a.episodeId === ep.id && a.action === 'set_monitored');
    if (a) a.airDateUtc = ep.airDateUtc;
  }

  const inQueue  = missing.filter(e => queuedEpisodeIds.has(e.id));
  const toSearch = missing.filter(e => !queuedEpisodeIds.has(e.id));

  for (const ep of inQueue) {
    actions.push({
      episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber,
      action: 'skipped_in_queue',
    });
  }

  if (toSearch.length) {
    const ids = toSearch.map(e => e.id);
    const requestBody = { name: 'EpisodeSearch', episodeIds: ids };
    console.log('[sonarr] EpisodeSearch for ' + ids.length + ' episode(s): ids=[' + ids + ']');
    let searchStatus;
    try {
      const cmd = await sonarrReq('POST', '/command', requestBody);
      searchStatus = cmd && cmd.id ? 'ok (commandId=' + cmd.id + ')' : 'ok';
    } catch (err) {
      searchStatus = 'failed: ' + err.message;
      console.error('[sonarr] EpisodeSearch failed:', err.message);
    }
    for (const ep of toSearch) {
      actions.push({
        episodeId: ep.id, season: ep.seasonNumber, episode: ep.episodeNumber,
        action: 'search_triggered', reason: 'not_on_disk',
        apiCall: { method: 'POST', path: '/command', body: requestBody },
        apiStatus: searchStatus,
      });
    }
  }

  return { monitored: futureUnmonitored.length, grabbed: toSearch.length, skipped: onDisk.length, inQueue: inQueue.length, future: future.length, actions };
}

export async function checkSeasonEndAndPreload(seriesId, season, episode, preloaded) {
  const buffer = parseInt(getSetting('season_end_buffer'), 10);

  const seasonEps = preloaded
    ? preloaded.current.filter(e => e.seasonNumber > 0)
    : (await getSeasonEpisodes(seriesId, season)).filter(e => e.seasonNumber > 0);
  if (!seasonEps.length) return false;

  const lastEpNum    = Math.max(...seasonEps.map(e => e.episodeNumber));
  const epsRemaining = lastEpNum - episode;
  if (epsRemaining > buffer) return false;

  const nextSeason    = season + 1;
  const nextSeasonEps = preloaded
    ? preloaded.next
    : (await getSeasonEpisodes(seriesId, nextSeason));
  if (!nextSeasonEps.length) return false;

  const now = Date.now();
  const sortedNext = [...nextSeasonEps].sort((a, b) => a.episodeNumber - b.episodeNumber);
  const firstEp    = sortedNext[0];
  const firstAirMs = firstEp.airDateUtc ? new Date(firstEp.airDateUtc).getTime() : null;

  // Partially or fully unaired next season — monitor whole season if not already
  const hasFullyAired = firstAirMs !== null && firstAirMs <= now &&
    nextSeasonEps.every(e => !e.airDateUtc || new Date(e.airDateUtc).getTime() <= now);
  const hasPartiallyOrNotAired = !hasFullyAired;

  if (hasPartiallyOrNotAired) {
    const series        = await sonarrReq('GET', '/series/' + seriesId);
    const nextSeasonObj = series.seasons.find(s => s.seasonNumber === nextSeason);
    if (!nextSeasonObj || nextSeasonObj.monitored) {
      console.log('[sonarr] S' + pad(nextSeason) + ' already monitored or not found, no change');
      // Still search any aired-but-missing episodes even if season is monitored
    } else {
      nextSeasonObj.monitored = true;
      console.log('[sonarr] Setting S' + pad(nextSeason) + ' to monitored (not fully aired) for seriesId=' + seriesId);
      await sonarrReq('PUT', '/series/' + seriesId, series);
    }
    // Search any episodes that have aired but are missing
    const airedMissing = nextSeasonEps.filter(
      e => !e.hasFile && e.airDateUtc && new Date(e.airDateUtc).getTime() <= now
    );
    if (airedMissing.length) {
      const ids = airedMissing.map(e => e.id);
      console.log('[sonarr] S' + pad(nextSeason) + ' partial aired, EpisodeSearch for ' + ids.length + ' missing episode(s): ids=[' + ids + ']');
      await sonarrReq('POST', '/command', { name: 'EpisodeSearch', episodeIds: ids });
    }
    return true;
  }

  // Next season fully aired — search all missing episodes by ID
  const missing = nextSeasonEps.filter(
    e => !e.hasFile && e.airDateUtc && new Date(e.airDateUtc).getTime() <= now
  );
  if (!missing.length) {
    console.log('[sonarr] S' + pad(nextSeason) + ' fully aired, all episodes on disk - no action');
    return false;
  }

  const ids = missing.map(e => e.id);
  console.log('[sonarr] S' + pad(nextSeason) + ' fully aired, EpisodeSearch for ' + ids.length + ' missing episode(s): ids=[' + ids + ']');
  await sonarrReq('POST', '/command', { name: 'EpisodeSearch', episodeIds: ids });
  return true;
}

function pad(n) { return String(n).padStart(2, '0'); }

export async function getEpisodeFile(fileId) {
  if (!fileId) return null;
  return sonarrReq('GET', `/episodefile/${fileId}`);
}

export async function deleteEpisodeFile(fileId) {
  if (!fileId) return;
  return sonarrReq('DELETE', `/episodefile/${fileId}`);
}

export async function searchEpisode(episodeId) {
  if (!episodeId) return;
  return sonarrReq('POST', '/command', {
    name: 'EpisodeSearch',
    episodeIds: [episodeId],
  });
}

// --- Remediation loop helpers ---

export async function getQueueRecords() {
  const data = await sonarrReq('GET', '/queue?pageSize=500&includeEpisode=true');
  return data?.records ?? (Array.isArray(data) ? data : []);
}

export async function deleteQueueItem(queueId, { removeFromClient = true, blocklist = true } = {}) {
  const q = `removeFromClient=${removeFromClient}&blocklist=${blocklist}`;
  return sonarrReq('DELETE', `/queue/${queueId}?${q}`);
}

export async function manualImportEpisode({ outputPath, episodeId }) {
  return sonarrReq('POST', '/command', {
    name: 'DownloadedEpisodesScan',
    path: outputPath,
    episodeIds: [episodeId],
  });
}

export async function getEpisodeDetail(episodeId) {
  return sonarrReq('GET', `/episode/${episodeId}`);
}

export async function getEpisodeReleases(episodeId) {
  const data = await sonarrReq('GET', `/release?episodeId=${episodeId}`);
  return Array.isArray(data) ? data : [];
}

export async function getEpisodeHistory(episodeId) {
  const data = await sonarrReq('GET', `/history?episodeId=${episodeId}&pageSize=50`);
  return data?.records ?? (Array.isArray(data) ? data : []);
}

/** Grab one specific release from a search result (what the interactive search does). */
export async function grabRelease(release) {
  return sonarrReq('POST', '/release', release);
}

/** Sonarr's "mark as failed": blocklists that release and fires a search. */
export async function markHistoryFailed(historyId) {
  return sonarrReq('POST', `/history/failed/${historyId}`);
}
