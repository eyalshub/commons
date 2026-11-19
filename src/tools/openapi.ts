/** One POST operation of the /tools OpenAPI document; the operationId is the tool name the UIs record. Shared by every tool family. */
export function op(operationId: string, description: string, properties: Record<string, unknown>, required: string[], responseText: string): Record<string, unknown> {
  return {
    post: {
      operationId,
      summary: operationId,
      description,
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties, required } } } },
      responses: { "200": { description: responseText, content: { "application/json": { schema: { type: "object" } } } } },
    },
  };
}
