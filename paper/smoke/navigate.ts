import type { Page } from 'playwright';

// Where the r057 sidebar keeps what several specs need.
/** Settings belong to the library's menu at the foot of the sidebar. */
export async function openSettings(page: Page) {
  await page.locator('.sb-vault').click();
  await page.getByRole('menu', { name: 'Library' }).locator('[data-rail=settings]').click();
}
export const newChat = (page: Page) => page.locator('.kb-sb__top .sb-new').click();
/** The panel shows the newest chats. The whole history and its search open on request. */
export const showAllChats = (page: Page) => page.getByRole('button', { name: 'All chats' }).click();
/** The list of papers that chats found, beside the topics of Explore. */
export async function openFoundByChats(page: Page) {
  await page.locator('[data-rail=explore]').click();
  await page.locator('.sd-list').getByRole('button', { name: 'Found by chats' }).click();
}

/** An item of the chat's own menu, at its top right corner. */
export async function chatMenu(page: Page, item: 'Chat overview' | 'Find in chat' | 'Export' | 'Rename') {
  await page.locator('.ch-head').getByLabel('More').click()
  await page.getByRole('menu', { name: 'Chat actions' }).getByText(item, { exact: true }).click()
}
