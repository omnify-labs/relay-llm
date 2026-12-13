type ObjectValue = Record<string, unknown>;
export class CompatibilityError extends Error {}

/** Require an object without trusting provider-shaped client JSON. */
export function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CompatibilityError("Expected a JSON object");
  return value as ObjectValue;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new CompatibilityError("Expected an array");
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string")
    throw new CompatibilityError("Expected a string");
  return value;
}

function schema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(schema);
  if (!value || typeof value !== "object") return value;
  const result: ObjectValue = {};
  for (const [key, entry] of Object.entries(object(value))) {
    if (key === "nullable" || key === "propertyOrdering") continue;
    result[key] =
      key === "type" && typeof entry === "string"
        ? entry.toLowerCase()
        : schema(entry);
  }
  if (object(value).nullable === true && typeof result.type === "string")
    result.type = [result.type, "null"];
  return result;
}

function image(part: ObjectValue): ObjectValue {
  const inline = object(part.inlineData ?? part.inline_data);
  const mime = text(inline.mimeType ?? inline.mime_type);
  if (!/^image\/(png|jpeg|gif|webp)$/.test(mime))
    throw new CompatibilityError(
      "This compatibility route supports image attachments only",
    );
  return {
    type: "image_url",
    image_url: { url: `data:${mime};base64,${text(inline.data)}` },
  };
}

interface PendingCall {
  id: string;
  name: string;
}

function messages(contents: unknown[]): ObjectValue[] {
  const result: ObjectValue[] = [];
  const pending: PendingCall[] = [];
  for (const [turn, raw] of contents.entries()) {
    const content = object(raw);
    const parts = array(content.parts).map(object);
    const role = content.role ?? "user";
    if (!["user", "model"].includes(String(role)))
      throw new CompatibilityError("Unsupported role");
    const visible: ObjectValue[] = [];
    const calls: ObjectValue[] = [];
    const images: ObjectValue[] = [];
    let reasoning = "";
    for (const [index, part] of parts.entries()) {
      if (typeof part.text === "string") {
        if (part.thought === true) reasoning += part.text;
        else visible.push({ type: "text", text: part.text });
      } else if (part.inlineData ?? part.inline_data) visible.push(image(part));
      else if (part.functionCall ?? part.function_call) {
        if (role !== "model")
          throw new CompatibilityError("Tool calls require model role");
        const call = object(part.functionCall ?? part.function_call);
        const id =
          typeof call.id === "string" ? call.id : `call_${turn}_${index}`;
        const name = text(call.name);
        pending.push({ id, name });
        calls.push({
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(call.args ?? {}) },
        });
      } else if (part.functionResponse ?? part.function_response) {
        if (role !== "user")
          throw new CompatibilityError("Tool results require user role");
        const response = object(
          part.functionResponse ?? part.function_response,
        );
        const at = pending.findIndex((call) =>
          typeof response.id === "string"
            ? call.id === response.id
            : call.name === response.name,
        );
        if (at < 0)
          throw new CompatibilityError("Tool result has no matching call");
        const [call] = pending.splice(at, 1);
        result.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(response.response ?? {}),
        });
        if (response.parts)
          images.push(...array(response.parts).map((p) => image(object(p))));
      } else if (
        Object.keys(part).some(
          (key) => key !== "thoughtSignature" && key !== "thought_signature",
        )
      )
        throw new CompatibilityError("Unsupported content part");
    }
    if (role === "model") {
      if (visible.some((part) => part.type !== "text"))
        throw new CompatibilityError("Model images are unsupported");
      result.push({
        role: "assistant",
        content: visible.map((part) => part.text).join("") || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    } else if (visible.length || images.length) {
      if (pending.length)
        throw new CompatibilityError("Missing parallel tool results");
      result.push({ role: "user", content: [...visible, ...images] });
    }
  }
  if (pending.length) throw new CompatibilityError("Missing tool results");
  return result;
}

/** Convert the generateContent subset used by installed Dassi clients to native DeepSeek. */
export function deepSeekRequest(
  value: unknown,
  streaming: boolean,
): ObjectValue {
  const input = object(value);
  if (input.cachedContent || input.cached_content)
    throw new CompatibilityError("Provider-side cached content is unsupported");
  const converted = messages(array(input.contents));
  if (!converted.length)
    throw new CompatibilityError("At least one message is required");
  const system = input.systemInstruction ?? input.system_instruction;
  if (system) {
    const parts = array(object(system).parts);
    converted.unshift({
      role: "system",
      content: parts.map((p) => text(object(p).text)).join("\n"),
    });
  }
  const config = input.generationConfig ? object(input.generationConfig) : {};
  if (config.candidateCount !== undefined && config.candidateCount !== 1)
    throw new CompatibilityError("Only one candidate is supported");
  const thinking = config.thinkingConfig ? object(config.thinkingConfig) : {};
  const canReplayReasoning = converted.every(
    (m) => !m.tool_calls || !!m.reasoning_content,
  );
  const enabled =
    canReplayReasoning &&
    (thinking.includeThoughts === true ||
      typeof thinking.thinkingLevel === "string" ||
      Number(thinking.thinkingBudget) > 0) &&
    thinking.thinkingBudget !== 0;
  const output: ObjectValue = {
    model: "deepseek-flash",
    messages: converted,
    stream: streaming,
    thinking: { type: enabled ? "enabled" : "disabled" },
    ...(streaming ? { stream_options: { include_usage: true } } : {}),
  };
  for (const [source, target] of [
    ["temperature", "temperature"],
    ["topP", "top_p"],
    ["maxOutputTokens", "max_tokens"],
    ["stopSequences", "stop"],
  ] as const)
    if (config[source] !== undefined) output[target] = config[source];
  if (config.responseMimeType === "application/json") {
    const jsonSchema = config.responseJsonSchema ?? config.responseSchema;
    output.response_format = jsonSchema
      ? {
          type: "json_schema",
          json_schema: { name: "response", schema: schema(jsonSchema) },
        }
      : { type: "json_object" };
  }
  if (input.tools) {
    const tools = array(input.tools).flatMap((raw) => {
      const tool = object(raw);
      const declarations =
        tool.functionDeclarations ?? tool.function_declarations;
      if (!declarations)
        throw new CompatibilityError("Only function tools are supported");
      return array(declarations).map((rawDeclaration) => {
        const fn = object(rawDeclaration);
        return {
          type: "function",
          function: {
            name: text(fn.name),
            ...(fn.description ? { description: text(fn.description) } : {}),
            parameters: schema(
              fn.parametersJsonSchema ??
                fn.parameters ?? { type: "object", properties: {} },
            ),
          },
        };
      });
    });
    if (tools.length) output.tools = tools;
  }
  const calling = input.toolConfig
    ? object(object(input.toolConfig).functionCallingConfig ?? {})
    : {};
  if (calling.mode === "NONE") output.tool_choice = "none";
  else if (calling.mode === "ANY") {
    const allowed = calling.allowedFunctionNames;
    if (Array.isArray(allowed) && allowed.length) {
      output.tools = (output.tools as ObjectValue[] | undefined)?.filter(
        (tool) => allowed.includes(object(tool.function).name),
      );
      if (!(output.tools as unknown[] | undefined)?.length)
        throw new CompatibilityError("No allowed function is declared");
    }
    output.tool_choice = "required";
  }
  return output;
}
