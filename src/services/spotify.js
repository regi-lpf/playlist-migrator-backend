/**
 * Fetch JSON from a Spotify API endpoint with timeout and non-JSON error safety.
 * @param {string} url
 * @param {RequestInit} init
 * @param {typeof fetch} fetchImpl
 * @param {string} fallbackMsg
 */
async function fetchSpotifyJson(url, init, fetchImpl, fallbackMsg) {
  const res = await fetchImpl(url, {
    ...init,
    signal: init?.signal || AbortSignal.timeout(10000)
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const err = new Error(
      data?.error_description || data?.error?.message || `${fallbackMsg} (HTTP ${res.status})`
    );
    err.status = res.status;
    throw err;
  }

  if (!data) {
    const err = new Error(`${fallbackMsg} (Invalid JSON response)`);
    err.status = res.status;
    throw err;
  }

  return data;
}

/**
 * Extract the Spotify playlist ID from a Spotify playlist URL.
 * @param {string} spotifyUrl
 * @returns {string | null}
 */
export function parseSpotifyPlaylistId(spotifyUrl) {
  if (typeof spotifyUrl !== 'string') return null;
  const match = spotifyUrl.match(/playlist\/([a-zA-Z0-9]+)/);
  return match ? match[1] : null;
}

/**
 * Request an app-only Spotify access token via Client Credentials flow.
 * @param {string} clientId
 * @param {string} clientSecret
 * @param {typeof fetch} [fetchImpl]
 */
export async function getSpotifyToken(clientId, clientSecret, fetchImpl = globalThis.fetch) {
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const data = await fetchSpotifyJson(
    'https://accounts.spotify.com/api/token',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials'
    },
    fetchImpl,
    'Failed to fetch Spotify token'
  );
  return data.access_token;
}

/**
 * Fetch the display name of a Spotify playlist.
 * @param {string} token
 * @param {string} playlistId
 * @param {typeof fetch} [fetchImpl]
 */
export async function getSpotifyPlaylistName(token, playlistId, fetchImpl = globalThis.fetch) {
  const data = await fetchSpotifyJson(
    `https://api.spotify.com/v1/playlists/${playlistId}`,
    {
      headers: { Authorization: `Bearer ${token}` }
    },
    fetchImpl,
    'Failed to fetch playlist details'
  );
  return data.name.toString();
}

/**
 * Fetch all non-local tracks from a Spotify playlist across pagination pages.
 * @param {string} token
 * @param {string} playlistId
 * @param {typeof fetch} [fetchImpl]
 */
export async function getSpotifyTracks(token, playlistId, fetchImpl = globalThis.fetch) {
  let url = `https://api.spotify.com/v1/playlists/${playlistId}/tracks`;
  let tracks = [];

  while (url) {
    const data = await fetchSpotifyJson(
      url,
      {
        headers: { Authorization: `Bearer ${token}` }
      },
      fetchImpl,
      'Failed to fetch tracks'
    );
    tracks = tracks.concat(data.items || []);
    url = data.next;
  }

  return tracks
    .filter((item) => item?.track && !item.track.is_local)
    .map((item) => ({
      track: item.track.name,
      artist: item.track.artists?.[0]?.name || '',
      durationMs: item.track.duration_ms ?? null
    }));
}
