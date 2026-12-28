// Preload-safe boundary helper (no Node built-ins) so sandboxed preloads never pull `node:*` modules.

import type {
  ClipboardImageInput,
  ClipboardImageSelection,
  ClipboardImageValidation,
  MaterialIntakeBatch,
  NativeIntakeBridgeApi,
  NativeIntakeImagePreview,
  NativeIntakeImportRequest,
  PreloadNativeIntakeApi,
  RejectedMaterialSelection,
  TrustedMaterialSelection,
} from './contracts';
import type { JsonResponse } from '../../frontend/src/api/bridge';

export interface PreloadIntakeChannels {
  chooseMaterialFiles: string;
  droppedMaterialFiles: string;
  validateClipboardImage: string;
  importSelection?: string;
  imagePreview?: string;
}

const categories = ['text', 'pdf', 'docx', 'presentation', 'image', 'speech'];
const routes = ['document', 'image', 'speech'];
const sources = ['picker', 'drop', 'clipboard'];
const imageFormats = ['jpeg', 'png', 'webp', 'heic'];
const previewMimes = ['image/jpeg', 'image/png', 'image/webp'];

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf(value: unknown, choices: ReadonlyArray<string>): boolean {
  return typeof value === 'string' && choices.includes(value);
}

function isSelection(value: unknown): value is TrustedMaterialSelection {
  return isObject(value)
    && 'selectionId' in value && typeof value.selectionId === 'string'
    && 'path' in value && typeof value.path === 'string'
    && 'name' in value && typeof value.name === 'string'
    && 'ext' in value && typeof value.ext === 'string'
    && 'formatId' in value && typeof value.formatId === 'string'
    && 'mimeType' in value && typeof value.mimeType === 'string'
    && 'size' in value && typeof value.size === 'number'
    && 'category' in value && oneOf(value.category, categories)
    && 'route' in value && oneOf(value.route, routes)
    && 'source' in value && oneOf(value.source, sources)
    && 'nativePreviewable' in value && typeof value.nativePreviewable === 'boolean'
    && (!('sha256' in value) || value.sha256 === undefined || typeof value.sha256 === 'string');
}

function isRejection(value: unknown): value is RejectedMaterialSelection {
  return isObject(value)
    && 'name' in value && typeof value.name === 'string'
    && 'reason' in value && typeof value.reason === 'string'
    && 'source' in value && oneOf(value.source, sources);
}

function parseBatch(value: unknown): MaterialIntakeBatch {
  if (isObject(value) && 'accepted' in value && Array.isArray(value.accepted) && value.accepted.every(isSelection)
    && 'rejected' in value && Array.isArray(value.rejected) && value.rejected.every(isRejection)) {
    return { accepted: value.accepted, rejected: value.rejected };
  }
  throw new Error('Invalid material intake response');
}

function isClipboardSelection(value: unknown): value is ClipboardImageSelection {
  return isObject(value)
    && 'selectionId' in value && typeof value.selectionId === 'string'
    && 'name' in value && typeof value.name === 'string'
    && 'mimeType' in value && typeof value.mimeType === 'string'
    && 'size' in value && typeof value.size === 'number'
    && 'formatId' in value && oneOf(value.formatId, imageFormats)
    && 'source' in value && value.source === 'clipboard'
    && 'nativePreviewable' in value && typeof value.nativePreviewable === 'boolean';
}

function parseClipboard(value: unknown): ClipboardImageValidation {
  if (isObject(value) && 'ok' in value) {
    if (value.ok === false && 'reason' in value && typeof value.reason === 'string') { return { ok: false, reason: value.reason }; }
    if (value.ok === true && 'selection' in value && isClipboardSelection(value.selection)) {
      return { ok: true, selection: value.selection };
    }
  }
  throw new Error('Invalid clipboard image response');
}

function isPreview(value: unknown): value is NativeIntakeImagePreview {
  return isObject(value) && 'mimeType' in value && oneOf(value.mimeType, previewMimes)
    && 'bytes' in value && ArrayBuffer.isView(value.bytes)
    && Object.prototype.toString.call(value.bytes) === '[object Uint8Array]';
}

function isImportResponse(value: unknown): value is JsonResponse<unknown> {
  if (!isObject(value) || !('ok' in value) || !('status' in value) || typeof value.status !== 'number') { return false; }
  if (value.ok === true) { return 'data' in value; }
  return value.ok === false && 'detail' in value && typeof value.detail === 'string'
    && (!('code' in value) || value.code === undefined || typeof value.code === 'string');
}

function parseImport(value: unknown): JsonResponse<unknown> {
  if (isImportResponse(value)) { return value; }
  throw new Error('Invalid material import response');
}

function parsePreview(value: unknown): JsonResponse<NativeIntakeImagePreview> {
  const response = parseImport(value);
  if (!response.ok) { return response; }
  if (isPreview(response.data)) { return { ...response, data: response.data }; }
  throw new Error('Invalid material preview response');
}

export function createPreloadIntakeBoundary<Reply>(bridge: {
  getPathForFile: (file: File) => string;
  invoke: (channel: string, ...args: Array<unknown>) => Promise<Reply>;
  channels: PreloadIntakeChannels;
}): PreloadNativeIntakeApi {
  const base: PreloadNativeIntakeApi = {
    chooseMaterialFiles: () =>
      bridge.invoke(bridge.channels.chooseMaterialFiles).then(parseBatch),
    droppedMaterialFiles: (files) => {
      const paths: Array<string> = [];
      for (const file of files) {
        const path = bridge.getPathForFile(file);
        if (path) { paths.push(path); }
      }
      if (paths.length === 0) { return Promise.resolve({ accepted: [], rejected: [] }); }
      return bridge.invoke(bridge.channels.droppedMaterialFiles, paths).then(parseBatch);
    },
    validateClipboardImage: (input: ClipboardImageInput) =>
      bridge.invoke(bridge.channels.validateClipboardImage, {
        bytes: input.bytes,
        mimeType: input.mimeType,
        suggestedName: input.suggestedName,
      }).then(parseClipboard),
  };

  if (bridge.channels.importSelection && bridge.channels.imagePreview) {
    const importChannel = bridge.channels.importSelection;
    const previewChannel = bridge.channels.imagePreview;
    const full: NativeIntakeBridgeApi = {
      ...base,
      importSelection: (request: NativeIntakeImportRequest) => {
        const payload: NativeIntakeImportRequest = {
          selectionId: request.selectionId,
          folderId: request.folderId,
          title: request.title ?? null,
          toWiki: request.toWiki ?? null,
          language: request.language ?? null,
          translate: request.translate === true,
        };
        if (request.imageOcr === true) { payload.imageOcr = true; }
        return bridge.invoke(importChannel, payload).then(parseImport);
      },
      imagePreview: (selectionId: string) =>
        bridge.invoke(previewChannel, selectionId).then(parsePreview),
    };
    return full;
  }

  return base;
}
