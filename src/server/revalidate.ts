import type { Context } from "hono";

/** Hash the complete reply. Media and review changes can leave the source revision alone. */
export function taggedJson(value: object) {
  const body = JSON.stringify(value);
  return { body, etag: `"${Bun.hash(body).toString(36)}"` };
}

export function revalidatedJson(c: Context, value: object) {
  const { body, etag } = taggedJson(value);
  c.header("etag", etag);
  c.header("cache-control", "private, no-cache");
  const known = c.req.header("if-none-match");
  if (known?.split(",").some((tag) => tag.trim() === etag))
    return c.body(null, 304);
  return c.body(body, 200, { "content-type": "application/json" });
}
