// Local ingest service: runs the former Neon Function handler on 127.0.0.1:3008.
declare const Bun: { serve(opts: { hostname: string; port: number; fetch: (r: Request) => Promise<Response> }): unknown };
import { join } from "node:path";

process.chdir(join(import.meta.dirname, ".."));
process.loadEnvFile(".env.local");

const { default: handler } = await import("../functions/ingest/index");
const port = Number(process.env.FACTORY_INGEST_PORT ?? 3008);
Bun.serve({ hostname: "127.0.0.1", port, fetch: handler.fetch });
console.log(JSON.stringify({ event: "ingest:start", port }));
