import { elementOf } from './data';
import { PAPER_TOOLS, toolButtons } from './r053.js';
import type { Options } from './r053.js';

// Both the icon names and the labels here come exclusively from the supplied fixed tool definitions.
export function Tools<T extends string>({ tools, value, set }: { tools: Options<T>; value: T; set: (tool: T) => void }) {
  return <div className={Object.is(tools, PAPER_TOOLS) ? 'seg r50p__tools' : 'seg r50p__tools m52__tools'} role="radiogroup" aria-label="Tool"
    dangerouslySetInnerHTML={{ __html: toolButtons(tools, value) }} onClick={e => {
      const key = elementOf(e.target)?.closest('button')?.dataset.v;
      const option = tools.find(t => t[0] === key);
      if (option) {set(option[0]);}
    }} />;
}
