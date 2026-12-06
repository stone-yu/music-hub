import type { NavidromeSong } from '../navidrome/client.js'

export interface LibraryProgress {
  phase: 'scan' | 'artists' | 'songs'
  processedArtists: number
  totalArtists: number
  songsRead: number
}

// Album-provided paths are only available to trusted server-side consumers of
// this in-memory traversal, never serialized in public DTOs or disk snapshots.
const songPaths = new WeakMap<NavidromeSong, string>()

export function librarySongPath(song: NavidromeSong): string | undefined {
  return songPaths.get(song)
}

interface LibrarySource {
  getArtists(): Promise<any[]>
  getArtist(id: string): Promise<any | null>
  getAlbum(id: string): Promise<any | null>
}

/** Report completed artist traversals, not an estimated song total. */
export async function readLibrarySongs(source: LibrarySource, report: (progress: LibraryProgress) => void = () => {}, signal?: AbortSignal): Promise<NavidromeSong[]> {
  signal?.throwIfAborted()
  report({ phase: 'artists', processedArtists: 0, totalArtists: 0, songsRead: 0 })
  const artists = await source.getArtists()
  signal?.throwIfAborted()
  const songs: NavidromeSong[] = []
  report({ phase: 'songs', processedArtists: 0, totalArtists: artists.length, songsRead: 0 })
  for (let i = 0; i < artists.length; i++) {
    signal?.throwIfAborted()
    const artistData = await source.getArtist(artists[i].id)
    signal?.throwIfAborted()
    for (const album of artistData?.artist?.album ?? []) {
      signal?.throwIfAborted()
      const albumData = await source.getAlbum(album.id)
      signal?.throwIfAborted()
      for (const s of albumData?.album?.song ?? []) {
        const song: NavidromeSong = {
          id: String(s.id ?? ''),
          title: s.title ?? '',
          artist: s.artist ?? artistData.artist.name ?? '',
          album: s.album ?? album.name ?? '',
          coverArt: String(s.coverArt ?? albumData.album.coverArt ?? '') || undefined,
          duration: typeof s.duration === 'number' ? s.duration : undefined,
          suffix: typeof s.suffix === 'string' ? s.suffix : undefined,
          playCount: typeof s.playCount === 'number' ? s.playCount : undefined,
          genre: typeof s.genre === 'string' ? s.genre : undefined,
          played: typeof s.played === 'string' ? s.played : undefined,
          created: typeof s.created === 'string' ? s.created : undefined,
        }
        if (song.id && song.id.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(song.id)
          && typeof s.path === 'string' && s.path.length > 0 && s.path.length <= 4096) songPaths.set(song, s.path)
        songs.push(song)
      }
      // Show song counts even if one artist has many albums; percent only advances after artist completion.
      report({ phase: 'songs', processedArtists: i, totalArtists: artists.length, songsRead: songs.length })
    }
    report({ phase: 'songs', processedArtists: i + 1, totalArtists: artists.length, songsRead: songs.length })
  }
  return songs
}
