// Неполные подделки больших интерфейсов: приведение типа живёт здесь, а не в каждом тесте.
/** The test gives only the parts that the code under test reads. */
export function fake<T>(parts: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only cast of these tests
  return parts as T;
}

type Page = { body: { innerHTML: string } };
/** A page for the snapshot script that the browser runs inside a site. */
export function pageOf(html: string): Page {
  const { document } = fake<{ document: { implementation: { createHTMLDocument(title: string): Page } } }>(globalThis);
  const page = document.implementation.createHTMLDocument('Sample');
  page.body.innerHTML = html;
  return page;
}
