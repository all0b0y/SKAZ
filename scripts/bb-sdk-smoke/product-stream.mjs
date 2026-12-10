import assert from 'node:assert/strict';

export const streamLead = 'Checking the selected fragment.';

export async function observeRendererStream(page, word) {
  await page.evaluate(({ marker, leadText }) => {
    const frames = [];
    let start;
    let last = '';
    const capture = () => {
      if (start === undefined) { return; }
      const chat = document.querySelector('[aria-label="Chat"][data-pane="center"]');
      const bubbles = Array.from(chat?.querySelectorAll('article.kb-msg--assistant[data-message-id]') ?? []);
      const anchors = chat?.querySelectorAll('nav[aria-label="Answers in this chat"] button').length ?? 0;
      const bubble = bubbles[0];
      const body = bubble?.querySelector('.kb-msg__body');
      const prose = Array.from(body?.querySelectorAll('p') ?? []).filter((line) => !line.closest('[data-bb-tool-call]'));
      const content = prose.map((line) => line.textContent).join('\n');
      const state = {
        bubbles: bubbles.length, anchors, id: bubble?.dataset.messageId ?? null, state: bubble?.dataset.state ?? null,
        lead: content.includes(leadText), tools: body?.querySelectorAll('[data-bb-tool-call]').length ?? 0,
        final: content.includes(marker), characters: content.length,
      };
      const key = JSON.stringify(state);
      if (key === last) { return; }
      last = key;
      const now = performance.now();
      frames.push({ atMs: Math.round(now - start), epochMs: Math.round(performance.timeOrigin + now), ...state });
    };
    const click = (event) => {
      if (start === undefined && typeof event.target?.closest === 'function' && event.target.closest('button[aria-label="Send"]')) {
        start = performance.now();
        capture();
      }
    };
    document.addEventListener('click', click, true);
    const observer = new MutationObserver(capture);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    window.__skazProductStream = {
      frames,
      stop() {
        observer.disconnect();
        document.removeEventListener('click', click, true);
        return frames;
      },
    };
  }, { marker: word, leadText: streamLead });
}

export async function streamFrames(page, stop = false) {
  return await page.evaluate((finish) => {
    const trace = window.__skazProductStream;
    return finish ? trace?.stop() ?? [] : trace?.frames ?? [];
  }, stop);
}

export function assertOneStreamingBubble(frames, id, answerDeltas) {
  assert.ok(frames.every(({ bubbles, anchors }) => bubbles <= 1 && anchors <= 1), 'A single native turn showed multiple bubbles or anchors');
  const displayed = frames.filter(({ bubbles }) => bubbles === 1);
  assert.ok(displayed.every((frame) => frame.id === id), 'The live answer was replaced by a different message ID');
  const final = displayed.findIndex((frame) => frame.final && frame.state === 'done');
  assert.ok(final > 0, 'The final answer did not follow a visible intermediate frame');
  const live = displayed.slice(0, final).filter(({ state }) => state === 'streaming');
  const lead = live.findIndex((frame) => frame.lead && !frame.final);
  const tool = live.findIndex((frame) => frame.tools > 0 && !frame.final);
  const textGrew = live.some((frame, index) => index > 0 && frame.characters > live[index - 1].characters && frame.tools === live[index - 1].tools);
  const leadBeforeTool = lead >= 0 && tool > lead;
  const leadLength = live[lead]?.characters ?? 0;
  const finalTextDuringStream = live.some((frame, index) => index > lead && frame.tools > 0 && frame.characters > leadLength);
  if (lead >= 0 && answerDeltas?.chunks > 1 && answerDeltas.durationMs >= 100) {
    assert.ok(finalTextDuringStream, 'Native final-text deltas arrived over time but the renderer withheld the prose until done');
  }
  assert.ok(leadBeforeTool || textGrew, 'The UI had no visible stream progression before the completed answer');
  assert.ok(displayed.some((frame) => frame.final && frame.tools > 0 && frame.anchors === 1), 'Missing the retained tool and single anchor');
  return { frameCount: frames.length, leadBeforeTool, textGrew, finalTextDuringStream, oneStableBubble: true };
}
