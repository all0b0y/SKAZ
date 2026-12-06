import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServices, KbServicesProvider } from '../state/context';
import { createFakeBridge } from '../test/fakeBridge';
import { ToolsSettings } from './ToolsSettings';

const dialogMethods = {
  showModal: Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal'),
  close: Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close'),
};
beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});
afterEach(() => {
  for (const [name, descriptor] of Object.entries(dialogMethods)) {
    if (descriptor) { Object.defineProperty(HTMLDialogElement.prototype, name, descriptor); }
    else { Reflect.deleteProperty(HTMLDialogElement.prototype, name); }
  }
  vi.restoreAllMocks();
});

it.each([false, true])('grants selected materials, chat management only by opt-in (%s)', async control => {
  const user = userEvent.setup();
  const fake = createFakeBridge();
  const fallback = fake.requestMock.getMockImplementation();
  const url = 'http://127.0.0.1:32103/kb/mcp';
  const grant = { id: 'mcp-client-83', name: 'Terminal', material_ids: ['mat-2'], available: true, chat_control: control };
  let active = false;
  fake.requestMock.mockImplementation(async request => {
    if (request.path === '/kb/settings/mcp-clients' && request.method === 'GET') {
      return { ok: true, status: 200, data: { clients: active ? [grant] : [], url, library_id: 'lib-fixture' } };
    }
    if (request.path === '/kb/materials' && request.method === 'GET') {
      return { ok: true, status: 200, data: [
        { id: 'mat-1', title: 'Closed lecture', created_at: '2026-12-01' },
        { id: 'mat-2', title: 'Allowed lecture', created_at: '2026-12-01' },
      ] };
    }
    if (request.path === '/kb/settings/mcp-clients' && request.method === 'POST') {
      expect(request.body).toEqual({ name: 'Terminal', library_id: 'lib-fixture', material_ids: ['mat-2'], chat_control: control });
      active = true;
      return { ok: true, status: 201, data: { ...grant, url, token: 'fixture-only-token' } };
    }
    if (request.path === '/kb/settings/mcp-clients/mcp-client-83' && request.method === 'DELETE') {
      active = false;
      return { ok: true, status: 204, data: null };
    }
    if (fallback) { return fallback(request); }
    throw new Error('Unrouted test request');
  });
  const copy = vi.spyOn(navigator.clipboard, 'writeText');
  const services = createServices(fake.bridge, localStorage, { capture: null });
  render(<KbServicesProvider services={services}><ToolsSettings humanizerDetails={null} /></KbServicesProvider>);
  await user.click(screen.getByRole('button', { name: 'External MCP clients' }));
  await user.click(await screen.findByRole('button', { name: 'Add client' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Grant MCP access' }));
  const manage = dialog.getByRole('checkbox', { name: 'Manage separate client chats' });
  expect(manage).not.toBeChecked();
  if (control) { await user.click(manage); }
  const submit = dialog.getByRole('button', { name: control ? 'Grant read and chat access' : 'Grant read access' });
  await user.type(dialog.getByLabelText('Client name'), 'Terminal');
  expect(submit).toBeDisabled();
  await user.click(await dialog.findByRole('checkbox', { name: 'Allowed lecture' }));
  await user.click(submit);
  const credentials = within(await screen.findByRole('dialog', { name: 'Connect MCP client' }));
  const token = credentials.getByLabelText('Bearer token');
  expect(token).toHaveValue('fixture-only-token');
  expect(copy).not.toHaveBeenCalled();
  await user.click(credentials.getByRole('button', { name: 'Copy token' }));
  expect(copy).toHaveBeenCalledWith('fixture-only-token');
  await user.click(credentials.getByRole('button', { name: 'Done' }));
  expect(screen.queryByLabelText('Bearer token')).not.toBeInTheDocument();
  expect(screen.getByText(control ? 'Read and chat access · 1 selected material' : 'Read access · 1 selected material')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Revoke Terminal' }));
  expect(await screen.findByText('No clients have access.')).toBeInTheDocument();
});
