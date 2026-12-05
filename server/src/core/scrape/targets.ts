import { config, validScrapeTargetId } from '../config.js'
import { OrganizeDirectoryError, requireOrganizeTarget } from './organize.js'

/** The selected directory is resolved once at submission, rather than at completion. */
export interface FrozenScrapeTarget {
  id: string | null
  dir: string
}

export class ScrapeTargetIdError extends Error {
  readonly statusCode = 400
}

export async function snapshotScrapeTarget(selection: unknown): Promise<FrozenScrapeTarget | null> {
  if (selection === '') return null
  const settings = config.scrape
  if (selection !== undefined) {
    const target = validScrapeTargetId(selection) ? settings.targetDirs?.find(({ id }) => id === selection) : undefined
    if (!target) throw new ScrapeTargetIdError('未知的整理目录 ID')
    if (!settings.enabled) throw new OrganizeDirectoryError('刮削整理未启用，请先在设置中启用')
    return { id: target.id, dir: await requireOrganizeTarget(target.dir) }
  }
  if (!settings.enabled || !settings.autoOnDownload) return null
  const target = settings.targetDirs?.find(({ id }) => id === settings.defaultTargetId)
  const dir = target?.dir || settings.targetDir
  // Old clients may omit a selection even when no directory has been configured.
  return dir ? { id: target?.id ?? null, dir: await requireOrganizeTarget(dir) } : null
}

/** undefined = pre-feature task; null = new task deliberately without auto-organization. */
export function readScrapeTargetSnapshot(musicInfo: string): FrozenScrapeTarget | null | undefined {
  return (JSON.parse(musicInfo) as { scrapeTargetSnapshot?: FrozenScrapeTarget | null }).scrapeTargetSnapshot
}
