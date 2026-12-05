/** Move downloaded music into targetDir/artist/album without overwriting another file. */
import fs from 'node:fs'
import path from 'node:path'
import { config, resolveMusicSubdirectory, resolveFileInDirectory } from '../config.js'

export class OrganizeDirectoryError extends Error {
  readonly statusCode = 409
}

export function defaultOrganizeDirectory(settings = config.scrape): string {
  return settings.targetDirs?.find(({ id }) => id === settings.defaultTargetId)?.dir || settings.targetDir
}

/** Validate a configured default or an already frozen target; never pass request paths here. */
export async function requireOrganizeTarget(configuredDir = defaultOrganizeDirectory()): Promise<string> {
  if (!configuredDir.trim()) throw new OrganizeDirectoryError('未配置刮削整理目录，请先在设置中配置')
  try {
    return await resolveMusicSubdirectory(configuredDir)
  } catch {
    throw new OrganizeDirectoryError('刮削整理目录不可用，请检查设置')
  }
}

export function safeDirName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'Unknown' : cleaned
}

export function buildTargetPath(filePath: string, name: string, singer: string, album: string, targetDir: string): string {
  const artist = safeDirName(singer)
  const ext = path.extname(filePath) || '.mp3'
  return path.join(targetDir, artist, safeDirName(album), `${safeDirName(name)} - ${artist}${ext}`)
}

export async function resolveOrganizeSource(filePath: string): Promise<string> {
  if (!config.download.dir) throw new OrganizeDirectoryError('未配置下载目录，无法定位待整理文件')
  return resolveFileInDirectory(config.download.dir, filePath)
}

export async function organizeFile(
  filePath: string,
  name: string,
  singer: string,
  album: string,
  targetDir: string,
): Promise<{ targetPath: string; targetDir: string }> {
  const source = await resolveOrganizeSource(filePath)
  const sourceDir = config.download.dir
  const target = await requireOrganizeTarget(targetDir)
  const parsed = path.parse(buildTargetPath(source, name, singer, album, target))
  const targetFileDir = await resolveMusicSubdirectory(parsed.dir, { create: true })

  for (let index = 0; ; index++) {
    const filename = `${parsed.name}${index ? `_${index}` : ''}${parsed.ext}`
    const targetPath = await resolveFileInDirectory(target, path.join(targetFileDir, filename), { mustExist: false })
    await resolveFileInDirectory(sourceDir, source)
    if (sourceDir !== config.download.dir) {
      throw new OrganizeDirectoryError('下载目录设置已更改，请重试')
    }
    if (source === targetPath) return { targetPath, targetDir: targetFileDir }
    try {
      try {
        // Make the destination visible atomically without a check-then-overwrite race.
        await fs.promises.link(source, targetPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw err
        // A data mount may itself contain different filesystems. Do not overwrite on that path either.
        await fs.promises.copyFile(source, targetPath, fs.constants.COPYFILE_EXCL)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    await fs.promises.unlink(source)
    return { targetPath, targetDir: targetFileDir }
  }
}
