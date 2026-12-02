import * as s2ySpotify from '@regi_lpf/s2y-spotify';

/**
 * Extract the Spotify playlist ID from a Spotify playlist URL or URI.
 * @param {string} spotifyUrl
 * @returns {string | null}
 */
export function parseSpotifyPlaylistId(spotifyUrl) {
  return s2ySpotify.parsePlaylistId(spotifyUrl);
}

/**
 * Fetch public Spotify playlist name and tracks (up to 100) via embed SSR.
 * @param {string} playlistIdOrUrl
 * @param {{ fetchImpl?: typeof globalThis.fetch, timeoutMs?: number }} [options]
 * @returns {Promise<{ name: string, tracks: Array<{ track: string, artist: string, durationMs: number | null }> }>}
 */
export async function getSpotifyPlaylist(playlistIdOrUrl, options = {}) {
  return s2ySpotify.getPlaylist(playlistIdOrUrl, options);
}
