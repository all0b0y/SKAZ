// Неполные подделки больших интерфейсов: приведение типа живёт здесь, а не в каждом тесте.
/** The test gives only the parts that the code under test reads. */
export function fake<T>(parts: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only cast of these tests
  return parts as T
}
