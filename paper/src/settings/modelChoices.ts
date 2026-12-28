import type { KbStudyAgent } from '../types';
import type { Choice, Group } from './controls';
import { engineNames, names } from './providers';
import type { Provider } from './providers';

// One list of agents' models for every setting that picks one: wiki, decisions, Study.
const selectedEffort = (engine?: string|null, effort?: string|null) =>
  engine === 'opencode' && effort === 'default' ? null : effort || null;
export const choiceKey = (engine?: string|null, model?: string|null, effort?: string|null) =>
  JSON.stringify([engine || null, model || null, selectedEffort(engine, effort)]);

export type ModelPick = {engine: KbStudyAgent['engine']; model: string | null; effort: string | null};
export function modelChoices(providers: Array<Provider>) {
  const choices = new Map<string,ModelPick>();
  const groups: Array<Group> = [];
  for (const engine of engineNames) {
    const options: Array<Choice> = [];
    const key = choiceKey(engine);
    choices.set(key, {engine, model:null, effort:null});
    options.push([key, names[engine] + ' · Default']);
    for (const provider of providers) {
      for (const model of provider.models) {
        if (!model.visible || model.engine !== engine) {continue;}
        for (const effort of model.reasoning.length ? model.reasoning : [null]) {
          const id = choiceKey(engine, model.id, effort);
          choices.set(id, {engine, model:model.id, effort:selectedEffort(engine,effort)});
          options.push([id, (model.displayName || model.id) + (effort ? ' · ' + effort : ''), provider.name]);
        }
      }
    }
    groups.push([names[engine], options]);
  }
  return {groups, choices};
}
