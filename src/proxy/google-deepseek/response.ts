import { CompatibilityError, object } from "./request.js";

type Value = Record<string, unknown>;

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function usage(value: unknown): Value {
  const u = object(value);
  const output = count(u.completion_tokens);
  const reasoning = u.completion_tokens_details
    ? count(object(u.completion_tokens_details).reasoning_tokens)
    : 0;
  return {
    promptTokenCount: count(u.prompt_tokens),
    candidatesTokenCount: Math.max(0, output - reasoning),
    thoughtsTokenCount: Math.min(output, reasoning),
    cachedContentTokenCount: count(u.prompt_cache_hit_tokens),
    totalTokenCount: count(u.prompt_tokens) + output,
  };
}

function finish(value: unknown): string {
  switch (value) {
    case "stop":
    case "tool_calls":
      return "STOP";
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "OTHER";
  }
}

function toolPart(value: unknown): Value {
  const call = object(value);
  const fn = object(call.function);
  if (typeof fn.name !== "string" || typeof fn.arguments !== "string")
    throw new CompatibilityError("Invalid upstream tool call");
  let args: unknown;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    throw new CompatibilityError("Invalid upstream tool arguments");
  }
  return {
    functionCall: {
      name: fn.name,
      args: object(args),
      ...(call.id ? { id: call.id } : {}),
    },
  };
}

function parts(message: Value): Value[] {
  const output: Value[] = [];
  if (
    typeof message.reasoning_content === "string" &&
    message.reasoning_content
  )
    output.push({ text: message.reasoning_content, thought: true });
  if (typeof message.content === "string" && message.content)
    output.push({ text: message.content });
  if (Array.isArray(message.tool_calls))
    output.push(...message.tool_calls.map(toolPart));
  return output;
}

/** Preserve the legacy model identity for history replay; billing reads original DeepSeek bytes. */
export function googleBody(value: unknown, requestedModel: string): Value {
  const input = object(value);
  if (!Array.isArray(input.choices) || input.choices.length !== 1)
    throw new CompatibilityError("Invalid upstream completion");
  const choice = object(input.choices[0]);
  return {
    modelVersion: requestedModel,
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: parts(object(choice.message)) },
        finishReason: finish(choice.finish_reason),
      },
    ],
    ...(input.usage ? { usageMetadata: usage(input.usage) } : {}),
  };
}

class GoogleEvents {
  private pending = "";
  private data = "";
  private finished = false;
  private done = false;
  private tools = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();
  private encoder = new TextEncoder();
  constructor(private requestedModel: string) {}

  private send(
    value: Value,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    controller.enqueue(
      this.encoder.encode(
        `data: ${JSON.stringify({ modelVersion: this.requestedModel, ...value })}\n\n`,
      ),
    );
  }

  private event(
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    const data = this.data;
    this.data = "";
    if (!data) return;
    if (data === "[DONE]") {
      this.done = true;
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      throw new CompatibilityError("Invalid upstream stream event");
    }
    const event = object(raw);
    if (event.error) throw new CompatibilityError("Upstream stream failed");
    if (!Array.isArray(event.choices))
      throw new CompatibilityError("Invalid upstream choices");
    for (const rawChoice of event.choices) {
      if (this.finished)
        throw new CompatibilityError(
          "Upstream completion continued after finish",
        );
      const choice = object(rawChoice);
      if (choice.index !== 0)
        throw new CompatibilityError("Unexpected upstream candidate");
      const delta = object(choice.delta ?? {});
      const output = parts({
        reasoning_content: delta.reasoning_content,
        content: delta.content,
      });
      if (Array.isArray(delta.tool_calls)) {
        for (const rawTool of delta.tool_calls) {
          const tool = object(rawTool);
          if (
            !Number.isInteger(tool.index) ||
            Number(tool.index) < 0 ||
            Number(tool.index) > 127
          )
            throw new CompatibilityError("Invalid upstream tool index");
          const index = Number(tool.index);
          const saved = this.tools.get(index) ?? {
            id: "",
            name: "",
            arguments: "",
          };
          if (typeof tool.id === "string") saved.id += tool.id;
          const fn = object(tool.function ?? {});
          if (typeof fn.name === "string") saved.name += fn.name;
          if (typeof fn.arguments === "string") saved.arguments += fn.arguments;
          this.tools.set(index, saved);
        }
        const size = [...this.tools.values()].reduce(
          (n, t) => n + t.arguments.length + t.id.length + t.name.length,
          0,
        );
        if (size > 1_048_576)
          throw new CompatibilityError("Upstream tool arguments exceed limit");
      }
      if (choice.finish_reason) {
        for (const tool of this.tools.values())
          output.push(
            toolPart({
              id: tool.id,
              function: { name: tool.name, arguments: tool.arguments },
            }),
          );
        this.tools.clear();
        this.finished = true;
      }
      if (output.length || choice.finish_reason)
        this.send(
          {
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: output },
                ...(choice.finish_reason
                  ? { finishReason: finish(choice.finish_reason) }
                  : {}),
              },
            ],
          },
          controller,
        );
    }
    if (event.usage)
      this.send({ usageMetadata: usage(event.usage) }, controller);
  }

  push(
    text: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    this.pending += text;
    let end: number;
    while ((end = this.pending.indexOf("\n")) >= 0) {
      const line = this.pending.slice(0, end).replace(/\r$/, "");
      this.pending = this.pending.slice(end + 1);
      if (line === "") this.event(controller);
      else if (line.startsWith("data:"))
        this.data += (this.data ? "\n" : "") + line.slice(5).replace(/^ /, "");
      else if (line.startsWith(":"))
        controller.enqueue(this.encoder.encode(": keep-alive\n\n"));
      if (this.pending.length + this.data.length > 1_048_576)
        throw new CompatibilityError("Upstream stream event exceeds limit");
    }
    if (this.pending.length + this.data.length > 1_048_576)
      throw new CompatibilityError("Upstream stream event exceeds limit");
  }

  finish(controller: TransformStreamDefaultController<Uint8Array>): void {
    this.push("\n\n", controller);
    if (!this.finished || !this.done)
      throw new CompatibilityError("Upstream stream ended prematurely");
  }
}

/** Translate incrementally without buffering the answer; bound partial tool arguments and events. */
export function googleStream(
  stream: ReadableStream<Uint8Array>,
  requestedModel: string,
): ReadableStream<Uint8Array> {
  const parser = new GoogleEvents(requestedModel);
  const decoder = new TextDecoder();
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        parser.push(decoder.decode(chunk, { stream: true }), controller);
      },
      flush(controller) {
        parser.push(decoder.decode(), controller);
        parser.finish(controller);
      },
    }),
  );
}
