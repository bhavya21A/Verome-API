/**
 * Entity Helpers
 * Complete data fetchers that combine multiple API calls
 * (song complete, album complete, artist complete, full chain)
 */

import { YTMusic } from "./ytmusic.ts";

export async function getSongComplete(videoId: string, ytmusic: YTMusic) {
  const song = await ytmusic.getSong(videoId);
  if (!song?.videoId) return { success: false, error: "Song not found" };

  const searchResults = await ytmusic.search(`${song.title} ${song.author}`, "songs");
  const match = searchResults.results?.find((r: any) => r.videoId === videoId);

  return {
    success: true,
    song: { videoId: song.videoId, title: song.title, duration: song.lengthSeconds, thumbnail: song.thumbnail },
    artist: { name: song.author, browseId: match?.artists?.[0]?.id || null },
    album: match?.browseId?.startsWith("MPRE") ? { browseId: match.browseId } : null,
  };
}

export async function getAlbumComplete(browseId: string, ytmusic: YTMusic) {
  const album = await ytmusic.getAlbum(browseId);
  if (!album?.title) return { success: false, error: "Album not found" };

  let artistBrowseId = null;
  if (album.artist) {
    const artistSearch = await ytmusic.search(album.artist, "artists");
    artistBrowseId = artistSearch.results?.[0]?.browseId || null;
  }

  return {
    success: true,
    album: { browseId: album.browseId, title: album.title, year: album.year, thumbnail: album.thumbnail, trackCount: album.trackCount },
    artist: { name: album.artist, browseId: artistBrowseId },
    tracks: album.tracks.map((t: any, i: number) => ({
      videoId: t.videoId, title: t.title, duration: t.duration, trackNumber: i + 1,
    })),
  };
}

const normalizeArtistName = (value: unknown) =>
  String(value || "").normalize("NFKC").toLocaleLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, " ").trim();

function belongsToArtist(track: any, artistBrowseId: string, artistName: string, albumArtist: string) {
  const trackArtists = Array.isArray(track?.artists) ? track.artists : [];

  if (trackArtists.length) {
    return trackArtists.some((item: any) =>
      item?.id === artistBrowseId ||
      normalizeArtistName(item?.name) === normalizeArtistName(artistName)
    );
  }

  // Album track metadata sometimes omits artist links. Only use the release
  // artist as a fallback when its name is an exact match.
  return normalizeArtistName(albumArtist) === normalizeArtistName(artistName);
}

async function getDiscographyTracks(
  collections: any[],
  artistBrowseId: string,
  artistName: string,
  ytmusic: YTMusic,
  releaseOffset = 0,
  releaseLimit = 8,
) {
  const uniqueCollections = Array.from(
    new Map(
      collections
        .filter((item) => item?.browseId)
        .map((item) => [item.browseId, item]),
    ).values(),
  );

  // Cloudflare Workers Free allows at most 50 subrequests per invocation.
  // Keep each request deliberately small; Auraan can request subsequent pages.
  const selectedCollections = uniqueCollections.slice(
    releaseOffset,
    releaseOffset + releaseLimit,
  );

  const tracks: any[] = [];
  const failedReleases: string[] = [];
  const batchSize = 4;

  for (let index = 0; index < selectedCollections.length; index += batchSize) {
    const batch = selectedCollections.slice(index, index + batchSize);
    const albums = await Promise.all(batch.map(async (collection) => {
      try {
        return await ytmusic.getAlbum(collection.browseId);
      } catch (error) {
        console.warn("Unable to fetch artist release:", collection.browseId, error);
        failedReleases.push(collection.browseId);
        return null;
      }
    }));

    for (const album of albums) {
      if (!album?.tracks?.length) continue;

      for (const track of album.tracks) {
        if (!track?.videoId || !belongsToArtist(track, artistBrowseId, artistName, album.artist)) continue;
        tracks.push({
          videoId: track.videoId,
          title: track.title,
          duration: track.duration || null,
          thumbnail: track.thumbnails?.[0]?.url || album.thumbnail || null,
          album: album.title || null,
        });
      }
    }
  }

  return {
    tracks,
    failedReleases,
    releaseCount: uniqueCollections.length,
    releaseOffset,
    releaseLimit,
    hasMore: releaseOffset + selectedCollections.length < uniqueCollections.length,
  };
}

export async function getArtistComplete(
  browseId: string,
  ytmusic: YTMusic,
  releaseOffset = 0,
  releaseLimit = 8,
) {
  const artist = await ytmusic.getArtist(browseId);
  if (!artist?.name) return { success: false, error: "Artist not found" };

  const albums = Array.isArray(artist.albums) ? artist.albums : [];
  const singles = Array.isArray(artist.singles) ? artist.singles : [];
  const topSongs = (Array.isArray(artist.topSongs) ? artist.topSongs : [])
    .filter((song: any) => song?.videoId)
    .map((song: any) => ({
      videoId: song.videoId,
      title: song.title,
      thumbnail: song.thumbnails?.[0]?.url || null,
      duration: song.duration || null,
    }));

  const discography = await getDiscographyTracks(
    [...albums, ...singles],
    browseId,
    artist.name,
    ytmusic,
    releaseOffset,
    releaseLimit,
  );

  const seen = new Set<string>();
  const allSongs = [...topSongs, ...discography.tracks].filter((song: any) => {
    if (!song?.videoId || seen.has(song.videoId)) return false;
    seen.add(song.videoId);
    return true;
  });

  return {
    success: true,
    artist: { browseId: artist.browseId, name: artist.name, description: artist.description, thumbnail: artist.thumbnail, subscribers: artist.subscribers },
    topSongs,
    discographySongs: discography.tracks,
    allSongs,
    discographyStatus: {
      releaseCount: discography.releaseCount,
      releaseOffset: discography.releaseOffset,
      releaseLimit: discography.releaseLimit,
      hasMore: discography.hasMore,
      failedReleaseCount: discography.failedReleases.length,
    },
    albums: albums.map((album: any) => ({ browseId: album.browseId, title: album.title, year: album.subtitle?.match(/\\d{4}/)?.[0] || null, thumbnail: album.thumbnails?.[0]?.url })),
    singles: singles.map((single: any) => ({ browseId: single.browseId, title: single.title, year: single.subtitle?.match(/\\d{4}/)?.[0] || null, thumbnail: single.thumbnails?.[0]?.url })),
  };
}

export async function getFullChain(videoId: string, ytmusic: YTMusic) {
  const songData = await getSongComplete(videoId, ytmusic);
  if (!songData.success) return songData;

  const result: any = { success: true, song: songData.song, artist: songData.artist };

  if (songData.artist?.browseId) {
    const artistData = await getArtistComplete(songData.artist.browseId, ytmusic);
    if (artistData.success) {
      result.artistDetails = { description: (artistData as any).artist.description, subscribers: (artistData as any).artist.subscribers, thumbnail: (artistData as any).artist.thumbnail };
      result.discography = { albums: (artistData as any).albums, singles: (artistData as any).singles };
      result.otherSongs = (artistData as any).topSongs.filter((song: any) => song.videoId !== videoId).slice(0, 5);
    }
  }

  return result;
}
