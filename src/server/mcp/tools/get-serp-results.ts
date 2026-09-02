import { z } from "zod";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import { asAppError } from "@/server/lib/errors";
import { mcpResponse } from "@/server/mcp/formatters";
import { buildProjectMeta } from "@/server/mcp/context";
import { optionalMetaOutputSchema } from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { resolveMarket } from "@/shared/keyword-locations";
import { formatMcpTable, type McpTableColumn } from "@/server/mcp/table";
import {
  languageCodeSchema,
  locationCodeSchema,
  projectIdSchema,
} from "@/server/mcp/schemas";

type SerpItem = {
  type?: string | null;
  rank: number | null;
  title: string | null;
  url: string | null;
  domain: string | null;
};

const DEFAULT_SERP_DEPTH = 10;
const UPSTREAM_RETRY_DELAYS_MS = [5_000, 20_000] as const;

async function wait(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const SERP_ITEM_COLUMNS: McpTableColumn<SerpItem>[] = [
  { header: "rank", value: (item) => item.rank },
  { header: "domain", value: (item) => item.domain },
  { header: "title", value: (item) => item.title },
  { header: "url", value: (item) => item.url },
];

const querySchema = z.object({
  keyword: z.string().min(1).describe("Search query to fetch the SERP for."),
  locationCode: locationCodeSchema.optional(),
  languageCode: languageCodeSchema.optional(),
});

const inputSchema = {
  projectId: projectIdSchema,
  queries: z
    .array(querySchema)
    .min(1)
    .max(10)
    .describe(
      "1-10 queries. Bulk-friendly — prefer this over multiple single-query calls.",
    ),
  depth: z
    .number()
    .int()
    .min(10)
    .max(100)
    .multipleOf(10)
    .optional()
    .describe(
      "How many organic SERP rows to return per keyword — a multiple of 10 from 10 to 100, default 10. SERP features are retained separately from the organic-row limit. Google has no offset, so each additional 10 adds ~2.5 credits per keyword.",
    ),
} as const;

type Args = z.infer<z.ZodObject<typeof inputSchema>>;

export const getSerpResultsTool = {
  name: "get_serp_results",
  config: {
    title: "Get Google SERP results",
    description:
      "Fetch live Google organic search results for 1-10 keywords. Queries run sequentially to avoid upstream burst failures. Returns the top `depth` organic rows per keyword (default 10) plus SERP features, with no result descriptions. Retries only failures classified as upstream unavailable, at most twice. Does not save results to OpenSEO. Per-keyword errors don't fail the batch.",
    inputSchema,
    outputSchema: {
      results: z.array(
        z.union([
          z
            .object({
              keyword: z.string(),
              ok: z.literal(true),
              items: z.array(
                z
                  .object({
                    type: z.string().nullable().optional(),
                    rank: z.number().nullable(),
                    title: z.string().nullable(),
                    url: z.string().nullable(),
                    domain: z.string().nullable(),
                  })
                  .passthrough(),
              ),
            })
            .passthrough(),
          z
            .object({
              keyword: z.string(),
              ok: z.literal(false),
              error: z.string(),
            })
            .passthrough(),
        ]),
      ),
      ...optionalMetaOutputSchema,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: Args, context) => {
    const client = createDataforseoClient(context.billing);
    const depth = args.depth ?? DEFAULT_SERP_DEPTH;
    const results: Array<
      | { keyword: string; ok: true; items: SerpItem[] }
      | { keyword: string; ok: false; error: string }
    > = [];

    for (const q of args.queries) {
      let attempt = 0;
      for (;;) {
        try {
          const items = await client.serp.live({
            keyword: q.keyword,
            ...resolveMarket(q, context.project),
            depth,
          });
          // Keep the paid crawl compact for MCP consumers: top organic rows
          // plus non-organic SERP features, with descriptions omitted.
          let organicCount = 0;
          const trimmed = items
            .filter((item) => {
              if (item.type !== "organic") return true;
              organicCount += 1;
              return organicCount <= depth;
            })
            .map((item) => ({
              type: item.type,
              rank: item.rank_absolute ?? item.rank_group ?? null,
              title: item.title ?? null,
              url: item.url ?? null,
              domain: item.domain ?? null,
            }));
          results.push({ keyword: q.keyword, ok: true, items: trimmed });
          break;
        } catch (error) {
          const appError = asAppError(error);
          if (
            appError?.code === "UPSTREAM_UNAVAILABLE" &&
            attempt < UPSTREAM_RETRY_DELAYS_MS.length
          ) {
            const delay = UPSTREAM_RETRY_DELAYS_MS[attempt];
            attempt += 1;
            console.warn("mcp.serp.retry-upstream-unavailable", {
              keyword: q.keyword,
              attempt,
              delayMs: delay,
            });
            await wait(delay);
            continue;
          }
          results.push({
            keyword: q.keyword,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
          break;
        }
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const text =
      results
        .map((r) => {
          if (!r.ok) {
            return `"${r.keyword}": FAILED — ${r.error}`;
          }
          if (r.items.length === 0) {
            return `"${r.keyword}" (0 results)`;
          }
          return `"${r.keyword}" (${r.items.length} results):\n${formatMcpTable(r.items, SERP_ITEM_COLUMNS)}`;
        })
        .join("\n\n") +
      `\n\n${okCount} of ${results.length} queries succeeded.`;

    return mcpResponse({
      text,
      meta: buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}/keywords`,
      ),
      structuredContent: { results },
    });
  }),
};
