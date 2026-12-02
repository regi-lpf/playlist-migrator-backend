const DEFAULT_PLAYLIST_TITLE = 'Migrated Spotify Playlist';
const MAX_PLAYLIST_TITLE_LENGTH = 150;

/**
 * Pause execution for the given number of milliseconds.
 * @param {number} ms
 */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sanitize a playlist title for YouTube Data API v3 playlists.insert.
 * @param {unknown} rawTitle
 * @returns {string}
 */
export function sanitizePlaylistTitle(rawTitle) {
  if (typeof rawTitle !== 'string') {
    return DEFAULT_PLAYLIST_TITLE;
  }

  const cleaned = rawTitle
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, MAX_PLAYLIST_TITLE_LENGTH)
    .trim();

  return cleaned || DEFAULT_PLAYLIST_TITLE;
}

/**
 * Extract the YouTube playlist ID from a YouTube playlist URL.
 * @param {string} youtubeUrl
 * @returns {string | null}
 */
export function parseYouTubePlaylistId(youtubeUrl) {
  if (typeof youtubeUrl !== 'string') return null;
  const match = youtubeUrl.match(/list=([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

/**
 * Retrieve the authenticated user's YouTube channel ID.
 * @param {import('googleapis').youtube_v3.Youtube} youtube
 * @returns {Promise<string>}
 */
export async function getAuthenticatedUserId(youtube) {
  const userResponse = await youtube.channels.list({
    part: 'id',
    mine: true
  });

  const userId = userResponse.data.items?.[0]?.id;
  if (!userId) {
    throw new Error('Failed to retrieve user ID from YouTube');
  }
  return userId;
}

/**
 * Create a private YouTube playlist and return its ID.
 * @param {import('googleapis').youtube_v3.Youtube} youtube
 * @param {string} title
 * @param {string} [description]
 * @returns {Promise<string>}
 */
export async function createYouTubePlaylist(
  youtube,
  title,
  description = "Migrated with regi_lpf's S2Y"
) {
  const safeTitle = sanitizePlaylistTitle(title);
  const newPlaylist = await youtube.playlists.insert({
    part: 'snippet,status',
    requestBody: {
      snippet: { title: safeTitle, description },
      status: { privacyStatus: 'private' }
    }
  });
  return newPlaylist.data.id;
}

/**
 * Insert a video into a YouTube playlist, retrying on HTTP 409 and 5xx errors.
 * @param {import('googleapis').youtube_v3.Youtube} youtube
 * @param {string} playlistId
 * @param {string} videoId
 * @param {number} [retries]
 * @param {(ms: number) => Promise<void>} [delayFn]
 */
export async function insertVideo(youtube, playlistId, videoId, retries = 5, delayFn = delay) {
  try {
    await youtube.playlistItems.insert({
      part: 'snippet',
      requestBody: {
        snippet: {
          playlistId,
          resourceId: {
            kind: 'youtube#video',
            videoId
          }
        }
      }
    });
  } catch (error) {
    const status = error?.code ?? error?.status ?? error?.response?.status;
    if (retries > 0 && (status === 409 || (typeof status === 'number' && status >= 500 && status < 600))) {
      console.warn(`${status} error on video ${videoId}, retrying in 1s...`);
      await delayFn(1000);
      return insertVideo(youtube, playlistId, videoId, retries - 1, delayFn);
    }
    throw error;
  }
}

/**
 * List all existing video IDs in a YouTube playlist by paginating playlistItems.list.
 * @param {import('googleapis').youtube_v3.Youtube} youtube
 * @param {string} playlistId
 * @param {{ onPage?: () => Promise<void> | void }} [options]
 * @returns {Promise<Set<string>>}
 */
export async function listPlaylistVideoIds(youtube, playlistId, options = {}) {
  const videoIds = new Set();
  let pageToken;

  do {
    const response = await youtube.playlistItems.list({
      part: 'contentDetails',
      playlistId,
      maxResults: 50,
      ...(pageToken ? { pageToken } : {})
    });

    await options.onPage?.();

    const items = response.data?.items || [];
    for (const item of items) {
      const videoId = item?.contentDetails?.videoId;
      if (videoId) {
        videoIds.add(videoId);
      }
    }

    pageToken = response.data?.nextPageToken;
  } while (pageToken);

  return videoIds;
}
