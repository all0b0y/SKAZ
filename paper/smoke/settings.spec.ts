import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixture';
import { openSettings } from './navigate';

const row = (page:Page,id:string) => page.locator('#set-body [data-row="'+id+'"]');
const body = (page:Page) => page.locator('#set-body');
const select = async (page:Page,id:string) => {
  const item = page.locator('#set-nav [data-v="'+id+'"]');
  await item.click();
  await expect(item).toHaveAttribute('aria-current','true');
  await expect(page.locator('.tb-crumb h1')).toHaveText(await item.locator('.t').innerText());
};
async function toggle(button:Locator, target?:boolean) {
  await expect(button).toBeEnabled();
  const current = (await button.getAttribute('aria-checked')) === 'true';
  const next = target ?? !current;
  if (current !== next) {await button.click();}
  await expect(button).toHaveAttribute('aria-checked', String(next));
  return current;
}
async function choose(page:Page, id:string, text:string) {
  const button = row(page,id).getByRole('radio',{name:text, exact:true});
  await button.click();
  await expect(button).toHaveAttribute('aria-checked','true');
}
async function cancel(page:Page) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button',{name:'Cancel'}).click();
  await expect(dialog).toHaveCount(0);
}

test.beforeEach(async ({page}) => {
  await openSettings(page);
  await expect(page.locator('#set-nav button')).toHaveCount(14);
});

test('Original sheet navigation, settings search, keyboard and result highlighting',async ({page})=>{
  for (const id of ['conn','models','rec','wiki','skills','me','storage','privacy','look','language','window','about','search','ai']) {
    await select(page,id);
    await expect(body(page).locator('.set-g').first()).toBeVisible();
  }
  const input = page.locator('#set-q');
  await input.fill('<em>an unmatched setting</em>');
  await expect(page.locator('#set-nav .set-none')).toContainText('<em>');
  await expect(page.locator('#set-nav em')).toHaveCount(0);
  await input.fill('microphone');
  await input.press('Enter');
  await expect(row(page,'mic')).toHaveAttribute('data-hl','');
  await input.press('Escape');
  await expect(page.locator('#set-nav button')).toHaveCount(14);
  await input.fill('humanizer');
  await page.locator('#set-nav [data-row=humanizer]').click();
  await expect(row(page,'humanizer')).toBeVisible();
});

test('Appearance and Window apply and survive navigation',async ({page})=>{
  await select(page,'look');
  const sw = row(page,'zoo-on').getByRole('switch');
  await toggle(sw,true);
  for (const id of ['pv-icons','theme','base','accent','text-size','density','motion','sounds','zoo-scene','zoo-size','zoo-count']) {
    const choices = row(page,id).getByRole('radio');
    await expect(choices.first()).toBeVisible();
    for (const option of await choices.all()) {
      await option.click();
      await expect(option).toHaveAttribute('aria-checked','true');
    }
  }
  await choose(page,'theme','Light');
  await expect(row(page,'motion').getByRole('radio',{name:'Off'})).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-motion','calm');
  const kinds = row(page,'zoo').locator('button');
  await expect(kinds).toHaveCount(6);
  for (const kind of await kinds.all()) {if (await kind.getAttribute('aria-pressed')==='true') {await kind.click();}}
  await expect(row(page,'zoo').locator('[aria-pressed=true]')).toHaveCount(1);
  await toggle(sw,false);
  await expect(kinds.first()).toBeDisabled();
  await toggle(sw,true);
  await select(page,'window');
  for (const id of ['glass','glass-field','win-restore','win-top']) {
    const button = row(page,id).getByRole('switch');
    await toggle(button,await toggle(button));
  }
  for (const name of ['Narrow','Medium','Wide']) {await choose(page,'measure',name);}
  await choose(page,'win-close','Quit');
  await choose(page,'win-close','Keep in the tray');
  await select(page,'look');
  await expect(row(page,'theme').getByRole('radio',{name:'Light'})).toHaveAttribute('aria-checked','true');
  await expect(row(page,'motion').getByRole('radio',{name:'Off'})).toBeChecked();
  await choose(page,'motion','Full');
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(page.locator('html')).toHaveAttribute('data-motion','calm');
  await expect(row(page,'motion').getByRole('radio',{name:'Full'})).toBeChecked();
  await page.emulateMedia({reducedMotion:'no-preference'});
  await expect(page.locator('html')).toHaveAttribute('data-motion','full');
  await expect(row(page,'zoo').locator('[aria-pressed=true]')).toHaveCount(1);
});

test('Agent discovery, defaults, budget and on-device links',async ({page})=>{
  await expect(page.getByRole('heading',{name:'Agents and accounts'})).toBeVisible();
  await expect(row(page,'account-matrix')).toHaveText('Who uses what');
  await expect(page.locator('.s51-avail')).toHaveCount(0);
  const popup = page.getByRole('dialog');
  const subscriptions = body(page).getByRole('region',{name:'Subscriptions'});
  await subscriptions.getByRole('button',{name:'ChatGPT'}).click();
  for (const name of ['Codex','OpenCode']) {
    await expect(popup.getByRole('button',{name:'Sign in for '+name})).toBeVisible();
  }
  await expect(popup.getByLabel('Key',{exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);
  await row(page,'account-add').getByRole('button').click();
  await expect(popup.getByRole('region',{name:'Subscriptions'}).getByRole('button',{name:'ChatGPT'})).toBeVisible();
  await expect(popup.getByRole('region',{name:'API keys'})).toBeVisible();
  await popup.getByLabel('Find a provider').fill('OpenRouter');
  await popup.getByRole('button',{name:'OpenRouter'}).click();
  await expect(popup.getByLabel('Key',{exact:true})).toHaveAttribute('type','password');
  await expect(popup.getByRole('button',{name:'Codex'})).toBeDisabled();
  for (const name of ['Hermes','OpenCode']) {
    await expect(popup.getByRole('button',{name})).toHaveAttribute('aria-pressed','false');
  }
  await expect(popup.getByRole('checkbox',{name:/wiki decisions/i})).not.toBeChecked();
  await expect(popup).toContainText('Encrypted in your SKAZ profile.');
  await popup.getByRole('button',{name:'OpenCode'}).click();
  await expect(popup.getByRole('button',{name:'OpenCode'})).toHaveAttribute('aria-pressed','true');
  await expect(popup.getByRole('button',{name:'Hermes'})).toHaveAttribute('aria-pressed','false');
  await cancel(page);
  await select(page,'models');
  for (const name of ['Hermes','OpenCode','Codex']) {await choose(page,'default-agent',name);}
  for (const name of ['30k','120k','240k','60k']) {await choose(page,'wiki-budget',name);}
  await row(page,'decisions').getByRole('radio',{name:'OpenRouter'}).click();
  await expect(page.getByRole('dialog').getByRole('button',{name:'Allow'})).toBeDisabled();
  await cancel(page);
  await row(page,'decisions').getByRole('radio',{name:'This computer'}).click();
  await cancel(page);
  await choose(page,'decisions','Wiki model');
  await choose(page,'recognition-check','Agent');
  await choose(page,'recognition-check','Off');
  await row(page,'wiki-model').locator('.dd50').click();
  await expect(page.getByRole('option').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await row(page,'picker-models').getByRole('button').click();
  await expect(row(page,'pv-hide')).toHaveAttribute('data-hl','');
  await expect(popup.getByLabel('Find a model or a provider')).toBeVisible();
  await page.keyboard.press('/');
  const search = page.locator('#s51-q');
  await expect(search).toBeFocused();
  await search.fill('no-such-model-627922');
  await expect(page.locator('#s51-pvs')).toContainText('No model or provider');
  await popup.getByRole('button',{name:'Done'}).click();
  await select(page,'conn');
  await expect(row(page,'local-whisper')).toBeVisible();
  await expect(row(page,'local-decisions')).toBeVisible();
  await row(page,'prov-ollama').getByRole('button').click();
  await expect(row(page,'pv-ollama')).toHaveAttribute('data-hl','');
  await popup.getByRole('button',{name:'Done'}).click();
  await select(page,'models');
  await expect(row(page,'wiki-budget').getByRole('radio',{name:'60k'})).toHaveAttribute('aria-checked','true');
});

test('Language, local speech and explicit cloud permission',async ({page})=>{
  await select(page,'language');
  for (const id of ['answer-language','wiki-language']) {
    const button = row(page,id).locator('.dd50');
    await button.click();
    await page.getByRole('listbox').getByRole('textbox').fill('Deutsch');
    await page.getByRole('option',{name:/Deutsch/}).click();
    await expect(button).toHaveText('Deutsch');
  }
  const speech = row(page,'speech-languages');
  const input = speech.getByRole('textbox');
  for (const code of ['en','fr']) {
    await input.fill(code);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await expect(input).toBeEditable();
  }
  await speech.getByRole('button',{name:'Remove French'}).click();
  await expect(speech).not.toContainText('French');
  // A rejected removal must leave the settings sheet usable.
  await speech.getByRole('button',{name:'Remove English'}).click();
  await expect(page.getByRole('alert')).toContainText('Keep at least one speech language.');
  await expect(speech.getByRole('button',{name:'Remove English'})).toBeEnabled();
  await expect(input).toBeEditable();
  const translation = row(page,'translate-default').locator('.dd50');
  await translation.click();
  await page.getByRole('option',{name:/Deutsch/}).click();
  await expect(translation).toHaveText('Deutsch');
  await translation.click();
  await page.getByRole('option',{name:'Off'}).click();
  await expect(translation).toHaveText('Off');
  await row(page,'date-format').locator('.dd50').click();
  await page.getByRole('option',{name:/2026-03-12/}).click();
  await select(page,'rec');
  await row(page,'mic').locator('.dd50').click();
  await page.getByRole('option',{name:'System default'}).click();
  await choose(page,'asr-service','This computer');
  const consent = row(page,'soniox-consent').getByRole('switch');
  await toggle(consent,false);
  await consent.click();
  await cancel(page);
  await expect(consent).toHaveAttribute('aria-checked','false');
  await expect(row(page,'key-soniox').locator('input[type=password]')).toHaveValue('');
  await select(page,'language');
  await expect(row(page,'answer-language').locator('.dd50')).toHaveText('Deutsch');
  await expect(row(page,'date-format')).toContainText('2026-03-12');
});

test('Wiki defaults, daily card limit, legend and search filters',async ({page})=>{
  await select(page,'wiki');
  for (const id of ['auto-files','auto-text','auto-fix','bg-links']) {
    const button = row(page,id).getByRole('switch');
    await toggle(button,await toggle(button));
  }
  const cards = page.locator('#set-cards');
  await expect(cards).toHaveText(/^\d+$/);
  const old = Number(await cards.textContent());
  await row(page,'study-new').getByRole('button',{name:'More'}).click();
  await expect(cards).toHaveText(String(old+5));
  await row(page,'study-new').getByRole('button',{name:'Fewer'}).click();
  await expect(cards).toHaveText(String(old));
  await row(page,'wiki-terms').getByRole('button').click();
  await expect(page.getByRole('dialog')).toContainText('Disputed');
  await page.keyboard.press('Escape');
  await select(page,'search');
  await toggle(row(page,'search-beta').getByRole('switch'),true);
  for (const id of ['search-never','search-only','search-prefer']) {
    const input = row(page,id).getByRole('textbox');
    await expect(input).toBeEditable();
    await input.fill('not a host');
    await input.press('Enter');
    await expect(input).toBeEditable();
    await expect(input).toHaveValue('not a host');
    await input.fill('example.org');
    await input.press('Enter');
    const remove = row(page,id).getByRole('button',{name:'Remove example.org'});
    await remove.click();
    await expect(remove).toHaveCount(0);
  }
  await toggle(row(page,'search-beta').getByRole('switch'),false);
  await expect(row(page,'search-only').getByRole('textbox')).not.toBeEditable();
});

test('Tools never connect a source on cancel, built-in skill can be changed',async ({page})=>{
  await select(page,'skills');
  await body(page).getByRole('button',{name:'Add MCP'}).click();
  await cancel(page);
  await body(page).getByRole('tab',{name:/Skills/}).click();
  await body(page).getByRole('button',{name:'Add skill'}).click();
  await cancel(page);
  await row(page,'humanizer').getByRole('button',{name:'Details'}).click();
  await expect(body(page).locator('.s51-tool__d')).toContainText('Quotes');
  const skill = row(page,'humanizer').getByRole('switch');
  await toggle(skill,await toggle(skill));
});

test('ME Graph user facts, revision history, forget and erase confirmation',async ({page})=>{
  await select(page,'me');
  await toggle(row(page,'me-enabled').getByRole('switch'),true);
  for (const name of ['Learn from Study','Learn from Chat','Use personal facts']) {
    const control = body(page).getByRole('switch',{name});
    await toggle(control,await toggle(control));
  }
  const action = (name:string) => body(page).getByRole('button',{name,exact:true}).click();
  const entry = body(page).locator('.s51-me__l').filter({hasText:'I study'});
  await action('Add');
  await page.getByLabel('New entry').fill('I study biology.');
  await page.getByLabel('Area',{exact:true}).selectOption('practice');
  await action('Save');
  await entry.click();
  await action('Edit');
  await page.getByLabel('Edit entry').fill('I study genetics.');
  await action('Save');
  await expect(entry).toContainText('genetics');
  await entry.click();
  await action('History');
  await expect(page.locator('.s51-me__h')).toContainText('biology');
  await action('Back');
  await action('Forget…');
  await action('Forget');
  await expect(entry).toHaveCount(0);
  await action('Erase…');
  await cancel(page);
});

test('Native storage pickers cancel, privacy flows and release info',async ({page})=>{
  await select(page,'storage');
  const path = row(page,'lib-folder').locator('.set-path');
  await expect(path).toHaveText(/\S+/);
  const root = await path.innerText();
  for (const id of ['lib-folder','export']) {
    const button = row(page,id).getByRole('button');
    await button.click();
    await expect(button).toBeEnabled();
    await expect(path).toHaveText(root);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  await select(page,'privacy');
  await expect(body(page).locator('tbody tr').first()).toBeVisible();
  await expect(row(page,'p-agent').first()).toContainText('Codex');
  await expect(row(page,'p-soniox')).toContainText('Off');
  // The table is longer than the window: it fits in width and its last row is reached by scrolling.
  const table = body(page).getByRole('table');
  expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
    el.getBoundingClientRect().right <= document.documentElement.clientWidth)).toBe(true);
  const last = table.locator('tbody tr').last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ratio:0.9});
  await select(page,'about');
  await expect(row(page,'version').locator('.set-v')).toHaveText(/\d+\.\d+/);
  const canvas = page.locator('.set-about__art canvas');
  await expect(canvas).toBeVisible();
  expect(await canvas.evaluate(el=>el.clientWidth===el.parentElement?.clientWidth)).toBe(true);
});
