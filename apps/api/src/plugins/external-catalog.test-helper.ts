const number = { type: "number", minimum: 0, maximum: 100 };
const text = { type: "string", minBytes: 1, maxBytes: 64 };
const positive = { type: "number", integer: true, minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const schema = (properties: object) => ({ type: "object", properties, required: Object.keys(properties) });

export function ownerConnection(pin: string, port: number, options: { snapshot?: object; command?: object } = {}) {
  const properties = { protocolVersion: number, stateVersion: number, schemaVersion: number, epoch: number, revision: number,
    sdkApiVersion: number, kind: text, direction: text, channel: text, payload: options.snapshot ?? number };
  const { revision: _, ...common } = properties;
  const { protocolVersion, stateVersion, ...view } = properties;
  const control = { kind: text, protocolVersion, stateVersion, nonce: text, attempt: positive };
  const { revision: _revision, ...envelope } = view;
  const input = { ...envelope, payload: options.command ?? { type: "null" }, expectedRevision: number, commandId: text, name: text };
  const result = schema({ ...properties, status: text, commandId: text });
  const resultSchema = { ...result, properties: { ...result.properties, reason: text } };
  const cut = { nonce: text, protocolVersion, stateVersion, snapshot: schema(view), connection: text,
    pending: { type: "array", items: text, minItems: 0, maxItems: 16 } };
  const recovery = {
    request: { ...schema(control), properties: { ...control, commandId: text } },
    response: { ...schema(cut), properties: { ...cut, settled: schema({ commandId: text, digest: text }),
      decision: schema({ actor: text, keyExpiresAtMs: positive, command: schema(input), result: resultSchema }) } }
  };
  const entry = { catalogId: "model", protocolVersion: 2, addresses: [pin], secretRef: "model.key",
    url: `https://model.example.test:${port}/state`, timeoutMs: 500, maxBytes: 4096,
    methods: [{ method: "GET", response: schema(properties) }, { method: "POST",
      request: schema({ ...common, payload: options.command ?? { type: "null" }, expectedRevision: number, commandId: text, name: text }),
      response: resultSchema, recovery }] };
  return { number, text, schema, properties, cut, recovery, entry };
}

export function motionReader(properties: object, maxSeq = number.maximum) {
  const vector = (length: number) => ({ type: "array", minItems: length, maxItems: length, items: { ...number, minimum: -100 } });
  const sampleSchema = schema({ seriesId: text, seq: { ...number, maximum: maxSeq }, sampleTimeMs: positive,
    payload: schema({ position: vector(3), orientation: vector(4) }) });
  const boundarySchema = schema({ seriesId: text, referenceTimeMs: positive, seqBoundary: number });
  const response = schema({ ...properties, motion: { ...boundarySchema, properties: { ...boundarySchema.properties,
    sample: sampleSchema } } });
  const motion = { upAxis: "Z", metresPerUnit: 0.01, intervalMs: 50 };
  return { response, motion, vector, sampleSchema, boundarySchema };
}
