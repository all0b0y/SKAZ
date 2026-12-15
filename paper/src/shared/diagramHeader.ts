// A provider may omit or misname the language. Only the header of the fence counts.
const header = /^(?:(?:flowchart|graph)(?:\s+(?:TD|TB|RL|BT|LR))?|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram(?:-v2)?|C4(?:Context|Container|Component|Dynamic|Deployment)?|usecase-beta|xychart(?:-beta)?(?:\s+horizontal)?|pie(?:\s+(?:showData|title)\b[^\n]*)?)[ \t]*(?:;|\r?\n|$)/i;

export function diagramFence(label: string | undefined, source: string) {
  return /^mermaid(?:\s|$)/i.test(label?.trim() ?? '') || header.test(source.trimStart())
}
