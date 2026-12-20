import { drawingById, drawings } from '../../../shared'
import type { Drawing } from '../../../shared'
import type { PracticeSource, SavedPracticeSession, UploadedImage } from '../../practiceStorageModel'
import { blankDrawingId, blankDrawingName, blankDrawingTheme, isBlankSource } from './blankPage'
import { isPaperCopySource } from './paperCopyIdentity'

export const practiceImageFolder = 'tracebuddy-uploads'
// Photos of paper drawings live apart from the uploads: the 1.x startup sweep deletes any file in
// tracebuddy-uploads that a source photo or sticker doesn't use, and it doesn't know about paper photos.
export const keepsakeImageFolder = 'tracebuddy-keepsakes'
export const drawingImageFolders = [practiceImageFolder, keepsakeImageFolder] as const
export const photoDrawingName = 'My photo'

export function drawingTitle({ source, title, paperPhoto }: Pick<SavedPracticeSession, 'source' | 'title' | 'paperPhoto'>) {
  // A paper keepsake of a photo is titled "My photo (on paper)" when it is made.
  // A decorated copy of a paper keepsake keeps its own title too.
  if (source.kind !== 'upload' || paperPhoto || isPaperCopySource(source)) return title
  const copySuffix = /(?: copy)+$/.exec(title)?.[0] ?? ''
  return photoDrawingName + copySuffix
}

export function rebasePracticeImageUri(uri: string, documentDirectory: string | null) {
  if (!documentDirectory || !uri.startsWith('file://')) return uri
  const match = new RegExp(`/Documents/(${drawingImageFolders.join('|')})/([a-zA-Z0-9][a-zA-Z0-9._-]*)$`).exec(uri)
  // The v2 format stores an absolute URI. An app update can move the sandbox
  // while keeping these files in the same path relative to Documents.
  return match ? `${documentDirectory}${match[1]}/${match[2]}` : uri
}

/** A stored drawing photo's place under Documents, the same after an app update. Null for anything else. */
export function drawingImagePath(uri: string, documentDirectory: string | null) {
  if (!documentDirectory) return null
  const resolved = rebasePracticeImageUri(uri, documentDirectory)
  if (!resolved.startsWith(documentDirectory)) return null
  const path = resolved.slice(documentDirectory.length)
  return new RegExp(`^(?:${drawingImageFolders.join('|')})/[a-zA-Z0-9][a-zA-Z0-9._-]*$`).test(path) ? path : null
}

export function createPracticeSessionId() {
  return `work-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function makePracticeSource(drawing: Drawing, uploadedImage: UploadedImage | null): PracticeSource {
  if (uploadedImage) {
    return {
      kind: 'upload',
      drawingId: drawing.id,
      drawingName: uploadedImage.name,
      drawingTheme: 'Local image',
      drawingSvg: drawing.svg,
      uploadedImage,
    }
  }

  const isCustom = drawing.id.startsWith('custom-text-')
  return {
    kind: isCustom ? 'custom' : 'drawing',
    drawingId: drawing.id,
    drawingName: drawing.name,
    drawingTheme: drawing.theme,
    drawingSvg: drawing.svg,
  }
}

export function drawingFromPracticeSource(source: PracticeSource) {
  if (isBlankSource(source)) {
    return {
      drawing: {
        id: blankDrawingId,
        name: source.drawingName || blankDrawingName,
        theme: source.drawingTheme || blankDrawingTheme,
        category: 'starters' as const,
        difficulty: 'Starter' as const,
        svg: '',
      },
      uploadedImage: null,
    }
  }
  const libraryDrawing = drawingById(source.drawingId)
  const drawing = libraryDrawing ?? {
    id: source.drawingId,
    name: source.drawingName,
    theme: source.drawingTheme,
    category: 'letters' as const,
    difficulty: 'Starter' as const,
    svg: source.drawingSvg ?? drawings[0].svg,
  }

  return {
    drawing,
    uploadedImage: source.kind === 'upload' ? source.uploadedImage ?? null : null,
  }
}
