import * as core from '@actions/core'
import axios from 'axios'

import { createReadStream, statSync } from 'fs'
import { basename } from 'path'
import {
  BeginUploadResponse,
  ReUploadResponse,
  UploadedPart,
  UploadPart
} from './types.js'
import {
  deleteIfExists,
  resolveAssetId,
  getEnv,
  getUrl,
  loginToPortal,
  zipAsset,
  isBetaAsset,
  getFxManifestVersion,
  getChangelog,
  getAssetVersions,
  deleteAssetVersion
} from './utils.js'

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
export async function run(): Promise<void> {
  try {
    let assetId = core.getInput('assetId')
    let assetName = core.getInput('assetName')

    let zipPath = core.getInput('zipPath')
    const makeZip = core.getInput('makeZip').toLowerCase() === 'true'
    const skipUpload = core.getInput('skipUpload').toLowerCase() === 'true'
    const deleteOlderVersions =
      core.getInput('deleteOlderVersions').toLowerCase() === 'true'

    const maxRetries = parseInt(core.getInput('maxRetries'))

    if (isNaN(maxRetries)) {
      throw new Error('Invalid max retries. Must be a number.')
    }

    if (skipUpload) {
      await loginToPortal(maxRetries)
      core.info('Skipping upload...')
      return
    }

    const betaInput = core.getInput('beta').toLowerCase()
    let beta = false

    if (betaInput === 'true') {
      beta = true
    } else if (betaInput === 'false') {
      beta = false
    } else {
      beta = await isBetaAsset(zipPath)
    }

    const changelog = await getChangelog(zipPath)

    // No asset id or name provided, using the repository name
    if (!assetId && !assetName) {
      core.debug('No asset id or name provided, using repository name...')
      assetName = basename(getEnv('GITHUB_WORKSPACE'))
    }

    const version = await getFxManifestVersion(zipPath)

    const cookies = await loginToPortal(maxRetries)

    core.info('Redirected to CFX Portal. Uploading file ...')

    if (assetName) {
      assetId = await resolveAssetId(assetName, cookies)
    }

    zipPath = await getZipPath(assetName, zipPath, makeZip)
    const uploadedVersionId = await uploadZip(
      zipPath,
      assetId,
      cookies,
      beta,
      version,
      changelog
    )

    core.debug(`Uploaded version ID: ${uploadedVersionId}`)

    if (deleteOlderVersions) {
      core.info('Deleting older versions ...')
      let versions = await getAssetVersions(assetId, cookies)
      let assetVersionInfo = versions.find(v => v.id === uploadedVersionId)

      const start = Date.now()

      while (assetVersionInfo?.state !== 'active') {
        if (Date.now() - start >= 60000) {
          throw new Error(
            `Timed out waiting for version ${uploadedVersionId} to become active ` +
              `(last state: ${assetVersionInfo?.state ?? 'unknown'})`
          )
        }

        await new Promise(resolve => setTimeout(resolve, 1000))
        versions = await getAssetVersions(assetId, cookies)
        assetVersionInfo = versions.find(v => v.id === uploadedVersionId)
      }

      core.debug(`Versions: ${JSON.stringify(versions)}`)

      for (const v of versions) {
        core.debug(
          `Checking version ${v.id} against ${uploadedVersionId}, ${v.id !== uploadedVersionId}`
        )
        if (v.id !== uploadedVersionId) {
          await deleteAssetVersion(assetId, v.id, cookies)
        }
      }
    }
  } catch (error) {
    if (axios.isAxiosError(error)) {
      type ErrorData = {
        message?: string
        errors?: string
      }

      const status = error.response?.status
      const data = error.response?.data as ErrorData | undefined
      const message = error.message

      core.error(`API Request failed [${status}]: ${message}`)
      if (data) {
        core.error(`Response body: ${JSON.stringify(data, null, 2)}`)
      }

      core.setFailed(
        data?.message || data?.errors || message || 'Unknown error'
      )
    } else if (error instanceof Error) {
      core.setFailed(error.message)
    }
  }
}

/**
 * Retrieves the zipPath or creates a zip based on the provided parameters.
 * @param assetName - The name of the asset.
 * @param zipPath - The path to the zip file.
 * @param makeZip - Flag indicating whether to create a zip file.
 * @returns {Promise<string>} Resolves with the path to the zip file.
 * @throws If neither zipPath nor makeZip is provided, or if the pre-zip command fails.
 */
async function getZipPath(
  assetName: string,
  zipPath: string,
  makeZip: boolean
): Promise<string> {
  core.debug('Zip path: ' + JSON.stringify(zipPath))
  if (zipPath.length > 0) {
    core.debug('Using provided zip path.')
    return zipPath
  }

  if (!makeZip && zipPath.length == 0) {
    throw new Error(
      'Either zipPath or makeZip must be provided to upload a file.'
    )
  }

  core.info('Creating zip file ...')

  // Clean up github things before zipping
  deleteIfExists('.git/')
  deleteIfExists('.github/')
  deleteIfExists('.vscode/')

  return zipAsset(assetName)
}

/**
 * Starts the re-upload process by creating a new version of the asset.
 * @param zipPath
 * @param assetId
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @returns {Promise<[number, number]>} Resolves with the asset ID and the new version ID.
 * @throws If the re-upload fails due to errors in the response.
 */
async function startReupload(
  zipPath: string,
  assetId: string,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string
): Promise<[number, number]> {
  const originalFileName = basename(zipPath)

  core.info('Starting upload ...')

  core.debug(`Original file name: ${originalFileName}`)
  core.debug(`Beta: ${beta}`)
  core.debug(`Version: ${version}`)
  core.debug(`Changelog: ${changelog}`)

  const reUploadResponse = await axios.post<ReUploadResponse>(
    getUrl('REUPLOAD', { id: assetId }),
    {
      name: originalFileName,
      original_file_name: originalFileName,
      release_candidate: beta,
      version: version,
      changelog: changelog
    },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  if (reUploadResponse.data.errors) {
    core.debug(JSON.stringify(reUploadResponse.data.errors))
    throw new Error(
      'Failed to re-upload file. See debug logs for more information.'
    )
  }

  return [reUploadResponse.data.asset_id, reUploadResponse.data.version_id]
}

/**
 * Uploads a zip file to the specified asset. The portal decides how the file is
 * split and returns a presigned URL for each part.
 * @param zipPath
 * @param assetId
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @returns {Promise<number>} Resolves with the uploaded version ID when the upload is complete.
 * @throws If the upload fails at any stage.
 */
async function uploadZip(
  zipPath: string,
  assetId: string,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string
): Promise<number> {
  const [assetIdReupload, versionId] = await startReupload(
    zipPath,
    assetId,
    cookies,
    beta,
    version,
    changelog
  )

  const size = statSync(zipPath).size
  core.debug(`Total size: ${size}`)

  const beginResponse = await axios.post<BeginUploadResponse>(
    getUrl('BEGIN_UPLOAD', { id: assetIdReupload, version_id: versionId }),
    { size },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  const { parts } = beginResponse.data
  const uploadedParts: UploadedPart[] = []

  for (const part of parts) {
    uploadedParts.push(await uploadPart(zipPath, part))

    core.info(`Uploaded part ${uploadedParts.length}/${parts.length}`)
  }

  await finalizeUpload(assetIdReupload, versionId, uploadedParts, cookies)

  return versionId
}

/**
 * Uploads one part of the zip file to its presigned URL.
 * The portal cookies must not be sent, the URL points to the storage backend.
 * @param zipPath
 * @param part
 * @returns {Promise<UploadedPart>} Resolves with the part number and its ETag.
 * @throws If the storage backend does not return an ETag.
 */
async function uploadPart(
  zipPath: string,
  part: UploadPart
): Promise<UploadedPart> {
  const { part_number, url, byte_range_start, byte_range_end } = part

  const response = await axios.put(
    url,
    createReadStream(zipPath, {
      start: byte_range_start,
      end: byte_range_end - 1 // createReadStream's end is inclusive
    }),
    {
      headers: {
        'Content-Length': byte_range_end - byte_range_start,
        'Content-Type': false // The presigned URL expects no content type
      },
      maxBodyLength: Infinity,
      maxRedirects: 0 // Following redirects would buffer the whole part
    }
  )

  const etag = response.headers.etag as string | undefined

  if (!etag) {
    throw new Error(`Failed to upload part ${part_number}: no ETag returned.`)
  }

  return { part_number, etag }
}

/**
 * Completes the upload process.
 * @param assetId
 * @param versionId
 * @param uploadedParts
 * @param cookies
 * @returns {Promise<void>} Resolves when the upload is complete.
 */
async function finalizeUpload(
  assetId: number,
  versionId: number,
  uploadedParts: UploadedPart[],
  cookies: string
): Promise<void> {
  await axios.post(
    getUrl('FINALIZE_UPLOAD', { id: assetId, version_id: versionId }),
    { uploaded_parts: uploadedParts },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  core.info('Upload completed.')
}
