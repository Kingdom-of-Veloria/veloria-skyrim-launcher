const BACKEND_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SKYMP_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface TrustedCellDefinition {
  readonly skyMpWorldInstance: string;
  readonly skyMpCellReference: string;
  readonly backendZoneKey: string;
  readonly backendCellKey: string;
  readonly mutableObjects: Readonly<Record<string, readonly string[]>>;
}

function trustedDefinition(definition: TrustedCellDefinition): TrustedCellDefinition {
  if (!SKYMP_REFERENCE.test(definition.skyMpWorldInstance)
    || !SKYMP_REFERENCE.test(definition.skyMpCellReference)
    || !BACKEND_KEY.test(definition.backendZoneKey)
    || !BACKEND_KEY.test(definition.backendCellKey)) throw new Error("world_cell_catalog_invalid");
  const mutableObjects: Record<string, readonly string[]> = {};
  for (const [objectKey, states] of Object.entries(definition.mutableObjects)) {
    if (!BACKEND_KEY.test(objectKey) || !Array.isArray(states) || states.length === 0
      || new Set(states).size !== states.length || states.some((state) => !BACKEND_KEY.test(state))) {
      throw new Error("world_cell_catalog_invalid");
    }
    mutableObjects[objectKey] = Object.freeze([...states]);
  }
  return Object.freeze({ ...definition, mutableObjects: Object.freeze(mutableObjects) });
}

export class TrustedWorldCellCatalog {
  readonly #definitions = new Map<string, TrustedCellDefinition>();

  constructor(definitions: readonly TrustedCellDefinition[]) {
    for (const candidate of definitions) {
      const definition = trustedDefinition(candidate);
      const key = `${definition.skyMpWorldInstance}\u0000${definition.skyMpCellReference}`;
      if (this.#definitions.has(key)) throw new Error("world_cell_catalog_duplicate");
      this.#definitions.set(key, definition);
    }
  }

  resolve(skyMpWorldInstance: string, skyMpCellReference: string): TrustedCellDefinition | undefined {
    return this.#definitions.get(`${skyMpWorldInstance}\u0000${skyMpCellReference}`);
  }
}
