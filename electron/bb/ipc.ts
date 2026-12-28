import { ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type { KbExportItemsResult } from '../../frontend/src/api/kb/types.gen';
import type { BbStatus } from '../../frontend/src/api/bb';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbProviderRequest, BbProviderResult } from '../../frontend/src/api/bbProviders';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../../frontend/src/api/bbCapabilities';
import { isBbChatRequest } from './chatPolicy';
import { isBbProviderRequest } from '../../frontend/src/api/bbProviders';
import { parseBbCapabilityRequest } from './interactions';
import { CHANNELS } from '../channels';
import { BbBackendError } from './backend';
import { isTrustedFrame } from '../ipcSender';

interface BbServices {
  warmup(): Promise<void>;
  exportItems(input: unknown): Promise<KbExportItemsResult>;
  watch(chatId: string | null, seen?: number): Promise<void>;
  status(): BbStatus;
  chat(request: BbChatRequest): Promise<BbChatResponse>;
  provider(request: BbProviderRequest): Promise<BbProviderResult>;
  capability(request: BbCapabilityRequest): Promise<BbCapabilityResponse>;
}

export function registerBbIpc(expectedId: () => number | null, services: BbServices): void {
  function checkFrame(event: IpcMainInvokeEvent): void {
    if (!isTrustedFrame({ senderId: event.sender.id, expectedId: expectedId(), isMainFrame: event.senderFrame?.parent === null })) {
      throw new Error('Untrusted SKAZ window.');
    }
  }
  ipcMain.handle(CHANNELS.bbExportItems, (event, request: unknown) => {
    checkFrame(event);
    return services.exportItems(request);
  });
  ipcMain.handle(CHANNELS.bbWatch, (event, id: unknown, seen?: unknown) => {
    checkFrame(event);
    if (id !== null && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id))) {
      throw new Error('Invalid chat identity.');
    }
    if (seen !== undefined && (typeof seen !== 'number' || !Number.isSafeInteger(seen) || seen < 0)) {
      throw new Error('Invalid chat cursor.');
    }
    return services.watch(id, seen);
  });
  ipcMain.handle(CHANNELS.bbWarmup, (event) => {
    checkFrame(event);
    return services.warmup();
  });
  ipcMain.handle(CHANNELS.bbStatus, (event) => {
    checkFrame(event);
    return services.status();
  });
  ipcMain.handle(CHANNELS.bbChat, (event, request: unknown) => {
    checkFrame(event);
    if (!isBbChatRequest(request)) { throw new Error('Invalid chat request.'); }
    return services.chat(request);
  });
  ipcMain.handle(CHANNELS.bbProvider, (event, request: unknown) => {
    checkFrame(event);
    if (!isBbProviderRequest(request)) { throw new Error('Invalid provider request.'); }
    return services.provider(request);
  });
  ipcMain.handle(CHANNELS.bbCapability, (event, request: unknown) => {
    checkFrame(event);
    const parsed = parseBbCapabilityRequest(request);
    if (!parsed) { throw new Error('Invalid chat action.'); }
    return services.capability(parsed).catch((error: unknown) => {
      // Do not send an expected refusal through Electron's exception logger.
      if (parsed.op === 'product.undo' && error instanceof BbBackendError && error.undoMessage) {
        return { undoMessage: error.undoMessage };
      }
      throw error;
    });
  });
}
