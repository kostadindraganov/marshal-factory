import type { JobRow } from "../../db/schema";
import { kaneo } from "./kaneo";
import { linear } from "./linear";
import { isRegisteredSource, jobId, SOURCE_SHAPES, type SourceShape } from "./shapes";
import type { Job, JobSource, SourceAdapter } from "./types";

export { jobId } from "./shapes";

// The runner, the panel and the ingest function reach a source only through its adapter, by the
// job's `source`. Adding a source is an adapter and a shape here; nothing outside lib/sources changes.

export const SOURCES: { [S in JobSource]: SourceAdapter<S> } = { linear, kaneo };

export const sourceFor = <S extends JobSource>(source: S): SourceAdapter<S> => {
  const adapter = SOURCES[source];
  if (!adapter) throw new Error(`no source adapter for ${source}`);
  return adapter;
};

export const isJobSource = (name: string): name is JobSource => Object.hasOwn(SOURCES, name);

/** Every registered source, for the work a runner does across them: claiming, stop checks, label sync. */
/** Active sources: FACTORY_SOURCE (comma list) selects them; local installs default to kaneo. */
export const activeSourceNames = (): JobSource[] => {
  const raw = (process.env.FACTORY_SOURCE ?? "kaneo").split(",").map((s) => s.trim()).filter(Boolean);
  const names = raw.filter(isJobSource);
  return names.length ? names : ["kaneo"];
};
export const allSources = (): SourceAdapter<JobSource>[] => activeSourceNames().map((name) => SOURCES[name]);

/** Where the panel files new jobs and uploads their images, and whose override labels it adds. */
const PANEL_SOURCE: JobSource = (process.env.FACTORY_SOURCE?.split(",")[0]?.trim() as JobSource) || "kaneo";
export const panelSource = () => sourceFor(PANEL_SOURCE);

/**
 * Adds a source beside the shipped ones. Only regressions call it, with a fake source that proves
 * the runner needs nothing source-specific; a real source is added to SOURCES and SOURCE_SHAPES.
 */
export function registerSource(shape: SourceShape, adapter: Omit<SourceAdapter<JobSource>, "source"> & { source: string }) {
  if (isRegisteredSource(adapter.source)) throw new Error(`source ${adapter.source} is registered already`);
  Object.assign(SOURCE_SHAPES, { [adapter.source]: shape });
  Object.assign(SOURCES, { [adapter.source]: adapter });
}

export function parseJob(row: JobRow): Job {
  if (!isJobSource(row.source)) throw new Error(`jobs row ${row.id} has unknown source ${row.source}`);
  const shapes = SOURCE_SHAPES[row.source];
  const id = jobId(row.source, row.external_id);
  if (row.id !== id) throw new Error(`jobs row ${row.id} should have id ${id}`);
  return {
    ...row,
    id,
    writeback: shapes.writeback.parse(row.writeback),
    source_state: shapes.sourceState.parse(row.source_state),
  };
}

export const parseJobs = (rows: readonly JobRow[]) => rows.map(parseJob);
